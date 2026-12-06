# Gagan Reel Engine — Stage 3: Scenes, Rendering and Quality Control Architecture

**Stage:** Stage 3 (Scenes, Rendering, Audio Mixing, Hybrid Approach C Muxing, Post-Render QC & Job Execution)  
**Version:** `3.0.0` (`render-plan.v1` / `TimelineIRV1` -> `RenderReceiptV1`)

---

## 1. Stage 3 Architectural Overview

Stage 3 consumes immutable, deterministically compiled `TimelineIRV1` timelines and resolved `StylePackV1` snapshots from Stage 2 and executes end-to-end local video production on Windows 11 (Node.js 24, Remotion `4.0.501`, FFmpeg/FFprobe `9.0.2`, SQLite):

```
TimelineIRV1 + StyleSnapshot + Ingested Assets (Stage 1.4)
   │
   ▼ [src/render/planner.ts]
buildValidatedRenderPlan()
   ├─ Validates TimelineIRV1Schema + irHash match
   ├─ Resolves & verifies StylePackV1 snapshot & local fonts (@fontsource/plus-jakarta-sans)
   ├─ Re-verifies every visual & audio asset (DB, byte size, SHA-256, optional FFprobe)
   └─ Computes deterministic renderInputHash -> persists render_input_snapshots
   │
   ├─────────────────────────────────────────────┐
   ▼ [src/audio/mixer.ts]                        ▼ [src/render/remotion-renderer.ts]
renderMasteredAudioStem()                     renderSilentVideoWithRemotion()
   ├─ 48 kHz stereo sample-exact graph           ├─ Acquires RenderResourceLimiter slot
   ├─ atrim=start_sample:end_sample              ├─ Stages ONLY referenced assets & fonts
   ├─ afade (ns samples), volume, adelay S       │  into isolated attempt temp publicDir
   ├─ sidechaincompress ducking (optional)       ├─ Bundles src/remotion/index.ts
   └─ 2-pass linear loudnorm + 48kHz resample    └─ openBrowser("chrome") + renderMedia(muted:true)
   │     -> silent/mastered 48kHz PCM WAV           -> H.264 CFR silent MP4
   └─────────────────────┬───────────────────────┘
                         ▼ [src/audio/muxer.ts]
              muxVideoAndAudioHybridC()
                 ├─ -c:v copy -fps_mode cfr
                 ├─ -c:a aac -b:a 192k -ar 48000 -ac 2
                 └─ -movflags +faststart + actual initial_padding probe
                         │
                         ▼ [src/qc/verify-output.ts]
              verifyRenderedOutputQc()
                 ├─ FFprobe -count_frames (exact frames, codecs, pix_fmt, dimensions, fps)
                 ├─ MP4 box scan (moov < mdat faststart)
                 ├─ FFmpeg ebur128 + volumedetect + silencedetect (-14 LUFS target, <= -0.3 dBTP)
                 └─ FFmpeg select(start/mid/end) + signalstats (non-black frame verification)
                         │ (only when QC passes & not cancelled)
                         ▼ [src/render/artifacts.ts + src/render/job-runner.ts]
              Atomic Promote + RenderReceiptV1 + qc_checks + status='succeeded'
```

---

## 2. Boundary Between Stage 2 and Stage 3

- **Authoritative Input Boundary:** `TimelineIRV1` (frame-integer `[startFrame, endFrame)` scenes/captions; 48 kHz sample-integer `audioClips`) plus immutable `style_snapshots` and Stage 1.4 content-addressed `assets`.
- **Plan Hashing (`renderInputHash`):** Covers `rendererVersion`, `irHash`, `styleHash`, sorted asset `(assetId, sha256)` pairs, and resolved `EncodingConfig`. Changing encoding settings, style tokens, timeline, or assets deterministically invalidates prior hashes.
- **Immutability:** Stage 3 never mutates existing Stage 2 `timelines`, `spec_snapshots`, or `style_snapshots`, and persists a per-job immutable `render_input_snapshots` row via migration `004_stage3_render_artifacts.sql`.

---

## 3. Modular Scene Rendering & Typography Guarantee

- **All 9 Registered Scene Types Implemented (`src/remotion/scenes/`):**
  1. `hook-kinetic-title` (`HookKineticTitleScene.tsx`)
  2. `narration-caption-card` (`NarrationCaptionCardScene.tsx`)
  3. `infographic-process-steps` (`InfographicProcessStepsScene.tsx`)
  4. `metric-highlight` (`MetricHighlightScene.tsx`)
  5. `data-stat-comparison` (`DataStatComparisonScene.tsx`)
  6. `media-asset-showcase` (`MediaAssetShowcaseScene.tsx`)
  7. `text-emphasis-card` (`TextEmphasisCardScene.tsx`)
  8. `pause-beat` (`PauseBeatScene.tsx`)
  9. `cta-endcard` (`CtaEndcardScene.tsx`)
- **Frame-Exact Timing:** `StageReelComposition.tsx` mounts each scene inside `<Sequence from={scene.startFrame} durationInFrames={scene.durationFrames}>` with `<SceneTransitionWrapper>`, preserving exact compiled frame boundaries (including 0-frame collapsed sub-frame transitions) rather than introducing floating-point transition drift.
- **Captions & Deterministic SRT:** `CaptionOverlay.tsx` highlights active words (`pill`, `underline`, `color_pop`) and respects `StylePackV1.safeArea` & `captions.placement`; `buildDeterministicSrtFromTimeline` emits monotonic `.srt` sidecar subtitles.
- **No Silent Font Fallback:** `resolveAndVerifyStyleFonts` (`src/render/fonts.ts`) resolves local `.woff2` files from `@fontsource/plus-jakarta-sans` (or explicitly registered `customFonts`), verifying configured `headingWeight`/`bodyWeight`/`captionWeight` exist in resolved faces and failing loudly with `ERR_FONT_MISSING_OR_UNSUPPORTED` on missing families, weights, or files. `acquireFontDelayRenderHandle` registers Remotion `delayRender` synchronously during initial render before frame 0 paints, settled via `loadStagedFontsBlocking`.
- **Short Video Source Determinism:** When a `media-asset-showcase` source video has `durationMs` shorter than its scene interval, `MediaAssetShowcaseScene` wraps `<OffthreadVideo>` in Remotion `<Freeze>` at the final safe frame so output holds deterministically without blank/EOF behavior.
- **Frame-0 Presence & Transition Compositing:** Scene entrances start with legible foreground presence (`opacity >= 0.85`), overlapping `fade` transitions hold the outgoing bottom layer opaque (`opacity: 1`) while fading the incoming layer (`0 -> 1`) to avoid midpoint brightness dips, and overlapping `slide` transitions slide the incoming full-bleed layer over a stationary outgoing backdrop so no background edges show.

---

## 4. Remotion Isolation, Concurrency & Resource Bounds

- **Asset Containment:** Content-addressed blobs in `<ENGINE_DATA_DIR>/assets/blobs` are never exposed wholesale to Chromium. `stageIsolatedPublicDir` copies only the current plan's verified fonts and `visualAssetMap` files into `<attemptDir>/work/public`, using extension-aware filenames validated by `resolveSafeContainedPath`. Staging work/bundle folders are always cleaned up in `finally`.
- **Concurrency & Cancel:** `RenderResourceLimiter` defaults to `maxConcurrentJobs = 1` on local CPU-only Windows machines and throws retryable `ERR_CONCURRENCY_LIMIT_EXCEEDED` when saturated. `openBrowser("chrome")` + `makeCancelSignal()` bridge abort/cancel signals so Chrome/headless-shell exits cleanly on cancellation or failure.

---

## 5. 48 kHz Sample-Exact Audio Mastering & Hybrid Approach C Muxing

- **Audio Mixing (`src/audio/mixer.ts`):**
  - Renders an exact-duration 48 kHz stereo `pcm_s16le` intermediate WAV stem (single AAC pass during muxing avoids double-lossy encoding).
  - Applies `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo` prior to sample-exact `atrim=start_sample:end_sample`, `asetpts=PTS-STARTPTS`, `afade` in samples (`ns=...`), `volume=...dB`, and `adelay=...S:all=1` across `narration`, `bgm`, `sfx`, and `original_video`.
  - When BGM specifies `duckingTarget` alongside narration, pads the sidechain trigger (`apad=whole_len=<totalSamples>`) and drives `sidechaincompress` so early narration EOF never truncates music.
  - When `loudnormEnabled: true`, runs 2-pass linear `loudnorm` targeting `ir.audio.targetIntegratedLufs` and `ir.audio.targetTruePeakDbtp`, explicitly downsampling `loudnorm`'s internal 192 kHz stream back to `48000 Hz` before final `atrim`. When `loudnormEnabled: false`, preserves user levels while applying a transparent unity-gain `-1.0 dBFS` `alimiter` (`level=disabled`) to prevent 16-bit PCM clipping on multi-track sums.
- **Hybrid Approach C Muxer (`src/audio/muxer.ts`):**
  - Combines the silent Remotion H.264 CFR track (`-c:v copy -fps_mode cfr`) with the mastered WAV encoded once (`-c:a aac -b:a 192k -ar 48000 -ac 2 -movflags +faststart`).
  - Probes the final MP4 with FFprobe to record actual container duration, stream durations, and AAC encoder `initial_padding` in the receipt rather than hardcoding an offset.

---

## 6. Independent Post-Render QC (`src/qc/verify-output.ts`)

Every MP4 undergoes an independent FFprobe (`-count_frames -show_format -show_streams -of json`) + FFmpeg (`ebur128=peak=true,volumedetect,silencedetect`, `select` + `signalstats`) pass plus MP4 `moov`/`mdat` faststart inspection covering all 8 `QcCheckType`s:
1. `stream_format` (MP4 container, `moov < mdat`, H.264 `yuv420p` or JPEG-encoded `yuvj420p`, exact dimensions, strict rational FPS within `0.005` — distinguishing `30/1` vs `30000/1001` and `24/1` vs `24000/1001` — `r_frame_rate` vs `avg_frame_rate` CFR consistency check, plus AAC 48 kHz stereo when audio clips exist).
2. `frame_count` (`nb_read_frames === ir.video.totalFrames`).
3. `output_duration` (`|videoActualDurationMs - expectedDurationMs| <= 55ms`).
4. `visual_frames` (evenly spaced `5..12` frames, or all frames when `<= 5`; requires complete extraction of all requested samples and flags any individual sampled pure-black frame rather than requiring all frames to be black).
5. `av_sync_offset` (strictly separates MP4 edit-list-adjusted presentation timestamp offset `audio.startTimeMs - video.startTimeMs`, encoder `initial_padding`, and stream duration difference; does not double-count `initial_padding` atop presentation PTS and explicitly reports container telemetry only, not perceptual lip-sync).
6. `audio_silence` (track-aware: distinguishes continuous programme audio vs. sparse SFX-only timelines with transient peaks `> -40 dB`, rejecting dead/missing expected audio and parsing `-inf` digital silence outputs cleanly).
7. `integrated_loudness` (evaluates against `plan.ir.audio.targetIntegratedLufs` rather than a hardcoded `-14 LUFS`, keeping loudness logically separate from silence and true peak).
8. `true_peak` (hard ceiling `<= -0.3 dBTP`).

`executeRenderJob` **never** commits `succeeded` or writes `render_receipts` / `qc_checks` unless all hard checks pass.

---

## 7. Job Lifecycle, Atomic Commit, Cancellation & Crash Recovery

- **Recoverable Atomic Commit Protocol (`src/render/job-runner.ts`, `src/db/repositories/job-repo.ts`):**
  - Staging outputs remain inside `renders/<projectId>/<jobId>/attempt-<n>/staging/` until independent QC passes (`verifying_qc`).
  - Pre-commit rows in `render_artifacts` store normalized relative paths (`toDataDirRelativePath`) with `'staging'` status; no `'committed'` rows are written prior to the commit transaction.
  - After `promoteStagingArtifactAtomic` places final outputs in `attempt-<n>/`, `JobRepository.commitSucceededRender` atomically commits `render_receipts`, `qc_checks`, `'committed'` `render_artifacts` rows, and the `'succeeded'` job transition inside **one SQLite transaction** enforcing `worker_run_id` lease ownership and `cancel_requested = 0`.
- **Failure / Cancel / Reconciliation (`src/render/artifacts.ts`):**
  - Failed or cooperatively cancelled jobs delete transient `staging/` and `work/` files and persist terminal status (`failed` / `cancelled`) with zero receipt creation.
  - `recoverInterruptedRenderJobs` + `reconcileUnreceiptedRenderArtifacts` mark expired active leases `ERR_PROCESS_INTERRUPTED`, quarantine orphaned staging or post-promotion unreceipted `attempt-<n>/` files into `renders/_quarantine/<jobId>/`, update matching `render_artifacts` rows to `'quarantined'`, and verify `listCommittedReceiptArtifactPaths()` + `getReceiptByJobId()` so recovery and retries **never** disturb any valid committed receipt artifact and are idempotent across repeated invocations.

---

## 8. Verification Commands

```bash
# TypeScript verification across all stages
npm run typecheck

# Full Stage 3 unit + real Remotion/FFmpeg/FFprobe integration suite
npm run test:stage3

# Regression suites across Stages 0–2
npm run test:core
npm run test:db
npm run test:assets
npm run test:stage2
npm run test:speech
npm run test:audio
npm run test:timeline
```
