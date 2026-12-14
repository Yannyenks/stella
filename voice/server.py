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


def choose_engine(requested: str | None = None) -> str:
    """Moteur de parole : celui demandé s'il est disponible, sinon le plus fluide pour la machine."""
    wanted = (requested or os.environ.get("STELLA_VOICE_ENGINE", "auto")).lower()
    if wanted in ("clonee", "rapide"):
        if wanted == "clonee" and not REF.exists():
            return "rapide"
        return wanted
    return "clonee" if REF.exists() and has_cuda() else "rapide"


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


def engine(name: str):
    if name not in _engines:
        _engines[name] = ChatterboxEngine() if name == "clonee" else PiperEngine()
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
        with _listen_lock:
            segments, _ = stt().transcribe(
                path, language=(language or "fr")[:2], vad_filter=True, beam_size=1, initial_prompt=VOCABULARY
            )
            text = " ".join(s.text.strip() for s in segments).strip()
        print(f"[voix] écoute : {len(text)} caractères en {time.time() - started:.2f} s", flush=True)
        return JSONResponse({"text": text})
    finally:
        os.unlink(path)


if __name__ == "__main__":
    import uvicorn

    if os.environ.get("STELLA_VOICE_PRELOAD", "true") == "true":
        threading.Thread(target=lambda: (engine(choose_engine()), stt()), daemon=True).start()
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("STELLA_VOICE_PORT", 8890)))
