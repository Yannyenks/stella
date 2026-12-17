"""Voix de STELLA, sur la machine : parole et écoute. Interface compatible avec l'API vocale
d'OpenAI, que STELLA sait déjà appeler :

  POST /v1/audio/speech          {"input": "...", "voice": "stella"}   -> audio/mpeg
  POST /v1/audio/transcriptions  multipart: file, language            -> {"text": "..."}
  GET  /health

Deux moteurs de parole :
  - « rapide » (Piper) : par défaut sur processeur, plus de 10 fois plus rapide que le temps réel,
    sans PyTorch (environ 60 Mo de mémoire) ;
  - « clonee » (Chatterbox) : la voix copiée de l'enregistrement de référence. Très lente sans carte
    graphique (environ 15 fois plus lente que le temps réel) : choisie d'office seulement avec CUDA.
L'écoute (Whisper) a son propre verrou : elle n'attend jamais la fin d'une phrase prononcée.

Variables : STELLA_VOICE_ENGINE (auto | rapide | clonee), STELLA_PIPER_MODEL (.onnx),
STELLA_VOICE_REF (référence .wav de la voix clonée), STELLA_VOICE_PORT (8890),
STELLA_WHISPER_MODEL (small), STELLA_VOICE_THREADS (cœurs utilisés).
"""
import hashlib
import io
import os
import re
import subprocess
import tempfile
import threading
import time
import wave
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

HERE = Path(__file__).resolve().parent
REF = Path(os.environ.get("STELLA_VOICE_REF", HERE / "voix" / "stella-reference.wav"))
PIPER_MODEL = Path(
    os.environ.get("STELLA_PIPER_MODEL", HERE.parent / ".runtime" / "piper" / "fr_FR-siwis-medium.onnx")
)
THREADS = int(os.environ.get("STELLA_VOICE_THREADS", os.cpu_count() or 4))
# Conversion de timbre (OpenVoice V2) : config.json et checkpoint.pth du convertisseur.
OPENVOICE_DIR = Path(os.environ.get("STELLA_OPENVOICE_DIR", HERE.parent / ".runtime" / "openvoice" / "converter"))
# Vocabulaire soufflé à l'écoute : noms propres et termes du marché que Whisper écorcherait.
VOCABULARY = os.environ.get(
    "STELLA_VOICE_VOCABULARY",
    "STELLA, Douala, Yaoundé, Cameroun, Bafoussam, Garoua, Abidjan, Dakar, Kinshasa, FCFA, Mobile Money, "
    "Orange Money, MTN MoMo, OHADA, Axe Holding.",
)
# Phrases déjà prononcées : relues depuis le disque, instantanément.
CACHE = Path(os.environ.get("STELLA_VOICE_CACHE", HERE / "cache"))
CACHE.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="STELLA voix")
_speak_lock = threading.Lock()
_listen_lock = threading.Lock()
_engines = {}
_stt = None


def has_cuda() -> bool:
    try:
        import torch

        return torch.cuda.is_available()
    except Exception:
        return False


def openvoice_available() -> bool:
    """Conversion de timbre (OpenVoice) : modèle présent et PyTorch installé."""
    if not (OPENVOICE_DIR / "checkpoint.pth").exists() or not REF.exists():
        return False
    import importlib
    import importlib.util

    # Paquets installés après le démarrage (installation en arrière-plan) : caches d'import vidés.
    importlib.invalidate_caches()
    return all(importlib.util.find_spec(m) is not None for m in ("torch", "openvoice", "soundfile"))


def choose_engine(requested: str | None = None) -> str:
    """
    Moteur de parole : celui demandé s'il est disponible, sinon le plus fidèle à la voix de Stella
    qui reste fluide sur la machine : Chatterbox avec une carte graphique, sinon Piper converti au
    timbre de Stella (OpenVoice), sinon Piper seul.
    """
    wanted = (requested or os.environ.get("STELLA_VOICE_ENGINE", "auto")).lower()
    if wanted == "rapide":
        return "rapide"
    if wanted == "clonee":
        return "clonee" if REF.exists() else "rapide"
    if wanted == "stella":
        return "stella" if openvoice_available() else "rapide"
    if REF.exists() and has_cuda():
        return "clonee"
    return "stella" if openvoice_available() else "rapide"


class PiperEngine:
    name = "rapide"

    def __init__(self):
        try:
            from piper_tts import PiperVoice  # nom actuel du paquet
        except ImportError:
            from piper import PiperVoice
        if not PIPER_MODEL.exists():
            raise RuntimeError(f"voix Piper introuvable : {PIPER_MODEL}")
        self.voice = PiperVoice.load(str(PIPER_MODEL))
        self.sr = self.voice.config.sample_rate

    def pcm(self, text: str) -> bytes:
        """Audio mono 16 bits."""
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            self.voice.synthesize_wav(text, w)
        with wave.open(io.BytesIO(buf.getvalue())) as r:
            return r.readframes(r.getnframes())


class ChatterboxEngine:
    name = "clonee"

    def __init__(self):
        import torch
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        torch.set_num_threads(THREADS)
        device = "cuda" if torch.cuda.is_available() else "cpu"
        self.model = ChatterboxMultilingualTTS.from_pretrained(device=device)
        self.model.prepare_conditionals(str(REF), exaggeration=0.5)
        self.sr = self.model.sr

    def pcm(self, text: str) -> bytes:
        import numpy as np

        wav = self.model.generate(text, language_id="fr", exaggeration=0.5, cfg_weight=0.5, temperature=0.8)
        samples = wav.squeeze(0).detach().cpu().numpy()
        return (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()


class StellaVoiceEngine:
    """
    Voix de Stella sur processeur : Piper parle (rapide), puis OpenVoice convertit le timbre vers
    l'enregistrement de référence. Un peu plus rapide que le temps réel ; les empreintes de voix
    sont calculées une fois et gardées sur le disque.
    """

    name = "stella"

    def __init__(self):
        import numpy as np
        import soundfile as sf
        import torch
        from openvoice import utils as ov_utils
        from openvoice.mel_processing import spectrogram_torch
        from openvoice.models import SynthesizerTrn

        torch.set_num_threads(THREADS)
        self.np, self.sf, self.torch, self._spectrogram = np, sf, torch, spectrogram_torch
        self.base = engine("rapide")
        self.hps = ov_utils.get_hparams_from_file(str(OPENVOICE_DIR / "config.json"))
        self.sr = self.hps.data.sampling_rate
        if self.base.sr != self.sr:
            raise RuntimeError(f"fréquences incompatibles : Piper {self.base.sr} Hz, conversion {self.sr} Hz")
        model = SynthesizerTrn(
            len(getattr(self.hps, "symbols", [])), self.hps.data.filter_length // 2 + 1, n_speakers=self.hps.data.n_speakers, **self.hps.model
        ).eval()
        model.load_state_dict(torch.load(str(OPENVOICE_DIR / "checkpoint.pth"), map_location="cpu")["model"], strict=False)
        self.model = model
        self.tgt, self.src = self._fingerprints()

    def _spec(self, samples):
        h = self.hps.data
        y = self.torch.FloatTensor(samples).unsqueeze(0)
        return self._spectrogram(y, h.filter_length, h.sampling_rate, h.hop_length, h.win_length, center=False)

    def _embed(self, samples):
        with self.torch.no_grad():
            return self.model.ref_enc(self._spec(samples).transpose(1, 2)).unsqueeze(-1)

    def _float(self, pcm: bytes):
        return self.np.frombuffer(pcm, dtype="<i2").astype("float32") / 32768.0

    def _fingerprints(self):
        """Empreinte de la voix de Stella (référence) et de la voix de base (Piper), mises en cache."""
        stamp = f"{REF.stat().st_size}-{int(REF.stat().st_mtime)}-{PIPER_MODEL.name}"
        cache = CACHE / f"empreintes-{hashlib.sha1(stamp.encode()).hexdigest()[:16]}.pt"
        if cache.exists():
            saved = self.torch.load(str(cache))
            return saved["tgt"], saved["src"]
        ref, sr = self.sf.read(str(REF), dtype="float32", always_2d=True)
        ref = ref.mean(axis=1)
        if sr != self.sr:
            import librosa

            ref = librosa.resample(ref, orig_sr=sr, target_sr=self.sr)
        sample = self.base.pcm(
            "Bonjour, je suis Stella, votre assistante. Je prépare vos documents, je réponds à vos questions et je travaille sur votre ordinateur."
        )
        tgt, src = self._embed(ref), self._embed(self._float(sample))
        self.torch.save({"tgt": tgt, "src": src}, str(cache))
        return tgt, src

    def pcm(self, text: str) -> bytes:
        samples = self._float(self.base.pcm(text))
        spec = self._spec(samples)
        with self.torch.no_grad():
            out = self.model.voice_conversion(spec, self.torch.LongTensor([spec.size(-1)]), sid_src=self.src, sid_tgt=self.tgt, tau=0.3)
        audio = out[0][0, 0].cpu().numpy()
        return (self.np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()


def engine(name: str):
    if name not in _engines:
        _engines[name] = {"clonee": ChatterboxEngine, "stella": StellaVoiceEngine}.get(name, PiperEngine)()
    return _engines[name]


def stt():
    global _stt
    if _stt is None:
        from faster_whisper import WhisperModel

        _stt = WhisperModel(
            os.environ.get("STELLA_WHISPER_MODEL", "small"), device="cpu", compute_type="int8", cpu_threads=THREADS
        )
    return _stt


def clean_for_speech(text: str) -> str:
    """Retire ce qui ne se prononce pas (Markdown, liens, code) et lit les nombres à la française."""
    text = re.sub(r"```.*?```", " ", text, flags=re.S)
    text = re.sub(r"`([^`]*)`", r"\1", text)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"https?://\S+", " ", text)
    text = re.sub(r"[*_#>|]+", " ", text)
    text = re.sub(r"(\d)[   ](?=\d{3}\b)", r"\1", text)
    return re.sub(r"\s+", " ", text).strip()


def sentences(text: str, limit: int = 220):
    """Découpe en phrases courtes : plus stable, et chaque phrase se met en cache séparément."""
    parts = re.split(r"(?<=[.!?…;:])\s+", text)
    chunk = ""
    for part in parts:
        if len(chunk) + len(part) < limit:
            chunk = f"{chunk} {part}".strip()
        else:
            if chunk:
                yield chunk
            while len(part) > limit:
                cut = part.rfind(",", 0, limit)
                cut = cut if cut > 40 else limit
                yield part[: cut + 1].strip()
                part = part[cut + 1 :]
            chunk = part.strip()
    if chunk:
        yield chunk


def wav_bytes(pcm: bytes, sr: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm)
    return buf.getvalue()


def to_mp3(pcm: bytes, sr: int) -> bytes:
    """MP3 sans outil extérieur (lameenc) ; ffmpeg en secours ; sinon WAV."""
    try:
        import lameenc

        enc = lameenc.Encoder()
        enc.set_bit_rate(96)
        enc.set_in_sample_rate(sr)
        enc.set_channels(1)
        enc.set_quality(2)
        return bytes(enc.encode(pcm) + enc.flush())
    except ImportError:
        out = subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0", "-b:a", "96k", "-f", "mp3", "pipe:1"],
            input=wav_bytes(pcm, sr),
            capture_output=True,
            check=True,
        )
        return out.stdout


class SpeechRequest(BaseModel):
    input: str
    voice: str | None = "stella"
    model: str | None = None
    response_format: str | None = "mp3"
    speed: float | None = None


@app.get("/health")
def health():
    return {
        "ok": True,
        "moteur": choose_engine(),
        "voix_chargee": choose_engine() in _engines,
        "ecoute_chargee": _stt is not None,
        "voix_clonee_disponible": REF.exists(),
    }


@app.post("/v1/audio/speech")
def speech(req: SpeechRequest):
    text = clean_for_speech(req.input)[:4000]
    if not text:
        raise HTTPException(400, "Texte vide")
    # « stella-clonee » demande explicitement la voix copiée ; sinon le moteur adapté à la machine.
    name = choose_engine("clonee" if (req.voice or "").endswith("clonee") else None)
    started = time.time()
    with _speak_lock:
        try:
            tts = engine(name)
        except Exception as error:  # moteur indisponible : la voix rapide prend le relais
            print(f"[voix] moteur {name} indisponible ({error}) : voix rapide", flush=True)
            name, tts = "rapide", engine("rapide")
        silence = b"\x00\x00" * int(tts.sr * 0.18)
        pieces = []
        for part in sentences(text):
            key = hashlib.sha1(f"{name}|{REF.name if name == 'clonee' else PIPER_MODEL.name}|{part}".encode("utf-8")).hexdigest()
            cached = CACHE / f"{key}.pcm"
            if cached.exists():
                pcm = cached.read_bytes()
            else:
                pcm = tts.pcm(part)
                cached.write_bytes(pcm)
            pieces.append(pcm)
        audio = silence.join(pieces)
    seconds = len(audio) / 2 / tts.sr
    print(f"[voix] {name} : {len(text)} caractères -> {seconds:.1f} s d'audio en {time.time() - started:.2f} s", flush=True)
    if req.response_format == "wav":
        return Response(wav_bytes(audio, tts.sr), media_type="audio/wav")
    return Response(to_mp3(audio, tts.sr), media_type="audio/mpeg")


def groq_key() -> str | None:
    """Clé Groq : environnement, sinon ~/.stella/cles.env (jamais écrite dans les journaux)."""
    key = os.environ.get("GROQ_API_KEY")
    if key:
        return key.strip()
    try:
        keys_file = Path(os.environ.get("STELLA_KEYS_FILE", Path.home() / ".stella" / "cles.env"))
        for line in keys_file.read_text(encoding="utf-8").splitlines():
            if line.strip().startswith("GROQ_API_KEY="):
                return line.split("=", 1)[1].strip().strip("'\"") or None
    except OSError:
        return None
    return None


def cloud_transcribe(data: bytes, filename: str, language: str) -> str | None:
    """Transcription Groq (whisper-large-v3-turbo) ; None si pas de clé ou en cas d'échec."""
    key = groq_key()
    if not key:
        return None
    import json
    import urllib.request
    import uuid

    boundary = uuid.uuid4().hex
    fields = {"model": "whisper-large-v3-turbo", "language": language, "prompt": VOCABULARY, "response_format": "json", "temperature": "0"}
    body = b""
    for name, value in fields.items():
        body += f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
    body += f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{Path(filename).name}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode()
    body += data + f"\r\n--{boundary}--\r\n".encode()
    request = urllib.request.Request(
        "https://api.groq.com/openai/v1/audio/transcriptions",
        data=body,
        headers={"Authorization": f"Bearer {key}", "Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            return json.loads(response.read().decode("utf-8")).get("text", "").strip()
    except Exception as error:  # réseau, quota, clé refusée : écoute sur le PC
        print(f"[voix] écoute dans le nuage indisponible ({type(error).__name__}) : écoute sur le PC", flush=True)
        return None


@app.post("/v1/audio/transcriptions")
async def transcriptions(file: UploadFile = File(...), language: str = Form("fr"), model: str = Form(None)):
    data = await file.read()
    if not data:
        raise HTTPException(400, "Audio vide")
    suffix = Path(file.filename or "audio.webm").suffix or ".webm"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(data)
        path = tmp.name
    try:
        started = time.time()
        # Écoute dans le nuage (Groq, grand modèle Whisper) si une clé est confiée : précise et
        # quasi instantanée. En cas d'échec, l'écoute sur le PC prend le relais.
        cloud = cloud_transcribe(data, file.filename or "audio.webm", (language or "fr")[:2])
        if cloud is not None:
            print(f"[voix] écoute (nuage) : {len(cloud)} caractères en {time.time() - started:.2f} s", flush=True)
            return JSONResponse({"text": cloud})
        with _listen_lock:
            segments, _ = stt().transcribe(
                path,
                language=(language or "fr")[:2],
                vad_filter=True,
                beam_size=1,
                initial_prompt=VOCABULARY,
                without_timestamps=True,
                condition_on_previous_text=False,
            )
            text = " ".join(s.text.strip() for s in segments).strip()
        print(f"[voix] écoute : {len(text)} caractères en {time.time() - started:.2f} s", flush=True)
        return JSONResponse({"text": text})
    finally:
        os.unlink(path)


if __name__ == "__main__":
    import uvicorn

    if os.environ.get("STELLA_VOICE_PRELOAD", "true") == "true":
        def preload():
            # Modèles chargés et « chauffés » : le premier échange est aussi rapide que les suivants.
            tts = engine(choose_engine())
            tts.pcm("Bonjour.")
            stt()
            print("[voix] parole et écoute prêtes", flush=True)

        threading.Thread(target=preload, daemon=True).start()
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("STELLA_VOICE_PORT", 8890)))
