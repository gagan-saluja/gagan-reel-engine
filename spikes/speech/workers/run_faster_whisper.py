#!/usr/bin/env python3
"""Isolated benchmark worker for Faster-Whisper (CTranslate2 int8 CPU)."""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import importlib.metadata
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


def dir_size_bytes(path: Path) -> int:
    return sum(p.stat().st_size for p in path.rglob("*") if p.is_file()) if path.exists() else 0


def find_hf_model_cache_bytes(model_size: str) -> int | None:
    hub = Path.home() / ".cache" / "huggingface" / "hub"
    if not hub.exists():
        return None
    matches = [
        d for d in hub.iterdir() if d.is_dir() and "faster-whisper" in d.name.lower() and model_size.lower() in d.name.lower()
    ]
    if not matches:
        return None
    return sum(dir_size_bytes(m) for m in matches)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--model", default="base")
    parser.add_argument("--compute-type", default="int8")
    parser.add_argument("--language", default=None)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    from faster_whisper import WhisperModel

    os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
    audio_path = Path(args.audio).resolve()
    t0 = time.perf_counter()
    try:
        model = WhisperModel(args.model, device="cpu", compute_type=args.compute_type, local_files_only=True)
    except Exception:
        model = WhisperModel(args.model, device="cpu", compute_type=args.compute_type)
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
        texts.append(seg_text)
        segments_out.append(
            {
                "startSec": round(float(seg.start), 3),
                "endSec": round(float(seg.end), 3),
                "text": seg_text,
            }
        )
        for w in seg.words or []:
            words_out.append(
                {
                    "text": w.word.strip(),
                    "startSec": round(float(w.start), 3),
                    "endSec": round(float(w.end), 3),
                    "confidence": round(float(w.probability), 4)
                    if w.probability is not None
                    else None,
                }
            )
    transcribe_ms = round((time.perf_counter() - t1) * 1000)

    audio_duration_sec = round(float(info.duration), 3)
    rtf = round((transcribe_ms / 1000.0) / audio_duration_sec, 4) if audio_duration_sec > 0 else None

    payload = {
        "engine": "faster-whisper",
        "packageVersion": importlib.metadata.version("faster-whisper"),
        "ctranslate2Version": importlib.metadata.version("ctranslate2"),
        "modelName": args.model,
        "computeType": args.compute_type,
        "modelCacheBytes": find_hf_model_cache_bytes(args.model),
        "loadMs": load_ms,
        "transcribeMs": transcribe_ms,
        "totalMs": load_ms + transcribe_ms,
        "audioDurationSec": audio_duration_sec,
        "rtf": rtf,
        "peakRssMb": peak_rss_mb(),
        "memoryMethod": "Win32 GetProcessMemoryInfo PeakWorkingSetSize",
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
