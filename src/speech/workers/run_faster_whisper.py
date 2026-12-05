#!/usr/bin/env python3
"""Isolated CPU-capable Faster-Whisper speech worker for Gagan Reel Engine (Stage 2).

Uses local HuggingFace model cache by default (`local_files_only=True`) so runtime
execution never triggers unexpected large network downloads unless explicitly permitted.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import time


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--model", default="small")
    parser.add_argument("--compute-type", default="int8")
    parser.add_argument("--language", default=None)
    parser.add_argument("--allow-network-download", action="store_true")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    from faster_whisper import WhisperModel

    os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
    audio_path = Path(args.audio).resolve()

    t0 = time.perf_counter()
    model = WhisperModel(
        args.model,
        device="cpu",
        compute_type=args.compute_type,
        local_files_only=not args.allow_network_download,
    )
    load_ms = round((time.perf_counter() - t0) * 1000)

    t1 = time.perf_counter()
    segments_gen, info = model.transcribe(
        str(audio_path),
        language=args.language if args.language else None,
        word_timestamps=True,
        vad_filter=False,
    )

    segments_out = []
    words_out = []
    texts = []
    for seg in segments_gen:
        seg_text = seg.text.strip()
        if seg_text:
            texts.append(seg_text)
        segments_out.append(
            {
                "startSec": round(float(seg.start), 3),
                "endSec": round(float(seg.end), 3),
                "text": seg_text,
            }
        )
        for w in seg.words or []:
            token_text = w.word.strip()
            if not token_text:
                continue
            words_out.append(
                {
                    "text": token_text,
                    "startSec": round(float(w.start), 3),
                    "endSec": round(float(w.end), 3),
                    "confidence": round(float(w.probability), 4)
                    if w.probability is not None
                    else None,
                }
            )
    transcribe_ms = round((time.perf_counter() - t1) * 1000)

    payload = {
        "engine": "faster-whisper",
        "modelName": args.model,
        "computeType": args.compute_type,
        "loadMs": load_ms,
        "transcribeMs": transcribe_ms,
        "audioDurationSec": round(float(info.duration), 3),
        "detectedLanguage": info.language,
        "languageProbability": round(float(info.language_probability), 4)
        if info.language_probability is not None
        else None,
        "text": " ".join(texts).strip(),
        "segments": segments_out,
        "words": words_out,
    }

    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
