# Stage 0.6 — Deterministic Integer-Frame Timeline Compilation Report (Spike E)

> **Scope**: Isolated Stage 0.6 feasibility implementation under `spikes/timeline/`, `fixtures/timeline/`, and `out/spike-timeline/`. Neither `gagan-creator-os` nor `ai-reel-engine` was modified.

---

## 1. Input Fixture Structure ([mock-infographic-reel.v1.json](file:///C:/Users/gagan/Desktop/gagan-reel-engine/fixtures/timeline/mock-infographic-reel.v1.json))

- **Versioned Mock Type**: `MockProductionSpecV1Spike` (`specVersion: "0.1.0-spike"`). Explicitly a spike fixture, not the Stage 1 Creator OS integration contract.
- **Output Profile**: `1080×1920`, rational FPS `30/1`, `48000 Hz` audio sample rate.
- **5 Production Segments & 5 Script Sections** (`~18.5s`):
  - `seg-01` (`hook`): *"Most creators wait twenty minutes for cloud video renders. You don't have to."*
  - `seg-02` (`explanation_and_stats`): *"Here is how a local engine works: first, validate every asset; next, render crisp infographics at 30 FPS; finally, master audio to minus 14 LUFS."*
  - `seg-03` (`comparison_cloud`): *"Cloud pipelines charge monthly credits and add upload delays."*
  - `seg-04` (`comparison_local`): *"Local rendering runs offline in 18 seconds with zero recurring fees."*
  - `seg-05` (`conclusion_cta`): *"Save this workflow and test the Stage 0 pipeline today."*
- **Synthetic Word Timings**: Clearly marked `timingOrigin: "synthetic_mock_fixture"` (never presented as real ASR output) and validated/aligned via Stage 0.4's `ingestExternalJson()` + `alignScriptToWords()`.
- **Multi-Track Audio Clips**: Trimmed `vo-main-a` (`trimStartMs=250`, `durationMs=10400`), `700 ms` silence gap (`10400..11100 ms`), `vo-main-b` (`startMs=11100`, `durationMs=7400`), continuous `music-bed` (`18500 ms` with ducking & fades), sub-frame `sfx-hook` (`startMs=120`, `5760` samples), overlapping `sfx-transition` (`startMs=10650`), and `sfx-muted` (`muted: true`).

---

## 2. `TimelineIRV1Spike` Structure ([types.ts](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/timeline/types.ts))

- `schemaVersion`: `"timeline-ir-v1-spike"`, `compilerVersion`: `"0.6.0-spike"`, `roundingPolicy`: `"nearest_half_up"`.
- `outputProfile`: `{ width, height, fps: { numerator, denominator }, totalFrames, audioSampleRate, totalAudioSamples }`.
- `provenance`: `{ specId, specVersion, inputContentHash, timingOrigin, language, segmentToSceneMap, sceneToSegmentMap }`.
- `assets[]`: Deterministically sorted by `id`, fixture-relative `relativePath` + `sha256` (zero machine-specific absolute paths).
- `scenes[]`: Contiguous half-open `[startFrame, endFrame)` integer frame spans (`sceneId`, `blueprintId`, `order`, `sceneType`, `startFrame`, `endFrame`, `durationFrames`, `sourceSegmentIds[]`, `sourceScriptSectionIds[]`, `params`).
- `captions[]`: Sample-accurate caption cues (`captionId`, `order`, `text`, `startSample`, `endSample`, `sceneId`, `sourceSegmentIds[]`, `sourceScriptSectionIds[]`, `meanConfidence`).
- `audioClips[]`: Sample-accurate audio events (`clipId`, `sourceClipId`, `assetId`, `role`, `startSample`, `endSample`, `durationSamples`, `trimStartSample`, `fadeInSamples`, `fadeOutSamples`, `volume`, `muted`, `ducking`).
- `diagnostics[]`: Explicit errors and warnings (`severity`, `code`, `message`, `entityId`).

---

## 3. Many-to-Many Segment-to-Scene Mapping Proof

Verified in `out/spike-timeline/compiled-timeline-ir.json` and `timeline.test.ts`:
- **Case A (1 -> N Expansion)**: `seg-02` (`sec-02`) expands into **3 sequential engine scenes**:
  - `scn_002_bp-02a-context` (`[96, 168)`, `72` frames, `context_title`)
  - `scn_003_bp-02b-stat` (`[168, 243)`, `75` frames, `animated_stat`)
  - `scn_004_bp-02c-detail` (`[243, 333)`, `90` frames, `detail_callout`)
  All three retain `sourceSegmentIds: ["seg-02"]` and `sourceScriptSectionIds: ["sec-02"]`.
- **Case B (N -> 1 Merge)**: `seg-03` (`sec-03`) and `seg-04` (`sec-04`) combine into **1 continuous comparison scene**:
  - `scn_005_bp-03-comparison` (`[333, 504)`, `171` frames, `comparison_split`)
  Retains `sourceSegmentIds: ["seg-03", "seg-04"]` and `sourceScriptSectionIds: ["sec-03", "sec-04"]`.

---

## 4. Video & Audio Clock Models + Rounding Policy ([rational-clock.ts](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/timeline/rational-clock.ts))

- **Visual Clock**: Integer frame indices in half-open `[startFrame, endFrame)` intervals, rational FPS `{ numerator, denominator }` (tested at `24/1`, `25/1`, `30/1`, `60/1`), accumulated with `compileIntegerFrameSpans()` from Stage 0.5 (`spikes/audio/clock.ts`).
- **Audio Clock**: Integer sample positions at `48000 Hz` via `msToAudioSamples()` (`spikes/audio/clock.ts`). Audio offsets and trims (`sfx-hook` at `120 ms` = `5760` samples, `sfx-transition` at `10650 ms` = `511200` samples) keep sub-frame sample precision without rounding to video frames.
- **Single-Boundary Rounding Policy**: Millisecond scene durations convert once to integer frames via `(ms * fps.numerator) / (1000 * fps.denominator)` using `nearest_half_up` (with `ceil` and `floor` options tested).
- **Important 24 FPS Quantization Finding**: At `24/1` FPS (`41.667 ms/frame`), summing individually rounded `100 ms`-based scene durations (`77 + 58 + 60 + 72 + 137 + 41 = 445` frames = `18,541.67 ms`) differs by `+1` frame from `msToFrames(18500, 24/1) = 444`. `outputProfile.totalFrames` is strictly defined as `sum(scenes.durationFrames)` so `totalFrames === scenes[last].endFrame` and `totalAudioSamples` covers all compiled audio clips (`888,000 <= 890,000`).

---

## 5. Compiler Stages, Canonical Serialization & Diagnostics

1. **Compiler Pipeline ([compiler.ts](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/timeline/compiler.ts))**: Validate schema/FPS/IDs/refs -> Sort blueprints deterministically (`order`, then `id`) -> Compute half-open frame spans -> Verify segment coverage & duration consistency -> Align script + synthetic/external timings via Stage 0.4 (`ingestExternalJson`, `alignScriptToWords`) -> Group captions with scene provenance -> Compile audio clips to `48 kHz` samples + detect gaps/overlaps -> Emit `TimelineIRV1Spike` + canonical SHA-256 hash.
2. **Canonical JSON ([canonical-json.ts](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/timeline/canonical-json.ts))**: Lexicographically sorts all object keys recursively, forbids `undefined`, `NaN`, and `Infinity`, normalizes input arrays before hashing `inputContentHash`, and produces reproducible SHA-256 digests (`65d2100a5d75ea8982a114d7de4799a2e281508415781dd007c60db94a848e36` across repeated and array-shuffled runs).
3. **Hard Errors vs. Warnings**:
   - *Hard Errors*: `NON_FINITE_NUMBER`, `INVALID_SCHEMA_VERSION`, `UNSUPPORTED_FPS`, `INVALID_SAMPLE_RATE`, `INVALID_DIMENSIONS`, `DUPLICATE_ID`, `EMPTY_SCENES`, `NEGATIVE_OR_ZERO_DURATION`, `MISSING_REFERENCE`, `NEGATIVE_OFFSET_OR_TRIM`, `TRIM_EXCEEDS_ASSET`, `UNMAPPED_SEGMENT`, `CAPTION_OUTSIDE_TIMELINE`, `AUDIO_CLIP_EXCEEDS_TIMELINE`.
   - *Warnings*: `SYNTHETIC_TIMING_FIXTURE`, `SCENE_DURATION_MISMATCH`, `SUBFRAME_AUDIO_OFFSET`, `VO_SILENCE_GAP`, `AUDIO_OVERLAP_DETECTED`, `UNALIGNED_SCRIPT_WORD`.

---

## 6. Test Results (`npm run test:timeline` — 8/8 Passed)

1. Valid multi-segment fixture (`555` frames, `888,000` samples, contiguous `[startFrame, endFrame)`, Case A 1->3 & Case B 2->1) — **PASS**
2. Audio sample offsets, trims (`12,000` samples), sub-frame SFX (`5,760` samples), exact boundary (`888,000`), and `33,600`-sample silence gap — **PASS**
3. Overlapping same-role audio detection (`AUDIO_OVERLAP_DETECTED`) — **PASS**
4. Determinism across shuffled input arrays (`assets`, `sceneBlueprints`, `audioClips`, `scriptSections`) and reordered object keys — **PASS**
5. Canonical JSON rejection of `undefined`, `NaN`, `Infinity` — **PASS**
6. 24 / 25 / 30 / 60 FPS compilation + `nearest_half_up` / `ceil` / `floor` fractional rounding — **PASS**
7. Long 500-scene sequence (`500 * fps` exact frames across 24/25/30/60 FPS, zero drift) — **PASS**
8. All structural errors and consistency warnings — **PASS**

---

## 7. Known Limitations & Stage 1 Architectural Decisions

- **Carry into Stage 1 Production Architecture**:
  - Integer-frame half-open `[startFrame, endFrame)` visual clock + `48 kHz` sample-accurate audio clock.
  - Explicit many-to-many segment-to-scene provenance (`segmentToSceneMap` / `sceneToSegmentMap`).
  - Canonical JSON serialization + SHA-256 content-addressable IR & input fingerprints.
  - Hard-error vs warning diagnostic separation.
- **Explicitly Undecided Until Stage 1 Contract Design**:
  - Transition overlap semantics in `TimelineIR` (`TransitionSeries` overlap subtraction vs explicit transition track).
  - NTSC fractional FPS (`30000/1001` / `24000/1001`) support if non-integer FPS footage requires drop-frame preservation.
  - Final scene-parameter Zod schemas and Creator OS Stage 6 handoff bundle mapping rules.
  - Whether per-scene rounding at `24 FPS` should use cumulative boundary rounding (`round(cumMs[i]) - round(cumMs[i-1])`) vs independent scene duration rounding.

---

## 8. Reproduction Commands

```powershell
npm run typecheck
npm run test:timeline
npm run spike:timeline
```
