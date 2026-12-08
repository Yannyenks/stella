"""Voix de STELLA, sur la machine : parole (Chatterbox, voix copiée de l'enregistrement de référence)
et écoute (Whisper). Interface compatible avec l'API vocale d'OpenAI, que STELLA sait déjà appeler :

  POST /v1/audio/speech          {"input": "...", "voice": "stella"}   -> audio/mpeg
  POST /v1/audio/transcriptions  multipart: file, language            -> {"text": "..."}
  GET  /health

Variables : STELLA_VOICE_REF (extrait de référence .wav), STELLA_VOICE_PORT (8890),
STELLA_WHISPER_MODEL (small), STELLA_VOICE_THREADS (cœurs utilisés par PyTorch).
"""
import hashlib
import io
import os
import re
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import torch
import torchaudio
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

HERE = Path(__file__).resolve().parent
REF = Path(os.environ.get("STELLA_VOICE_REF", HERE / "voix" / "stella-reference.wav"))
# Phrases déjà prononcées : relues depuis le disque, instantanément.
CACHE = Path(os.environ.get("STELLA_VOICE_CACHE", HERE / "cache"))
CACHE.mkdir(parents=True, exist_ok=True)
torch.set_num_threads(int(os.environ.get("STELLA_VOICE_THREADS", os.cpu_count() or 4)))

app = FastAPI(title="STELLA voix")
_lock = threading.Lock()  # un seul calcul à la fois : le processeur est déjà plein
_tts = None
_stt = None


def tts():
    global _tts
    if _tts is None:
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        model = ChatterboxMultilingualTTS.from_pretrained(device="cpu")
        model.prepare_conditionals(str(REF), exaggeration=0.5)
        _tts = model
    return _tts


def stt():
    global _stt
    if _stt is None:
        from faster_whisper import WhisperModel

        _stt = WhisperModel(os.environ.get("STELLA_WHISPER_MODEL", "small"), device="cpu", compute_type="int8")
    return _stt


def clean_for_speech(text: str) -> str:
    """Retire ce qui ne se prononce pas (Markdown, liens, code) et lit les nombres à la française."""
    text = re.sub(r"```.*?```", " ", text, flags=re.S)
    text = re.sub(r"`([^`]*)`", r"\1", text)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"https?://\S+", " ", text)
    text = re.sub(r"[*_#>|]+", " ", text)
    text = re.sub(r"(\d)[   ](?=\d{3}\b)", r"\1", text)
    return re.sub(r"\s+", " ", text).strip()


def sentences(text: str, limit: int = 220):
    """Découpe en phrases courtes : le modèle est plus stable et plus rapide sur des morceaux brefs."""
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


def to_mp3(wav: torch.Tensor, sr: int) -> bytes:
    buf = io.BytesIO()
    torchaudio.save(buf, wav, sr, format="wav")
    out = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0", "-b:a", "96k", "-f", "mp3", "pipe:1"],
        input=buf.getvalue(),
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
    return {"ok": True, "voix_chargee": _tts is not None, "ecoute_chargee": _stt is not None, "reference": REF.name}


@app.post("/v1/audio/speech")
def speech(req: SpeechRequest):
    text = clean_for_speech(req.input)[:4000]
    if not text:
        raise HTTPException(400, "Texte vide")
    started = time.time()
    with _lock:
        model = tts()
        pieces = []
        silence = torch.zeros(1, int(model.sr * 0.18))
        for part in sentences(text):
            key = hashlib.sha1(f"{REF.name}|{part}".encode("utf-8")).hexdigest()
            cached = CACHE / f"{key}.wav"
            if cached.exists():
                wav, _ = torchaudio.load(str(cached))
            else:
                wav = model.generate(part, language_id="fr", exaggeration=0.5, cfg_weight=0.5, temperature=0.8)
                torchaudio.save(str(cached), wav, model.sr)
            pieces += [wav, silence]
        audio = torch.cat(pieces[:-1], dim=1)
    seconds = audio.shape[1] / model.sr
    print(f"[voix] {len(text)} caractères -> {seconds:.1f} s d'audio en {time.time() - started:.1f} s", flush=True)
    if req.response_format == "wav":
        buf = io.BytesIO()
        torchaudio.save(buf, audio, model.sr, format="wav")
        return Response(buf.getvalue(), media_type="audio/wav")
    return Response(to_mp3(audio, model.sr), media_type="audio/mpeg")


@app.post("/v1/audio/transcriptions")
async def transcriptions(file: UploadFile = File(...), language: str = Form("fr"), model: str = Form(None)):
    data = await file.read()
    suffix = Path(file.filename or "audio.webm").suffix or ".webm"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(data)
        path = tmp.name
    try:
        with _lock:
            segments, _ = stt().transcribe(path, language=(language or "fr")[:2], vad_filter=True, beam_size=1)
            text = " ".join(s.text.strip() for s in segments).strip()
        return JSONResponse({"text": text})
    finally:
        os.unlink(path)


if __name__ == "__main__":
    import uvicorn

    if os.environ.get("STELLA_VOICE_PRELOAD", "true") == "true":
        threading.Thread(target=lambda: (tts(), stt()), daemon=True).start()
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("STELLA_VOICE_PORT", 8890)))
