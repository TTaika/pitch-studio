"""Transcribe a recording with word timestamps, for syncing a deck to it.

Usage: python scripts/transcribe.py <audio.wav> <out.json> [language] [model]
The input is a 16 kHz mono 16-bit WAV (sync-recording makes it with the project's ffmpeg),
read here with the standard library so faster-whisper's own decoder (PyAV) is never needed.
Needs: pip install faster-whisper   (runs on the CPU; the model downloads once)

Writes { "language": "sv", "duration": 470.9,
         "segments": [ { "start", "end", "text", "words": [ { "start", "end", "word" } ] } ] }
Called by `npm run sync-recording`, which caches the result next to the video project.
"""
import json
import sys
import wave

import numpy as np

from faster_whisper import WhisperModel


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    src, out = sys.argv[1], sys.argv[2]
    language = sys.argv[3] if len(sys.argv) > 3 else None
    model_name = sys.argv[4] if len(sys.argv) > 4 else "medium"

    with wave.open(src, "rb") as w:
        if w.getframerate() != 16000 or w.getnchannels() != 1 or w.getsampwidth() != 2:
            sys.exit("Expected a 16 kHz mono 16-bit WAV")
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0

    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments, info = model.transcribe(
        audio, language=language, word_timestamps=True, beam_size=5,
        # Gentle voice detection: the default threshold dropped a calm talk's first sentences.
        vad_filter=True, vad_parameters={"threshold": 0.2, "speech_pad_ms": 600},
    )
    result = {"language": info.language, "duration": info.duration, "segments": []}
    for seg in segments:
        result["segments"].append({
            "start": round(seg.start, 2),
            "end": round(seg.end, 2),
            "text": seg.text.strip(),
            "words": [
                {"start": round(w.start, 2), "end": round(w.end, 2), "word": w.word.strip()}
                for w in (seg.words or [])
            ],
        })
        print(f"[{seg.start:7.1f} - {seg.end:7.1f}] {seg.text.strip()}", flush=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
