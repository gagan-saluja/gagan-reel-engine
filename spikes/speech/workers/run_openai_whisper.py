#!/usr/bin/env python3
"""Isolated benchmark worker for already-installed OpenAI Whisper (read-only)."""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import time


class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("PageFaultCount", wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def peak_rss_mb() -> float:
    if os.name == "nt":
        psapi = ctypes.WinDLL("psapi")
        kernel32 = ctypes.WinDLL("kernel32")
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        psapi.GetProcessMemoryInfo.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(PROCESS_MEMORY_COUNTERS),
            wintypes.DWORD,
        ]
        psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
        counters = PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(counters)
        handle = kernel32.GetCurrentProcess()
        if psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb):
            return round(counters.PeakWorkingSetSize / (1024 * 1024), 2)
    return 0.0


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--model", default="base")
    parser.add_argument("--language", default=None)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    import torch
    import whisper

    audio_path = Path(args.audio).resolve()
    t0 = time.perf_counter()
    model = whisper.load_model(args.model, device="cpu")
    load_ms = round((time.perf_counter() - t0) * 1000)

    audio_arr = whisper.load_audio(str(audio_path))
    audio_duration_sec = round(len(audio_arr) / 16000.0, 3)

    t1 = time.perf_counter()
    result = model.transcribe(
        str(audio_path),
        word_timestamps=True,
        language=args.language if args.language else None,
        fp16=False,
        verbose=False,
    )
    transcribe_ms = round((time.perf_counter() - t1) * 1000)

    cache_file = Path.home() / ".cache" / "whisper" / f"{args.model}.pt"
    model_cache_bytes = cache_file.stat().st_size if cache_file.exists() else None

    segments_out = []
    words_out = []
    for seg in result.get("segments", []):
        segments_out.append(
            {
                "startSec": round(float(seg["start"]), 3),
                "endSec": round(float(seg["end"]), 3),
                "text": str(seg.get("text", "")).strip(),
            }
        )
        for w in seg.get("words", []):
            words_out.append(
                {
                    "text": str(w.get("word", "")).strip(),
                    "startSec": round(float(w["start"]), 3),
                    "endSec": round(float(w["end"]), 3),
                    "confidence": round(float(w["probability"]), 4)
                    if w.get("probability") is not None
                    else None,
                }
            )

    rtf = round((transcribe_ms / 1000.0) / audio_duration_sec, 4) if audio_duration_sec > 0 else None

    payload = {
        "engine": "openai-whisper",
        "packageVersion": getattr(whisper, "__version__", "unknown"),
        "torchVersion": torch.__version__,
        "modelName": args.model,
        "computeType": "fp32_cpu",
        "modelCacheBytes": model_cache_bytes,
        "loadMs": load_ms,
        "transcribeMs": transcribe_ms,
        "totalMs": load_ms + transcribe_ms,
        "audioDurationSec": audio_duration_sec,
        "rtf": rtf,
        "peakRssMb": peak_rss_mb(),
        "memoryMethod": "Win32 GetProcessMemoryInfo PeakWorkingSetSize",
        "detectedLanguage": result.get("language"),
        "languageProbability": None,
        "text": str(result.get("text", "")).strip(),
        "segments": segments_out,
        "words": words_out,
    }

    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
