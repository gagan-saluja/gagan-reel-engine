# Gagan Reel Engine — Stage 5 Architecture & Operations Guide

**Repository:** `gagan-reel-engine`  
**Stage:** Stage 5 — Intelligent Creator Production Capabilities (Hardened & Integrated)

---

## 1. Architecture Summary & Pipeline Integration Boundaries

Stage 5 extends the local-first Reel Engine pipeline atop Stages 0–4 without modifying `gagan-creator-os`, legacy `ai-reel-engine`, or already-applied migrations (`001`–`005`).

New transformations never mutate original source assets, alignments, or existing project snapshots, and are strictly gated between **default pipeline behavior**, **opt-in `EngineProjectSpecV1.stage5Processing` orchestration**, **advisory-only helpers**, and **reduced-capability interfaces requiring optional external/injected providers**:

```text
Ingested Asset (SHA-256 blob + FFprobe)
  ├── [Opt-In / CLI] MediaAnalysisProvider (`FfmpegLocalMediaAnalyzer`: FFmpeg/FFprobe filters)
  │     └── Cached in `media_analyses` keyed by `(asset_sha256, analyzer_version, analysis_kind, config_hash)`
  │         where `config_hash` includes `{ providerId, version, config, ffmpegVersion, ffprobeVersion }`.
  │         Corrupt/schema-invalid JSON rows are quarantined/deleted cleanly and re-analyzed.
  ├── [Opt-In: stage5Processing.audioEnhancement] `FfmpegLocalAudioEnhancer`
  │     └── Runs before trimming/mixing -> creates NEW content-addressed 48kHz PCM WAV + provenance
  ├── [Opt-In: stage5Processing.silenceCompression] `buildSilenceCompressionPlan` + `trimAudioWithPlanAndPersist`
  │     └── Normalizes intervals, protects phrase pauses, physically cuts WAV via FFmpeg `keepRegions`,
  │         persists NEW content-addressed WAV, remaps `SpeechAlignmentV1` with `transformProvenance`,
  │         and creates a derived `spec_snapshots` row with compressed audio duration
  ├── [Opt-In: stage5Processing.reframing] `planAssetReframe`
  │     └── 0/90/180/270 swapped `cqh x cqw` Remotion framing + safe-area clamping (no fake neural tracker)
  ├── [Opt-In: stage5Processing.beatAlignment] `LocalEnergyBeatProvider` + `alignSceneBoundariesToBeats`
  │     └── Confidence-gated, speech-phrase-protected, transition-overlap-safe snapping in compiler
  ├── [Advisory Only] `adviseAssetMatchesForSpec` / `matchAssetsToScenes`
  │     └── Recommends B-roll & flags missing/reused assets without mutating editorial specs
  ├── [Default: Pre-Render Gate] `evaluateTimelineContentQc` (inside `executeRenderJob`)
  │     └── Blocks hard timing/caption/CTA/logo errors BEFORE Chromium launches; records warnings
  └── [Default: Post-Render Gate] `verifyRenderedOutputQc`
        └── FFprobe container/FPS/frame-count + `audio_clipping` hard fail + center-crop black check
            + `freeze_frames` / `letterbox_bars` (with explicit `diagnostic_inconclusive` warnings on FFmpeg fail)
```

---

## 2. Contracts & Additive Persistence (`005`)

- **Contracts:**
  - [`src/contracts/intelligence.v1.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/contracts/intelligence.v1.ts): `ProviderCapabilityEntry` (including `integrationMode` & `defaultEnabledInRender`), `MediaAnalysisV1`, `ReframePlanV1` (including `cssRotationDeg`), `AssetMatchPlanV1`, `SpeechTrimPlanV1`, `BeatAnalysisV1` (including `tempoStability`, `bpmRange`, `analysisNotes`).
  - [`src/contracts/project-spec.v1.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/contracts/project-spec.v1.ts): backward-compatible optional `stage5Processing` (`silenceCompression`, `audioEnhancement`, `beatAlignment`, `reframing`, `preRenderQc`, `platformPresetKey`, `brandKitId`/`brandKitVersion`, `brandOverlay`, `captionStyleExtended`, `defaultMotionPreset`).
  - [`src/contracts/speech.v1.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/contracts/speech.v1.ts): optional `transformProvenance` on `SpeechAlignmentV1` preserving `sourceAudioAssetId`, `sourceAudioAssetSha256`, `sourceAlignmentInputHash`, `sourceDurationMs`, `transformedAudioAssetId`, `transformedAudioAssetSha256`, `trimPlanHash`, `trimmedDurationMs`, `removedSilenceMs`, and `audioProcessorVersion`.
  - [`src/contracts/timeline-ir.v1.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/contracts/timeline-ir.v1.ts): optional `video.productionProfileId`, `video.defaultMotionPreset`, `video.brandOverlay`, `video.captionStyleExtended`, `video.platformTechnicalSpec`, `provenance.speechAlignmentId`, `provenance.stage5Transformations`.
  - [`src/contracts/render-job.v1.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/contracts/render-job.v1.ts): extended `QcCheckTypeSchema` (`freeze_frames`, `letterbox_bars`, `audio_clipping`, `timeline_content`) and optional `stage5Processing` provenance summary on `RenderReceiptV1`.
  - [`src/contracts/brand-kit.v1.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/contracts/brand-kit.v1.ts): `BrandKitV1`, `RenderBrandOverlayConfig`, `CaptionStyleExtendedConfig`, `PlatformTechnicalSpec`, `MotionPresetId`, `ImageMotionPreset`, `RichCaptionStylePreset`.
  - [`src/contracts/style-pack.v1.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/contracts/style-pack.v1.ts): extended `aspectRatioLabel` (`"4:5"`) & optional `composition` override support cleanly in [`src/styles/resolver.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/styles/resolver.ts).
- **Migration [`005_stage5_intelligence_and_brands.sql`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/db/migrations/005_stage5_intelligence_and_brands.sql):** Unchanged and regression-tested both on empty DBs and populated Stage 0–4 on-disk databases ([`migration-005-upgrade.test.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/tests/db/migration-005-upgrade.test.ts)).

---

## 3. Canonical Compilation & Render Identity Separation

1. **Compilation Identity (`TimelineIRV1.determinism.inputContentHash` + `irHash`):**
   - Covers `spec` (with `stage5Processing`), `speechAlignment` (words, phrases, `audioDurationMs`, `alignmentInputHash`, `transformProvenance`), `speechAlignmentId`, `resolvedProfile` (`id`, `width`, `height`, `fps`, `targetIntegratedLufs`, `targetTruePeakDbtp`, `defaultCaptionPlacement`, `defaultMotionPreset`, `requireCta`), `resolvedStyle.styleHash`, `transitionOverlapPolicy`, `brandOverlay`, `captionStyleExtended`, `platformTechnicalSpec`, and any active `beatAnalysis` / `reframePlans`.
   - `compilePlatformDeliveryVariants` ([`src/delivery/variants.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/delivery/variants.ts)) only reuses an existing timeline row when `(specSnapshotId, speechAlignmentId, inputContentHash, irHash)` match identically, and explicitly records `status: "compiled"` (never `"rendered"`).
   - `renderPlatformDeliveryVariants` executes `executeRenderJob` per compiled variant (propagating `platformTechnicalSpec` CRF/bitrate/LUFS into actual Remotion & FFmpeg calls) and sets `"rendered"` only upon receipt commit.
2. **Render Identity (`RenderPlanV1.renderInputHash`):**
   - Covers `rendererVersion`, `irHash`, `styleHash`, `fonts`, `assets`, `encoding` (`crf`, `audioBitrate`, `loudnormEnabled`, `pixelFormat`, etc.), `brandOverlay`, `captionStyleExtended`, `platformTechnicalSpec`, and `creativeExceptions` ([`src/render/planner.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/render/planner.ts)). No visual/encoding change can share a stale `renderInputHash`.

---

## 4. Integration Map, Capability Matrix & Honest Limitations

| Capability | Integration Mode | Default in Normal Render | Notes & Limitations |
|---|---|---|---|
| Pre-render `evaluateTimelineContentQc` | Integrated (`executeRenderJob`) | **Enabled** | Hard-fails missing CTA, bad scene continuity, caption bounds, invalid logo asset before Chromium |
| Post-render `verifyRenderedOutputQc` | Integrated (`executeRenderJob`) | **Enabled** | Stage 3 hard guarantees preserved + `audio_clipping` + center-crop black check + `diagnostic_inconclusive` warnings |
| Silence Compression (`trimAudioWithPlanAndPersist` + `remapSpeechAlignmentWithTrimPlan`) | Opt-in (`stage5Processing.silenceCompression.enabled`) | Disabled | Merges overlapping silences, preserves moderate intra-phrase pauses (`<= 1500ms` default), trims actual WAV via FFmpeg |
| Audio Enhancement (`FfmpegLocalAudioEnhancer`) | Opt-in (`stage5Processing.audioEnhancement.enabled`) | Disabled | Highpass + `afftdn` + EQ + `-1.2 dB` limiter; reports `noiseFloorDb: null` when quiet frames are absent rather than faking peak as noise floor; skips double-enhancement |
| Smart Reframing (`planAssetReframe`) | Opt-in (`stage5Processing.reframing.enabled`) + CLI `reframe` | Disabled | Quarter-turn (`0/90/180/270`) swapped container geometry (`cqh x cqw`), safe-area clamped saliency (`[18%, 82%]`), rejects arbitrary `45°`; **`hasActiveSubjectTracking: false`** without external ML tracker |
| Beat Alignment (`LocalEnergyBeatProvider`) | Opt-in (`stage5Processing.beatAlignment.enabled`) + CLI `beats` | Disabled | Reports `tempoStability` & `bpmRange` on changing tempos; confidence-gated (`>= 0.45`), skips protected speech phrases, preserves overlaps & `totalFrames` |
| Asset Matcher (`adviseAssetMatchesForSpec` / `matchAssetsToScenes`) | **Advisory-only** | Disabled | Returns scores, gaps, reuse warnings + explicit opt-in `applyAcceptedRecommendations()` helper |
| Multi-frame neural subject tracking / neural Studio Sound / Stage 6 timeline UI | **Unavailable locally / Deferred** | Unavailable | Supported via `ReframingFocusProvider` / `AudioEnhancementProvider` plugin interfaces; visual NLE remains Stage 6 |

---

## 5. CLI & Operations

- [`src/cli/reel-engine-cli.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/src/cli/reel-engine-cli.ts) commands:
  - Production pipeline: `import`, `render`, `status`, `cancel`, `recover`.
  - Standalone Stage 5 utilities: `capabilities` (reports availability, integration mode & default status honestly), `analyze`, `reframe`, `beats`.
- Representative benchmark baseline verified in [`brand-delivery-scenes-qc.test.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/tests/stage5/brand-delivery-scenes-qc.test.ts): `4:5 Portrait 30/1 FPS` (`reel-portrait-4x5-1080x1350-30fps`), `108` frames / `3600 ms`, `3` scenes + brand overlay + rich `karaoke_fill` captions + FFmpeg QC; separate integration tests in [`stage5-e2e-integration.test.ts`](file:///C:/Users/gagan/Desktop/gagan-reel-engine/tests/stage5/stage5-e2e-integration.test.ts) verify real NTSC `30000/1001`, rotated `90°`/`180°`/`270°` geometry across `9:16` & `16:9` & `1:1`, silence-compressed FFmpeg trim + render, enhanced audio render, platform delivery spec propagation (`crf`/`audioBitrate`/`LUFS`), beat snapping, and QC resilience.
