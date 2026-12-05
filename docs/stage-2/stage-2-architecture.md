# Gagan Reel Engine — Stage 2: Speech, Styles & Timeline Compiler

**Stage:** Reel Engine Stage 2  
**Modules:** `src/speech/*`, `src/styles/*`, `src/registry/*`, `src/compiler/*`, `src/contracts/{speech,style-pack}.v1.ts`, `src/db/migrations/002_stage2_style_snapshots.sql`

---

## 1. Speech & Narration Architecture (`src/speech/`)

- **Separation of concerns:**
  - *Speech Generation* (`SpeechGenerationProvider`): Explicit interface decoupling future human-upload, local TTS, or authorized voice-clone generators from alignment and compilation.
  - *Speech Recognition / External Timing* (`SpeechRecognitionProvider`): Provider-independent interface returning recognized segments/words paired with explicit `SpeechProviderCapabilities` (`wordTimestamps`, `segmentTimestamps`, `confidenceScores`, `languageDetection`, `supportedLanguages`).
  - *Audio Assets*: Stored and retrieved strictly through Stage 1.4 `AssetRepository` and `getVerifiedAssetFilePath()`.
- **Implemented Providers:**
  - `ExternalTimingSpeechProvider` (`src/speech/external-ingest.ts`): Supports `.srt`, `.vtt`, and timing `.json`. Declares `wordTimestamps: false` truthfully on cue-only SRT/VTT inputs and `wordTimestamps: true` only on word-level JSON payloads.
  - `FasterWhisperSpeechProvider` (`src/speech/faster-whisper-provider.ts` + `src/speech/workers/run_faster_whisper.py`): Isolated Python worker wrapper (`device="cpu"`, configurable model defaulting to `small` / `computeType="int8"`, `local_files_only=True` by default so runtime never silently triggers large HuggingFace downloads without `allowNetworkDownload: true`).
  - `InjectedSpeechProvider` (`src/speech/provider.ts`): Deterministic in-process provider for pre-captured ASR outputs and fast offline unit tests.
- **Script Alignment (`src/speech/aligner.ts`):**
  - Validates monotonic non-negative timestamps inside `audioDurationMs`.
  - When `wordTimestamps === false`, aligns phrases at cue level (`external_cue`) and marks words `unaligned` rather than fabricating synthetic word timings.
  - When word timestamps exist, performs Unicode-aware (`NFC`, Latin/digits/Devanagari) DP alignment preserving punctuation, pauses, glossary/fuzzy matches, and confidence warnings into validated `SpeechAlignmentV1` (`speech-alignment.v1`), persisted in `speech_alignments`.
- **Operational & Model Notes:**
  - Stage 0.4 tested `faster-whisper` (`small`, `int8`, CPU) only on an English fixture (`en-whatsapp-agent`: `705.96 MB` peak RSS, `0.4118` RTF, `89/116` exact matches). Real Hindi/Hinglish recordings and calibration remain deferred outside fast unit tests (`OQ-06`), and GPU hardware is not required.

---

## 2. Versioned Visual Style System (`src/styles/`)

- **`StylePackV1` (`style-pack.v1`):** Explicit Zod-validated vertical `1080x1920` presentation packs controlling typography, hex palette, platform safe areas, spacing, caption placement/highlights, motion defaults, infographic conventions, and per-scene presentation defaults.
- **Built-in Presets:** `clean-tech-dark`, `editorial-paper-light`, `high-contrast-creator` (`src/styles/presets.ts`).
- **Immutable Snapshots (`ResolvedStyleSnapshotV1`):** `resolveStylePack()` deterministically applies allowlisted `StyleOverridesV1`, validates safe-area containment against composition bounds, computes `styleHash` via `sha256Canonical()`, and persists via `StyleRepository` (`002_stage2_style_snapshots.sql`) so historical specs and timelines never break when built-in defaults evolve.

---

## 3. Scene Registry & Deterministic Compiler (`src/registry/`, `src/compiler/`)

- **`ProductionProfile` (`src/registry/profiles.ts`):** Registered `1080x1920` profiles across `30/1`, `24/1`, `60/1`, `30000/1001`, and `24000/1001` rational FPS at `48 kHz` stereo (`-14.0 LUFS` / `-1.5 dBTP` provisional Stage 3 audio targets).
- **`SceneRegistry` (`src/registry/scene-registry.ts`):** Validates `sceneType`, Zod `props`, and asset dependencies (`image`/`video` references for `media-asset-showcase`) across narration, infographic steps, metric highlight, stat comparison, kinetic hook, emphasis text card, pause beat, and CTA endcard scenes.
- **`compileProjectTimeline()` (`src/compiler/compile-timeline.ts`):**
  - Supports many-to-many segment-to-scene mappings (`1:1`, `1:N`, `N:1`) with bidirectional `segmentToSceneMap` and `sceneToSegmentMap` provenance.
  - Resolves `explicit_ms`, speech-anchored `phrase_range`, and `fill_remaining` durations.
  - Compiles sequential scenes via `compileCumulativeFrameBoundaries()` using exact `BigInt` rational accumulation (`cumulative_boundary` policy) with half-open `[startFrame, endFrame)` intervals and explicit `non_overlapping_cuts` / `overlap_subtracted` transitions.
  - Maps aligned words and cues onto `[0, totalFrames)` visual captions and maps narration, ducked BGM, and anchored SFX (`scene_start`, `word_match`, `absolute_ms`) onto integer `48 kHz` audio samples validated within `<= 0.5` frame tolerance of `anchorFrame`—without assuming fixed AAC encoder padding in `TimelineIRV1`.

---

## 4. Stage 2 Hardening Semantics & Guarantees

- **Generated Narration Path (`src/speech/generate.ts`, `generated_tts`):**
  - `InjectedSpeechGenerationProvider` + `generateAndPersistNarration()` orchestrate provider-independent TTS/clone generation, Stage 1.4 content-addressed audio ingestion (excluding mutable TTS metadata from asset SHA-256 identity), FFprobe duration validation, and routing through either validated `precomputedWords` (`generated_word`) or an explicit `fallbackRecognizer`. No commercial TTS SDK is bundled.
- **Canonical Speech Cache (`003_stage2_hardening.sql`):**
  - `speech_alignments.alignment_input_hash` (`UNIQUE WHERE NOT NULL`) keys alignments on `SPEECH_ALIGNER_VERSION`, audio SHA-256, script hash, language, provider/model identity + external timing content SHA-256, normalized `glossary`, `pauseThresholdMs`, `lowConfidenceThreshold`, and `lowMeanConfidenceThreshold`, while preserving legacy rows (`NULL`) and `timelines.speech_alignment_id` foreign keys.
- **External Cue Captions & Cumulative Overlap Math:**
  - `external_cue_alignment` retains all external SRT/VTT cues with integer-millisecond precision, diagnoses count/content mismatches (`CUE_SCRIPT_COUNT_MISMATCH`, `CUE_CONTENT_MISMATCH`, `UNANCHORED_PHRASE`), and compiles cue-level `ir.captions` (`words: []`) when captions are enabled without fabricating word timings.
  - Under `overlap_subtracted`, transition overlaps shift subsequent scenes earlier (`visualStartMs[i] = visualEndMs[i-1] - O_{i-1}`), `fill_remaining` accounts for overlap (`narrationWindowDurationMs + totalOverlapMs - fixedDurationsSum`), and every scene/transition frame boundary derives cumulatively via `integerMsToFrames(..., "nearest_half_up")`.
- **Style & Scene Registry Contracts:**
  - `resolveStylePack()` deep-merges `sceneDefaults` per `sceneType`; `StyleRepository` verifies canonical `styleHash` integrity; `003` adds `BEFORE UPDATE` immutability triggers on `style_snapshots` and non-null `style_hash` enforcement on `timelines`; `compileAndPersistTimeline()` compiles purely first and persists atomically inside `withTransaction()`.
  - `compileProjectTimeline()` enforces `SceneRegistry.supportedSegmentModes` (`ERR_UNSUPPORTED_SEGMENT_MODE`) and emits `track: "original_video"` audio clips for unmuted `media-asset-showcase` video scenes (`muted: false`) when audio stream metadata is present (rejecting unmuted video missing audio stream metadata cleanly).
