# Stage 0.4 — Speech Recognition, Alignment & Multilingual Feasibility Report

> **Scope**: Isolated Stage 0.4 feasibility experiments under `spikes/speech/`, `fixtures/speech/`, and `out/spike-speech/`. Neither `gagan-creator-os` nor `ai-reel-engine` was modified.

---

## 1. Environment & Package Details

| Environment | Interpreter | Installed Packages | Notes |
|---|---|---|---|
| **Baseline (Global Read-Only)** | `C:\Python314\python.exe` (`3.14.6`) | `openai-whisper 20250625`, `torch 2.14.1+cpu` (`cuda: False`), `PIL 12.3.0` | Untouched; uses cached `C:\Users\gagan\.cache\whisper\base.pt` (`138.53 MB`) |
| **Isolated Venv (`.venv`)** | `spikes\speech\.venv\Scripts\python.exe` (`3.12.1` via `uv 0.11.7`) | `faster-whisper==1.2.1`, `ctranslate2==4.9.2`, `onnxruntime==1.32.0`, `av==15.1.0`, `tokenizers==0.23.3`, `huggingface-hub==2.6.0`, `numpy==2.5.5` | `273.67 MB` on disk; **no PyTorch dependency** |
| **FFmpeg `whisper` Filter** | `ffmpeg 9.0.2-full_build-www.gyan.dev` | Built with `--enable-whisper` (`whisper.cpp` backend) | Inspected via `ffmpeg -h filter=whisper`; **lacks `word_timestamps`** option |
| **TypeScript / Node** | Node `v24.18.0`, `tsx 4.19.3` | Pure TS alignment (`align.ts`) & external timing ingest (`external-ingest.ts`) | Tested with built-in `node:test` |

### Critical Dependency Compatibility Finding (`faster-whisper` + PyAV)
`faster-whisper==1.2.1` declares an unpinned `av` dependency, which initially resolved to `av==19.0.2` and crashed in `faster_whisper/audio.py` (`TypeError: open() got an unexpected keyword argument 'metadata_errors'`). Pinning **`av>=11,<16`** (`av==15.1.0`) in [spikes/speech/requirements-faster.txt](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/speech/requirements-faster.txt) resolved the failure completely.

---

## 2. Speech Fixtures (`fixtures/speech/`)

| Fixture ID | Language | Duration | Audio Status | Reference Script |
|---|---|---|---|---|
| `en-whatsapp-agent` | English (`en`) | `35.457s` | **Available** in `tmp/speech/en-whatsapp-agent.{wav,mp3}` (extracted read-only from `ai-reel-engine` reference asset) | [en-whatsapp-agent/script.txt](file:///C:/Users/gagan/Desktop/gagan-reel-engine/fixtures/speech/en-whatsapp-agent/script.txt) |
| `hi-ai-workflow` | Hindi (`hi`) | ~`25s` target | **Missing user recording** (`audio.wav` / `audio.mp3` needed) | [hi-ai-workflow/script.txt](file:///C:/Users/gagan/Desktop/gagan-reel-engine/fixtures/speech/hi-ai-workflow/script.txt) |
| `hinglish-local-pipeline` | Hinglish (`hi`/`en`) | ~`25s` target | **Missing user recording** (`audio.wav` / `audio.mp3` needed) | [hinglish-local-pipeline/script.txt](file:///C:/Users/gagan/Desktop/gagan-reel-engine/fixtures/speech/hinglish-local-pipeline/script.txt) |

No synthetic tones or silent tracks were used as speech tests.

---

## 3. Reproduction & Cleanup Commands

### Run Automated Alignment & External Ingestion Tests
```powershell
npm run typecheck
npm run test:speech
```

### Run Sequential Speech Benchmarks
```powershell
# If downloading HuggingFace models on Windows for the first time, disable hf-xet to avoid stalls:
$env:HF_HUB_DISABLE_XET="1"
npm run spike:speech
```

### Cleanup Commands (Temporary Models & Isolated Venv)
```powershell
# Remove isolated Faster-Whisper Python 3.12 environment (~274 MB)
Remove-Item -Recurse -Force spikes\speech\.venv

# Remove Faster-Whisper HuggingFace model caches (~205 MB base + ~464 MB small)
Remove-Item -Recurse -Force "$env:USERPROFILE\.cache\huggingface\hub\models--Systran--faster-whisper-base"
Remove-Item -Recurse -Force "$env:USERPROFILE\.cache\huggingface\hub\models--Systran--faster-whisper-small"

# Remove temporary benchmark audio & JSON reports
Remove-Item -Recurse -Force tmp\speech, out\spike-speech
```

---

## 4. Benchmark Results (Measured on `en-whatsapp-agent`, 35.457s Real Narration)

*Memory measured via Win32 `psapi.GetProcessMemoryInfo` (`PeakWorkingSetSize`). Alignment quality measured by [align.ts](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/speech/align.ts) against the `116`-word reference script (`exactMatches / 116`, `scriptCoverageRatio = (exact + fuzzyOrGlossary) / 116`).*

| Engine & Model | Input | Load (ms) | Transcribe (ms) | Total (ms) | RTF | Peak RSS (MB) | Model Disk Cache | Detected Lang (Prob) | Word Timestamps | Exact Matches (/116) | Script Coverage | Mean Word Conf |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `openai-whisper` `base` (`fp32_cpu`) | WAV | `705` | `10,075` | `10,780` | `0.2841` | `892.23 MB` | `138.53 MB` | `en` (n/a) | Yes (`119` words) | `81` (`69.8%`) | `0.974` (`3` omitted, `6` extra) | `0.725` |
| `faster-whisper` `base` (`int8`) | WAV | `892` | `6,068` | `6,960` | `0.1711` | `329.38 MB` | `204.92 MB` | `en` (`0.8743`) | Yes (`119` words) | `79` (`68.1%`) | `0.957` (`5` omitted, `8` extra) | `0.727` |
| `faster-whisper` `base` (`int8`) | MP3 | `868` | `4,966` | `5,834` | `0.1401` | `329.19 MB` | `204.92 MB` | `en` (`0.8880`) | Yes (`117` words) | `81` (`69.8%`) | `0.957` (`5` omitted, `6` extra) | `0.725` |
| `faster-whisper` `small` (`int8`) | WAV | `1,596` | `14,602` | `16,198` | `0.4118` | `705.96 MB` | `463.69 MB` | `en` (`0.9520`) | Yes (`119` words) | `89` (`76.7%`) | `0.974` (`3` omitted, `6` extra) | `0.812` |

### Hindi (`hi-ai-workflow`) & Hinglish (`hinglish-local-pipeline`)
- **Status**: **Not benchmarked** (`missing_audio_fixture`). Drop `audio.wav` or `audio.mp3` into those fixture folders and re-run `npm run spike:speech` to measure real Hindi and Hinglish accuracy, language detection, and RTF.

---

## 5. Word-Level Timing & Forced Alignment Findings

1. **OpenAI Whisper (`20250625`)**: Supports native `word_timestamps=True` via cross-attention DTW, plus `probability` per word. However, running PyTorch CPU `fp32` uses **`892.23 MB` peak RSS** even for `base` and runs ~1.66x slower than `faster-whisper:base-int8`.
2. **Faster-Whisper (`1.2.1` + `ctranslate2 4.9.2`)**: Supports native `word_timestamps=True` and per-word `probability`, runs in **`329.38 MB` peak RSS** for `base` (`int8`) and **`705.96 MB` peak RSS** for `small` (`int8`)—less RAM than OpenAI Whisper `base` while achieving higher accuracy (`89` vs `81` exact matches) and higher confidence (`0.812` vs `0.725`).
3. **FFmpeg 9.0.2 Built-In `whisper` Filter**: Inspected via `ffmpeg -h filter=whisper`. Supports `model=<ggml_path>`, `language`, `format=text|srt|json`, `max_len`, and `vad_model`, **but exposes no `word_timestamps` parameter**. Useful only for turn/segment SRT generation, not word-accurate karaoke/cut alignment.
4. **Forced Alignment Evaluation (Theoretical / Architecture Assessment)**:
   - Tools like **WhisperX** (`wav2vec2` phoneme alignment) or `ctc-forced-aligner` align known transcripts acoustically at phoneme level, **but**:
     - Require PyTorch + HuggingFace `transformers`/`torchaudio` + per-language `wav2vec2` acoustic models (~300–1,200 MB per language) and have fragile Hinglish code-switching behavior when Hindi and English phonemes alternate within one sentence.
     - On a `15.4 GB` CPU-only workstation, adding a second heavy PyTorch pipeline alongside Remotion/Chromium risks memory pressure without proven necessity yet.
   - **Recommendation**: Defer separate forced-alignment models unless real Hindi/Hinglish recordings show unacceptable word-boundary drift under `faster-whisper:small-int8` + script-guided DP alignment.

---

## 6. Script-Guided Alignment & External Timing Tests

### Script-Guided Alignment (`spikes/speech/align.ts`)
- Implemented Unicode-aware (`/[\p{L}\p{N}]+/gu`) Needleman-Wunsch dynamic programming alignment in TypeScript.
- Strictly separates `originalRecognizedText` from `alignedText` and **never shifts ASR timestamps or invents timestamps** for omitted script words (`timingProvenance: "unaligned"`).
- **Verified real-world insight on `en-whatsapp-agent`**: In the real recording, the speaker ad-libbed `"real estate style"` while the prepared script said `"interior design"`. The aligner preserved the spoken timing where words matched, flagged mismatched/omitted tokens explicitly, and derived phrase spans solely from anchored words.
- **7/7 automated unit tests pass** (`spikes/speech/align.test.ts`): exact match, glossary/spelling correction, omitted words, repeated spoken words, pauses, punctuation normalization, and Hinglish + Devanagari tokens.

### External Timing Ingestion (`spikes/speech/external-ingest.ts`)
- Parses and validates `.srt`, `.vtt` (with cue settings and HTML tag stripping), and documented `.json` word/cue arrays, bypassing ASR completely (`bypassedAsr: true`).
- **4/4 automated unit tests pass** (`spikes/speech/external-ingest.test.ts`): valid Unicode Hindi SRT, WebVTT `MM:SS.mmm`, JSON provenance/confidence, and error detection for `INVALID_TIMESTAMP`, `NEGATIVE_TIMESTAMP` (caught and fixed `-00:` JS `-0` edge case), `END_BEFORE_START`, `EMPTY_CAPTION`, `OVERLAPPING_ENTRY`, and `EXCEEDS_AUDIO_DURATION`.

---

## 7. Known Limitations

1. **Missing Hindi & Hinglish Recordings**: Only English audio was available locally; Hindi/Hinglish empirical WER, Devanagari-vs-Latin script output (Whisper frequently outputs Hinglish in Devanagari or inconsistent transliteration when `language="hi"` vs `"auto"`), and English technical-term accuracy remain **unverified** until user audio fixtures are provided.
2. **HuggingFace `hf-xet` Stall on Windows**: Unauthenticated HuggingFace downloads via `hf-xet 1.8.0` stalled at `2.54 MB`; setting `HF_HUB_DISABLE_XET=1` resolved downloads cleanly.
3. **PyAV 19 Incompatibility**: `faster-whisper 1.2.1` fails with `av>=19`; `av<16` must be pinned (or audio decoded externally via FFmpeg before passing numpy arrays).
4. **No Native Hinglish Mixed-Script Model**: Whisper detects a single language per segment/chunk (`en` or `hi`). Code-switched Hinglish often mixes Devanagari and Romanized words—glossary-aware phonetic/transliteration normalization may be needed once tested on real Hinglish recordings.

---

## 8. Recommended Production Speech Architecture

1. **Primary ASR Engine**: **Isolated Python 3.12 worker running `faster-whisper` (`small`, `compute_type="int8"`, CPU)** (`~706 MB` peak RSS, `0.41` RTF on Ryzen 9 5900HX, zero PyTorch dependency, `word_timestamps=True`, `av<16` pinned), with `base` (`int8`, `~329 MB` peak RSS) as a low-memory fallback.
2. **Deterministic Alignment Layer (TypeScript)**: Run script-guided DP alignment inside Node 24 (`align.ts` evolution) so glossary terms, Creator OS script punctuation, omitted words, and ad-libs are handled deterministically without modifying audio timestamps.
3. **External Bypass First-Class**: Allow `.srt`, `.vtt`, and timing JSON inputs (including native timestamps from TTS/voice-clone providers when available) to bypass Whisper completely.
4. **Strict Process Isolation**: Invoke the Python speech worker sequentially before Remotion bundling/rendering starts so Chromium and CTranslate2 never compete for the same 15.4 GB RAM pool.
