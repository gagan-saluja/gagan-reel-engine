# Gagan Reel Engine — Stage 1.1 Architecture & Contract Design

**Status:** Stage 1.1 Design Specification (Reconciled Read-Only Architectural Proposal)  
**Repository:** `C:\Users\gagan\Desktop\gagan-reel-engine`  
**Stage:** Reel Engine Stage 1.1 — Core Contracts, SQLite State & Media/Asset Pipeline Design  
**Evidence Base:** Reel Engine Stage 0 Feasibility Baseline (`docs/stage-0/*.md`, `spikes/*`, `fixtures/*`) & Creator OS Stage 5 Inspection (`C:\Users\gagan\Desktop\gagan-creator-os`)

> [!IMPORTANT]
> **Verified Baseline vs. Proposed Design:**
> - **Verified Baseline Facts** come directly from Reel Engine Stage 0 empirical runs in this repository and read-only inspection of Creator OS Stage 5 schemas and repositories (`002`–`010` migrations, `review-repo.ts`, `asset-storage.ts`, `INTEGRATION_CONTRACT.md`).
> - **Stage 1 Proposals** (TypeScript contract outlines, SQLite outline, module layout, lifecycle transitions, error codes, and provisional QC targets below) are **unimplemented design specifications**. No production code, migrations, or databases exist yet.

---

## 1. Responsibility Boundaries: Creator OS vs. Gagan Reel Engine

Creator OS (`ADR-001` through `ADR-011`, `002`–`010` SQLite migrations) remains the sole editorial and approval authority. Gagan Reel Engine is an independent, local-first production and rendering engine.

| Domain / Concern | Creator OS (Stage 5 — Authority) | Gagan Reel Engine (Production Engine) | Handoff Boundary / Contract |
| :--- | :--- | :--- | :--- |
| **Editorial Strategy, Research & Claims** | Owns `content_items`, `creative_briefs`, `brief_requirements`, `script_claim_links`, `script_compliance_checks`, and `segment_claim_links` (`evidence_origin: independent_research \| brand_provided`). | **Does not verify claims or rewrite facts.** Preserves editorial identifiers as read-only provenance. | `CreatorHandoffV1` carries pass-through reference IDs and `approvalGate` attestation metadata for traceability. |
| **Scripts & Creative Intent** | Owns `script_drafts`, immutable `script_versions`, `script_sections`, `style_profiles` (`profile_kind: creator_inspired \| user_original`), `format_templates`, `reference_blueprints`, and `production_plans` / `production_segments` (11 `segment_mode` values). | **Interprets intent into visual/audio directives.** Resolves `StyleProfile` + `FormatTemplate` mappings onto registered `StylePack` tokens and `SceneRegistry` bindings; maps segments `1:1`, `1:N`, or `N:1` to visual scenes. | `CreatorHandoffV1` -> Normalizer produces `EngineProjectSpecV1`. |
| **Human Review & Approval Gate** | Owns `review_cycles` (5 areas / 25 checklist items), `review_feedback_items`, and `approval_records` (`material_fingerprint`, `snapshot_hashes_json`, `reviewed_context_snapshot_json`). | **Enforces approval trust policy before `approved_production` runs;** tracks `draft_preview` distinctly through project, job, receipt, and QC provenance. Never weakens or mutates Creator OS approval records. | `CreatorHandoffV1.approvalGate` carries approval metadata plus an `approvalAttestation` contract verified at ingest (see Section 4.1 & 4.2). |
| **Source Assets & Storage** | Owns `creative_assets` (`storage_kind: local_file \| external_url \| inline_text`, `relative_path`, `mime_type`, `file_size_bytes`) under `ASSETS_DIR=./data/assets`. *(Verified gaps: `004_stage4_creative_briefs.sql` has no `sha256` column, and `asset-storage.ts` `ALLOWED_ASSET_MIME_BY_EXT` omits `.wav/.mp3/.m4a/.aac`.)* | **Owns offline-deterministic content-addressed store** (`assets/blobs/` + SHA-256 verification + FFprobe metadata). Materializes or requires pre-bundled local files for renderable media; external URLs stay non-rendered editorial metadata only. Never accesses `creator-os.sqlite` or `creator-os/data/assets`. | `Creator OS Stage 6` (with `Reel Engine Stage 4` adapter) exports resolved local asset files and SHA-256 checksums inside the handoff bundle. |
| **Speech Alignment & Audio Mastering** | May supply raw narration audio, authorized voice-clone audio, TTS directives, or pre-timed SRT/VTT/JSON. | **Owns speech execution & A/V mastering:** external SRT/VTT/JSON bypass or configurable Python `faster-whisper` worker + DP script aligner (`spikes/speech/align.ts`), plus FFmpeg 2-pass `loudnorm`, ducking, and CFR muxing. | Alignment data, audio stems, and `RenderReceiptV1` encoding metrics stay owned by Reel Engine. |
| **Timeline Compilation & Rendering** | Knows approximate `estimated_duration_sec` / `duration_estimate_sec` in seconds. | **Owns frame-exact & sample-exact compilation:** `RationalFrameRate`, integer `[startFrame, endFrame)` scene intervals, `48 kHz` integer sample clip intervals, `TimelineIRV1`, Remotion `4.0.501` silent render, and FFmpeg muxing. | Engine emits `RenderReceiptV1` and optional result bundle back to Creator OS `HANDOFF_DIR/inbox/`. |
| **SQLite State & Job Lifecycle** | Owns `creator-os.sqlite` (editorial state & `publishing_packages` `1.1.0`). | **Owns `reel-engine.sqlite`** (`projects`, `handoff_imports`, `spec_snapshots`, `assets`, `speech_alignments`, `timelines`, `render_jobs`, `job_events`, `render_receipts`, `qc_checks`). | Strict database isolation (`ADR-001`); versioned filesystem bundles only (`HANDOFF_DIR/{outbox,inbox}`). |

---

## 2. High-Level Production Architecture

```text
+-----------------------------------------------------------------------------------+
|                        CREATOR OS (Stage 5+ — Editorial Authority)                |
|  ContentItem -> Brief -> ScriptVersion -> ProductionPlan -> ApprovalRecord         |
|  Creator OS Stage 6 Exporter (Future): bundles Handoff + Attestation + Assets     |
+-----------------------------------------+-----------------------------------------+
                                          |
                                          | Versioned Filesystem Handoff Bundle
                                          | (handoff.manifest.json + assets/)
                                          v
+-----------------------------------------------------------------------------------+
|                        GAGAN REEL ENGINE (Local-First Service/CLI)                |
|                                                                                   |
|  +---------------------------+     +-------------------------------------------+  |
|  | 1. Handoff & Validation   |     | 5. SQLite State Store (node:sqlite)       |  |
|  |  - Zod schema validation  |---->|  - projects / handoff_imports             |  |
|  |  - Approval attestation   |     |  - spec_snapshots / assets / alignments   |  |
|  |  - SHA-256 asset ingest   |     |  - timelines / render_jobs / job_events   |  |
|  |  - Normalize -> SpecV1    |     |  - render_receipts / qc_checks            |  |
|  +-------------+-------------+     +---------------------+---------------------+  |
|                |                                         ^                        |
|                v                                         |                        |
|  +---------------------------+                           |                        |
|  | 2. Media & Speech Stage   |                           |                        |
|  |  - FFprobe metadata       |---------------------------+                        |
|  |  - External SRT/VTT/JSON  |  (Configurable resource profile; initial 15.4 GB   |
|  |    OR configurable ASR    |   host policy runs speech worker before Chromium   |
|  |  - DP script aligner      |   and caps concurrent renders at 1)              |
|  +-------------+-------------+                                                    |
|                |  (AlignedWords + MediaProbes + EngineProjectSpecV1)              |
|                v                                                                  |
|  +---------------------------+     +-------------------------------------------+  |
|  | 3. Deterministic Compiler |     | 4. Hybrid Render & QC Pipeline            |  |
|  |  - RationalFrameRate      |---->|  - Step A: FFmpeg 2-pass audio mastering  |  |
|  |  - Cumulative rounding    |     |    -> mixed .m4a (AAC-LC, 48 kHz)         |  |
|  |  - Distinct visual/audio  |     |  - Step B: Remotion 4.0.501 silent MP4    |  |
|  |    authoritative clocks   |     |    (Chromium headless, React 18.3.1)      |  |
|  |  - Canonical JSON + SHA256|     |  - Step C: FFmpeg CFR mux + faststart     |  |
|  |  -> TimelineIRV1          |     |  - Step D: Probe + loudness + A/V sync QC |  |
|  +---------------------------+     +---------------------+---------------------+  |
|                                                          |                        |
+----------------------------------------------------------+------------------------+
                                                           |
                                                           v
                                        Final MP4 + RenderReceiptV1 JSON
                                 (+ Optional Engine Result -> Creator OS inbox)
```

---

## 3. Proposed Repository & Module Structure

Reel Engine Stage 0 feasibility spikes stay isolated under `spikes/` and `fixtures/` during Stage 1+ development so baseline verification harnesses remain intact while production modules are built incrementally under `src/`.

```text
gagan-reel-engine/
├── docs/
│   ├── stage-0/                         # Verified Stage 0 baseline & feasibility reports
│   └── stage-1/                         # Stage 1.1 design & decisions specs (this stage)
├── fixtures/                            # Stage 0 fixtures (local fixtures remain valid pre-Stage 4)
├── spikes/                              # Stage 0 feasibility spikes (unchanged reference)
├── src/                                 # Proposed production codebase (Reel Engine Stage 1+)
│   ├── contracts/                       # Stage 1.2: Versioned Zod schemas & TS types
│   │   ├── common.ts                    # RationalFrameRate, Hash, ProfileId, Error envelopes
│   │   ├── creator-handoff.v1.ts        # CreatorHandoffV1 + approvalAttestation contract
│   │   ├── project-spec.v1.ts           # EngineProjectSpecV1 schema
│   │   ├── timeline-ir.v1.ts            # Production TimelineIRV1 schema
│   │   └── render-job.v1.ts             # RenderJob, RenderReceiptV1, QcReport schemas
│   ├── core/                            # Stage 1.2: Pure deterministic utilities (no I/O)
│   │   ├── canonical-json.ts            # Promoted from spikes/timeline/canonical-json.ts
│   │   ├── rational-clock.ts            # Promoted from spikes/timeline/rational-clock.ts + audio/clock.ts
│   │   ├── errors.ts                    # Typed EngineError taxonomy & remediation hints
│   │   └── hashing.ts                   # SHA-256 helpers for JSON & streaming files
│   ├── db/                              # Stage 1.3: node:sqlite DAL & sequential SQL migrations
│   │   ├── connection.ts                # WAL mode, foreign_keys=ON, busy_timeout
│   │   ├── migrator.ts                  # Idempotent forward SQL migration runner
│   │   ├── migrations/                  # 001_initial_engine_state.sql, ...
│   │   └── repositories/                # project, handoff, asset, timeline, job, receipt repos
│   ├── assets/                          # Stage 1.4: Local asset ingest, SHA-256 & FFprobe inspect
│   │   ├── ingest.ts                    # Verify SHA-256, materialize to assets/blobs/
│   │   ├── ffprobe.ts                   # Structured video/audio/image metadata extraction
│   │   └── storage-layout.ts            # Content-addressed & job workspace paths
│   ├── handoff/                         # Stage 1.5 (normalized input) & Stage 4 (Creator OS bridge)
│   │   ├── importer.ts                  # Reads manifest, validates assets & approval trust gate
│   │   └── normalizer.ts                # Maps CreatorHandoffV1 -> EngineProjectSpecV1
│   ├── registry/                        # Stage 1.5 / Stage 2: Profiles, StylePacks & SceneRegistry
│   │   ├── profiles.ts                  # 1080x1920 vertical profiles, codec & provisional loudness targets
│   │   ├── style-packs.ts               # Token sets mapped from Creator OS StyleProfiles
│   │   └── scene-registry.ts            # Registered scene types + Zod prop schemas + mode defaults
│   ├── speech/                          # Stage 2: Speech provider abstraction & DP alignment
│   │   ├── provider.ts                  # Configurable SpeechProvider + external SRT/VTT/JSON reader
│   │   ├── faster-whisper-worker.ts     # Configurable Python subprocess bridge
│   │   └── aligner.ts                   # Promoted & calibrated from spikes/speech/align.ts
│   ├── compiler/                        # Stage 2: Deterministic TimelineIRV1 compiler
│   │   ├── compile-timeline.ts          # Cumulative rounding, scene/audio interval mapping
│   │   └── validator.ts                 # Frame/sample cross-validation & structural invariants
│   ├── audio/                           # Stage 3: FFmpeg multi-track mixing & mastering
│   │   └── ffmpeg-mixer.ts              # 2-pass loudnorm, ducking, AAC-LC .m4a stem
│   ├── renderer/                        # Stage 3: Remotion 4.0.501 visual render & FFmpeg mux
│   │   ├── compositions/                # React 18.3.1 scenes, captions, transitions
│   │   ├── remotion-runner.ts           # Silent MP4 render (configurable resource profile)
│   │   └── muxer.ts                     # Hybrid Approach C CFR mux + faststart
│   ├── qc/                              # Stage 3: Post-render verification
│   │   └── verify-output.ts             # Frame count, duration, A/V sync, loudness & true-peak checks
│   └── cli/                             # Local CLI / job runner entrypoint
└── tests/                               # Unit & golden integration tests (`node --test` / `tsx`)
```

---

## 4. Production Data Contracts & Trust Boundary

> All interfaces below are **Stage 1.1 conceptual contracts** that will become Zod schemas in **Reel Engine Stage 1.2**. See [`decisions-and-open-questions.md`](./decisions-and-open-questions.md) (`OQ-01`) regarding `zod` major version resolution.

### 4.1 Approval & Handoff Trust Boundary

Because Creator OS (`creator-os.sqlite`) and Gagan Reel Engine (`reel-engine.sqlite`) are decoupled across a filesystem handoff (`ADR-001`), the engine must separate **presence of approval metadata** from **verified authenticity**:

1. **Metadata Is Not Proof:** Receiving `approvalRecordId`, `decision: "approved"`, and `materialFingerprint` inside JSON is merely declarative metadata and can be edited or spoofed on disk.
2. **Conceptual Approval-Attestation Contract (`approvalAttestation`):**
   - `approved_production` mode binds an `approvalAttestation` payload to the exact approved artifacts: `approvalRecordId`, `reviewCycleId`, `contentItemId`, `scriptVersionId`, `productionPlanId`, `materialFingerprint`, `snapshotHashes`, `issuer` (e.g., Creator OS instance/authority identifier), `issuedAt`, and optional `keyId`, `signatureAlgorithm` (e.g., `"hmac-sha256"` / `"ed25519"`), and `signature`.
   - When the engine imports a bundle, it tracks **two distinct trust outcomes**:
     - **Metadata completeness:** Are approval identifiers and hashes present and internally consistent with the manifest?
     - **Attestation verification status:** `"verified" | "unverified_unsigned" | "verification_failed" | "not_applicable_draft"`.
3. **Production Gate vs. `draft_preview`:**
   - During `Reel Engine Stage 1`–`3` local development and mock-bundle testing (before `Reel Engine Stage 4` / `Creator OS Stage 6` integration), local engines may accept explicit mock/unsigned bundles only under an explicit local-dev / `draft_preview` trust profile, recording `"unverified_unsigned"` in project and receipt metadata.
   - Before live `approved_production` handoff in **Reel Engine Stage 4** + **Creator OS Stage 6**, Creator OS and Reel Engine must establish a trustworthy signing/verification mechanism (symmetric HMAC secret or asymmetric Ed25519 keypair managed outside the handoff JSON). Cryptographic signing and verification are **not implemented in Stage 1.1**.
   - **`draft_preview` Isolation:** `draft_preview` remains an explicit mode (`runMode: "draft_preview" | "approved_production"`) preserved verbatim across `projects` / `handoff_imports`, `render_jobs`, `render_receipts`, and `qcReport` provenance so a draft preview can never masquerade as an approved production deliverable or bypass Creator OS Stage 5 review authority.

### 4.2 `CreatorHandoffV1` (External Boundary Contract: Creator OS -> Reel Engine)

Verified Creator OS Stage 5 gap (`review-repo.ts` & `004_stage4_creative_briefs.sql`): Stage 5's `PublishingPackage` (`1.1.0`) intentionally omits asset `relativePath`/`fileSizeBytes` (`collectSanitizedAssets`) and strips segment `narrationDialogue`/`productionNotes`/`assets[]` (`buildReviewedContextSnapshot`). Consequently, `Creator OS Stage 6` must export a dedicated `CreatorHandoffV1` bundle rather than reusing `PublishingPackage`.

```typescript
export interface ApprovalAttestationV1 {
  attestationVersion: "approval-attestation.v1";
  issuer: string;                        // e.g. "gagan-creator-os:<instanceId>"
  issuedAt: string;                      // ISO-8601 UTC
  approvalRecordId: string;
  reviewCycleId: string;
  decision: "approved";
  approvedAt: string;
  boundRefs: {
    contentItemId: string;
    scriptVersionId: string;
    productionPlanId: string;
    materialFingerprint: string;
    snapshotHashes: Record<string, string>;
  };
  keyId?: string;
  signatureAlgorithm?: "hmac-sha256" | "ed25519";
  signature?: string;                    // Present when signing mechanism is configured (Reel Engine Stage 4 / Creator OS Stage 6)
}

export interface CreatorHandoffV1 {
  contractVersion: "creator-handoff.v1";
  handoffId: string;
  exportedAt: string;                    // ISO-8601 UTC (excluded from deterministic IR hash)
  sourceSystem: {
    app: "gagan-creator-os";
    appVersion: string;
    schemaVersion: string;               // e.g. "creator-os-stage6-exporter.1.0"
  };

  approvalGate: {
    mode: "approved_production" | "draft_preview";
    approvalRecordId: string | null;
    reviewCycleId: string | null;
    decision: "approved" | "changes_requested" | "pending" | null;
    approvedAt: string | null;
    materialFingerprint: string | null;
    snapshotHashes: Record<string, string> | null;
    attestation: ApprovalAttestationV1 | null;
  };

  contentItem: {
    id: string;
    title: string;
    topic: string;
    pillarCategory: string | null;
    contentFormat: string;
    targetPlatforms: Array<"Instagram" | "Facebook" | "YouTube" | "X">;
    language: "en" | "hi" | "hinglish";
    targetDurationSec: number | null;
    workflowMode: string | null;
  };

  creativeIntent: {
    briefId: string | null;
    creativeDirectionNotes: string | null;
    styleProfile: {
      id: string;
      name: string;
      profileKind: "creator_inspired" | "user_original";
      visualLanguage: Record<string, unknown>;
      editingCharacteristics: Record<string, unknown>;
      captionStyle: string | null;
      onScreenTextPreferences: string | null;
      musicSoundPreferences: string | null;
      overrides: Record<string, unknown> | null;
    } | null;
    formatTemplate: {
      id: string;
      name: string;
      structureHint: string | null;
      overrides: Record<string, unknown> | null;
    } | null;
  };

  script: {
    draftId: string;
    versionId: string;
    versionNumber: number;
    selectedHook: string | null;
    selectedEnding: string | null;
    ctaText: string | null;
    estimatedDurationSec: number | null;
    tone: string | null;
    fullScriptText: string;
    sections: Array<{
      id: string;
      sectionOrder: number;
      sectionKey: string;
      sectionType: string;
      heading: string | null;
      contentText: string;
      visualCue: string | null;
      durationEstimateSec: number | null;
    }>;
  };

  productionPlan: {
    id: string;
    versionNumber: number;
    title: string;
    linkedScriptVersionId: string;
    segments: Array<{
      id: string;
      segmentOrder: number;
      title: string;
      segmentMode:
        | "talking_head"
        | "voice_over"
        | "existing_footage"
        | "screen_recording"
        | "ui_demo"
        | "product_demo"
        | "b_roll"
        | "text_card"
        | "image_screenshot"
        | "carousel_slide"
        | "custom";
      purpose: string | null;
      durationEstimateSec: number | null;
      scriptSectionKey: string | null;
      narrationDialogue: string | null;
      visualDirection: string | null;
      onScreenText: string | null;
      productionNotes: string | null;
      assetLinks: Array<{
        assetId: string;
        roleKind: "required_asset" | "reference" | "brand_visual";
      }>;
    }>;
  };

  narrationInput: {
    sourceMode: "supplied_audio" | "external_timing" | "tts_pending";
    audioAssetId: string | null;
    externalTimingAssetId: string | null;
    speakerType: "human" | "authorized_clone" | "ai_tts" | "none";
    declaredLanguage: "en" | "hi" | "hinglish";
  };

  audioPreferences: {
    bgmAssetId: string | null;
    sfxAssets: Array<{ assetId: string; triggerSegmentId: string | null; hint: string | null }>;
    captionsEnabled: boolean;
  };

  assets: Array<{
    assetId: string;
    title: string;
    assetKind: string;
    storageKind: "local_file" | "external_url" | "inline_text";
    renderEligibility: "renderable" | "editorial_reference_only";
    bundleRelativePath: string | null;   // Required for renderable assets bundled on disk
    originalFilename: string | null;
    mimeType: string | null;
    fileSizeBytes: number | null;
    sha256: string | null;               // Required for bundleRelativePath files
    externalUrl: string | null;          // Allowed only for editorial_reference_only unless materialized locally
    inlineText: string | null;
  }>;

  requestedOutput: {
    productionProfileId: string;
    stylePackIdOverride?: string;
  };
}
```

### 4.3 `EngineProjectSpecV1` (Normalized Internal Authoring Contract)

Decouples Reel Engine compilation from Creator OS schemas so both `CreatorHandoffV1` bundles and standalone local fixtures/CLI inputs compile cleanly through one path.

```typescript
export interface EngineProjectSpecV1 {
  schemaVersion: "engine-project-spec.v1";
  projectId: string;
  runMode: "approved_production" | "draft_preview";
  origin: {
    kind: "creator_os_handoff" | "standalone_spec";
    handoffId?: string;
    contentItemId?: string;
    scriptVersionId?: string;
    productionPlanId?: string;
    approvalRecordId?: string | null;
    approvalMaterialFingerprint?: string | null;
    attestationStatus:
      | "verified"
      | "unverified_unsigned"
      | "verification_failed"
      | "not_applicable_draft"
      | "standalone_local";
  };

  output: {
    productionProfileId: string;
    stylePackId: string;
    language: "en" | "hi" | "hinglish";
  };

  resolvedAssets: Record<string, {
    engineAssetId: string;
    sha256: string;
    kind: "audio" | "video" | "image" | "subtitle" | "timing_json" | "document";
    mimeType: string;
    durationMs?: number;
    width?: number;
    height?: number;
    sampleRateHz?: number;
    channels?: number;
  }>;

  narration: {
    mode: "audio_with_asr" | "audio_with_external_timing" | "no_narration";
    audioAssetId: string | null;
    externalTimingAssetId: string | null;
    trimStartMs: number;
    trimEndMs: number | null;
    scriptSections: Array<{
      sectionKey: string;
      sectionType: string;
      text: string;
    }>;
  };

  segments: Array<{
    segmentId: string;
    order: number;
    mode: CreatorHandoffV1["productionPlan"]["segments"][number]["segmentMode"];
    scriptSectionKey: string | null;
    narrationText: string | null;
    visualDirection: string | null;
    onScreenText: string | null;
    estimatedDurationMs: number | null;
    assetRefs: Array<{ engineAssetId: string; role: string }>;
  }>;

  sceneDirectives: Array<{
    directiveId: string;
    sourceSegmentIds: string[];          // Supports 1:1, 1:N, and N:1 mappings
    sceneType: string;                   // Registered SceneRegistry ID
    timingAnchor:
      | { kind: "phrase_range"; startSectionKey: string; endSectionKey?: string }
      | { kind: "explicit_ms"; durationMs: number }
      | { kind: "fill_remaining" };
    transitionAfter: {
      type: "cut" | "fade" | "slide";
      durationMs: number;
    } | null;
    props: Record<string, unknown>;
  }>;

  audioMix: {
    bgm: {
      engineAssetId: string;
      gainDb: number;
      fadeInMs: number;
      fadeOutMs: number;
      ducking: { enabled: boolean; duckGainDb: number; thresholdDb: number; attackMs: number; releaseMs: number };
    } | null;
    sfx: Array<{
      id: string;
      engineAssetId: string;
      anchor:
        | { kind: "scene_start"; directiveId: string; offsetMs: number }
        | { kind: "word_match"; phrase: string; offsetMs: number }
        | { kind: "absolute_ms"; timelineMs: number };
      gainDb: number;
    }>;
  };

  captions: {
    enabled: boolean;
    mode: "word_highlight" | "phrase_block" | "off";
    maxWordsPerLine: number;
    maxLinesPerCue: number;
  };
}
```

### 4.4 `TimelineIRV1` (Deterministic Compiled Intermediate Representation)

Promotes Stage 0.6's verified `TimelineIRV1Spike` (`spikes/timeline/types.ts`). Visual boundaries use authoritative integer frames over `RationalFrameRate`; audio clip boundaries use authoritative integer `48 kHz` samples; encoder-specific AAC priming/padding is excluded from `TimelineIRV1`.

```typescript
export interface RationalFrameRate {
  numerator: number;                     // e.g. 30, 24, 60, 30000
  denominator: number;                   // e.g. 1, 1001
}

export interface TimelineIRV1 {
  irVersion: "timeline-ir.v1";
  compilerVersion: string;

  determinism: {
    inputContentHash: string;            // SHA-256 of canonical EngineProjectSpecV1 + speech alignment + asset hashes
    irHash: string;                      // SHA-256 of canonical TimelineIRV1 with irHash set to ""
    roundingPolicy: "cumulative_boundary";
    transitionOverlapPolicy: "non_overlapping_cuts" | "overlap_subtracted";
  };

  video: {
    width: number;                       // e.g. 1080
    height: number;                      // e.g. 1920
    fps: RationalFrameRate;
    totalFrames: number;                 // Authoritative visual duration in frames
    expectedDurationRational: {          // Exact rational duration: totalFrames * fps.denominator / fps.numerator seconds
      numerator: number;
      denominator: number;
    };
    stylePackId: string;
    backgroundColor: string;
  };

  audio: {
    sampleRateHz: 48000;
    channels: 2;
    totalSamples: number;                // Authoritative audio duration in 48 kHz samples derived from video rational duration
    targetIntegratedLufs: number;        // Provisional profile target (e.g. -14.0)
    targetTruePeakDbtp: number;          // Provisional profile ceiling (e.g. -1.5)
  };

  scenes: Array<{
    sceneId: string;
    sceneType: string;
    sourceSegmentIds: string[];
    startFrame: number;                  // Authoritative visual start (inclusive)
    endFrame: number;                    // Authoritative visual end (exclusive): [startFrame, endFrame)
    durationFrames: number;              // endFrame - startFrame
    props: Record<string, unknown>;
    transitionIn: { type: "cut" | "fade" | "slide"; durationFrames: number } | null;
    transitionOut: { type: "cut" | "fade" | "slide"; durationFrames: number } | null;
  }>;

  captions: Array<{
    cueId: string;
    sceneId: string | null;
    text: string;
    startFrame: number;                  // Visual frame span [startFrame, endFrame)
    endFrame: number;
    words: Array<{
      wordIndex: number;
      text: string;
      normalized: string;
      startFrame: number;                // Quantized visual highlight frame [startFrame, endFrame)
      endFrame: number;
      confidence: number;
      source: "aligned" | "interpolated" | "external";
    }>;
  }>;

  audioClips: Array<{
    clipId: string;
    track: "narration" | "bgm" | "sfx" | "original_video";
    engineAssetId: string;
    assetSha256: string;
    timelineStartSample: number;         // Authoritative 48 kHz sample position (inclusive)
    timelineEndSample: number;           // Authoritative 48 kHz sample position (exclusive)
    sourceTrimStartSample: number;
    sourceTrimEndSample: number;
    anchorFrame: number;                 // Frame anchor validated against timelineStartSample via rational conversion
    gainDb: number;
    fadeInSamples: number;
    fadeOutSamples: number;
    duckingTarget?: {
      sidechainTrack: "narration";
      duckGainDb: number;
      thresholdDb: number;
      attackMs: number;
      releaseMs: number;
    };
    provenanceSegmentIds: string[];
  }>;

  provenance: {
    projectId: string;
    runMode: "approved_production" | "draft_preview";
    contentItemId: string | null;
    scriptVersionId: string | null;
    productionPlanId: string | null;
    segmentToSceneMap: Record<string, string[]>;
    sceneToSegmentMap: Record<string, string[]>;
  };

  diagnostics: Array<{
    severity: "warning";                 // Hard errors fail compilation and emit no IR
    code: string;
    message: string;
    subjectId?: string;
  }>;
}
```

### 4.5 `RenderJobRecord`, `RenderReceiptV1` & `QcReport`

```typescript
export type RenderJobStatus =
  | "queued"
  | "ingesting_assets"
  | "aligning_speech"
  | "compiling_timeline"
  | "mixing_audio"
  | "rendering_video"
  | "muxing_av"
  | "verifying_qc"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface RenderJobRecord {
  jobId: string;
  projectId: string;
  timelineId: string;
  irHash: string;
  runMode: "approved_production" | "draft_preview";
  status: RenderJobStatus;
  attemptNumber: number;
  workerRunId: string | null;            // Unique execution lease ID (guards against PID reuse)
  workerPid: number | null;
  leaseHeartbeatAt: string | null;
  currentStep: string | null;
  progressPct: number;
  cancelRequested: boolean;
  outputDir: string;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RenderReceiptV1 {
  receiptVersion: "render-receipt.v1";
  jobId: string;
  projectId: string;
  runMode: "approved_production" | "draft_preview";
  creatorOsOrigin: {
    handoffId: string | null;
    contentItemId: string | null;
    approvalRecordId: string | null;
    materialFingerprint: string | null;
    attestationStatus: EngineProjectSpecV1["origin"]["attestationStatus"];
  };
  determinism: {
    inputContentHash: string;
    irHash: string;
    outputVideoSha256: string;
    outputAudioStemSha256: string | null;
  };
  environment: {
    nodeVersion: string;
    remotionVersion: "4.0.501";
    ffmpegVersion: string;
    chromiumVersion: string | null;
    speechBackend: string | null;        // Configured provider/model used for run, or "external"
    videoEncoder: "libx264";
    audioEncoder: "aac";
    actualAudioInitialPaddingSamples: number | null; // Probed from muxed output, not forced in TimelineIR
  };
  artifacts: {
    finalMp4Path: string;
    silentVideoPath: string | null;
    mixedAudioPath: string | null;
    timelineIrPath: string;
    captionsSrtPath: string | null;
  };
  metrics: {
    totalFrames: number;
    expectedDurationMs: number;
    fileSizeBytes: number;
    stageTimingsMs: Record<string, number>;
  };
  qcReport: {
    passed: boolean;
    videoStream: { codec: string; width: number; height: number; avgFps: string; actualFrameCount: number; actualDurationMs: number };
    audioStream: { codec: string; sampleRateHz: number; channels: number; initialPadding: number; actualDurationMs: number; integratedLufs: number; truePeakDbtp: number };
    durationDeltaMs: number;             // Difference between probed video/audio/container duration and expectedDurationMs
    avSyncOffsetMs: number | null;       // Measured A/V sync offset (distinct from durationDeltaMs) when sync probe applies
    checks: Array<{
      checkType: "frame_count" | "output_duration" | "av_sync_offset" | "integrated_loudness" | "true_peak" | "stream_format";
      passed: boolean;
      severity: "error" | "warning";
      expected: string;
      actual: string;
    }>;
  };
  completedAt: string;
}
```

---

## 5. Production Profiles, Scene Registry, StylePacks & Resource Policy

1. **Production Profiles (`ProductionProfile`)**: Immutable named presets specifying geometry, rational FPS, codec targets, and provisional loudness targets:
   - Initial baseline profile: `reel-vertical-1080x1920-30fps` (`1080x1920`, `{ numerator: 30, denominator: 1 }`, H.264 `yuv420p`, AAC-LC `48 kHz` stereo, `-movflags +faststart`).
   - Loudness (`-14.0 LUFS`) and true-peak (`-1.5 dBTP` target / `-1.0 dBTP` ceiling) values are **provisional Stage 1–3 targets** subject to final QC verification tuning in **Reel Engine Stage 3**.
2. **Resource & Speech Configurability**:
   - **Speech backend (`Reel Engine Stage 2`):** Stage 0.4 measured `faster-whisper` (`small`, `int8`, Python 3.12) on the English fixture (`en-whatsapp-agent`: `705.96 MB` peak RSS, `0.4118` RTF, `89/116` exact words, `0.812` mean conf). This makes `faster-whisper small/int8` the **initial candidate**, not a universally proven optimal model across all languages or hardware. Speech configuration must preserve selectable model sizes/backends, fallback capability, and external SRT/VTT/JSON timing bypass. Hindi/Hinglish alignment reliability is explicitly unverified until real recordings and calibration run in `Reel Engine Stage 2`.
   - **Host concurrency policy:** Sequential heavy execution (speech subprocess exits completely before Chromium renders) and `maxConcurrentRenders = 1` are the **initial resource profile** for the current `15.41 GB` RAM host (`4.68 GB` free observed at baseline), not a permanent architectural limit. Profiles must remain configurable for higher-RAM workstations.
3. **Scene Registry (`SceneDefinition`)**: Maps Creator OS's 11 `segmentMode` values to typed Remotion visual components with Zod `propsSchema` validation before rendering.
4. **StylePacks (`StylePack`)**: Deterministic token sets (`@fontsource/plus-jakarta-sans` etc., palette, safe zones, caption geometry) mapped from an allowlisted subset of Creator OS `StyleProfile` attributes.

---

## 6. Asset Registry, Offline-Deterministic Policy & Storage Layout

1. **Offline-Deterministic Asset Policy**:
   - Renderable media (`audio`, `video`, `image`, timing files) must exist locally and pass SHA-256 verification before `approved_production` execution.
   - `external_url` assets are permitted only as **non-rendered editorial reference metadata** (`renderEligibility: "editorial_reference_only"`). Any remote media required for visual or audio rendering must be materialized locally and hashed before engine ingest.
   - Local fixtures (`fixtures/`) and mock `CreatorHandoffV1` bundles remain the valid test input source during **Reel Engine Stage 1–3** development prior to `Reel Engine Stage 4` (`Creator OS Stage 6`) integration.
2. **Engine Managed Storage Layout**:

```text
<ENGINE_DATA_DIR>/
├── db/
│   └── reel-engine.sqlite               # Engine SQLite DB (WAL mode)
├── assets/
│   ├── blobs/                           # Content-addressed immutable store
│   │   └── <sha256[0..1]>/<sha256>      # Deduplicated local source files
│   └── probes/                          # Cached FFprobe JSON outputs keyed by sha256
├── projects/
│   └── <projectId>/
│       ├── handoff/                     # Imported CreatorHandoffV1 manifest (if applicable)
│       ├── speech/                      # Word/phrase alignment JSON + temp 16 kHz mono WAV
│       └── timelines/                   # Compiled TimelineIRV1 JSON snapshots
└── jobs/
    └── <jobId>/
        ├── audio-master.m4a             # Stage 3 Step A output
        ├── video-silent.mp4             # Stage 3 Step B output
        ├── final-reel.mp4               # Stage 3 Step C output
        ├── captions.srt                 # Optional exported captions
        └── render-receipt.json          # Stage 3 Step D receipt + QC report
```

---

## 7. Engine SQLite Persistence Model (Architectural Outline)

Implemented with Node 24 built-in `node:sqlite` (`DatabaseSync`), strictly isolated from Creator OS.

> [!NOTE]
> **Architectural Outline Notice:** The ERD below defines the conceptual entities and boundaries for Stage 1.1. **Before Reel Engine Stage 1.3 implementation begins**, an implementation-ready SQL schema design must specify all columns, SQLite storage types, primary/foreign keys, `NOT NULL` constraints, unique constraints and secondary indexes, `ON DELETE` cascading/restriction rules, immutable-vs-mutable record semantics, and exact cross-table integrity invariants.

```mermaid
erDiagram
    projects ||--o{ handoff_imports : "originates from"
    projects ||--o{ spec_snapshots : "versions"
    projects ||--o{ project_assets : "binds"
    assets ||--o{ project_assets : "referenced by"
    assets ||--o{ speech_alignments : "transcribes"
    spec_snapshots ||--o{ timelines : "compiles into"
    timelines ||--o{ render_jobs : "executed by"
    render_jobs ||--o{ job_events : "logs"
    render_jobs ||--o| render_receipts : "produces"
    render_receipts ||--o{ qc_checks : "contains"

    projects {
        text id PK
        text title
        text origin_kind
        text run_mode
        text creator_content_item_id
        text status
        text active_spec_id
        text created_at
        text updated_at
    }
    handoff_imports {
        text id PK
        text project_id FK
        text handoff_id UNIQUE
        text approval_record_id
        text material_fingerprint
        text attestation_status
        text manifest_sha256
        text manifest_json
        text imported_at
    }
    assets {
        text id PK
        text sha256 UNIQUE
        text media_kind
        text mime_type
        integer byte_size
        text storage_relpath
        integer duration_ms
        integer width
        integer height
        integer sample_rate_hz
        integer channels
        text ffprobe_json
        text created_at
    }
    spec_snapshots {
        text id PK
        text project_id FK
        integer version_number
        text spec_sha256
        text spec_json
        text created_at
    }
    speech_alignments {
        text id PK
        text audio_asset_id FK
        text script_hash
        text provider_kind
        text language
        text alignment_json
        integer word_count
        real mean_confidence
        text created_at
    }
    timelines {
        text id PK
        text project_id FK
        text spec_snapshot_id FK
        text speech_alignment_id FK
        text input_content_hash
        text ir_hash
        integer total_frames
        integer fps_num
        integer fps_den
        text ir_json
        text created_at
    }
    render_jobs {
        text id PK
        text project_id FK
        text timeline_id FK
        text ir_hash
        text run_mode
        text status
        integer attempt_number
        text worker_run_id
        integer worker_pid
        text lease_heartbeat_at
        text current_step
        integer progress_pct
        integer cancel_requested
        text error_code
        text error_message
        text created_at
        text started_at
        text finished_at
    }
    job_events {
        text id PK
        text job_id FK
        text event_type
        text step_name
        text payload_json
        text created_at
    }
    render_receipts {
        text id PK
        text job_id FK UNIQUE
        text output_video_sha256
        text receipt_json
        integer qc_passed
        text created_at
    }
    qc_checks {
        text id PK
        text receipt_id FK
        text check_type
        integer passed
        text severity
        text expected_value
        text actual_value
    }
```

- **Startup Pragmas:** `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`
- **Immutability Principle (for Stage 1.3 schema specification):** `handoff_imports`, `spec_snapshots`, `assets` content blobs, `timelines`, `job_events`, `render_receipts`, and `qc_checks` are append-only/immutable records; `projects` and `render_jobs` track mutable lifecycle cursors (`status`, `active_spec_id`, `worker_run_id`, `lease_heartbeat_at`).

---

## 8. Timeline & Timebase Invariants

Grounded in Reel Engine Stage 0.5 (`spikes/audio/clock.ts`) and Stage 0.6 (`spikes/timeline/rational-clock.ts`), precise implementation and unit tests will be completed in **Reel Engine Stage 2** (Timeline Compiler):

1. **Distinct Authoritative Clocks:**
   - **Visual clock (authoritative for scenes & captions):** Integer frames using half-open intervals `[startFrame, endFrame)` (`startFrame >= 0`, `endFrame > startFrame`) over an exact `RationalFrameRate` (`numerator / denominator`, e.g., `30/1`, `24/1`, `60/1`, `30000/1001`). Adjacent cut scenes satisfy `scene[i].endFrame === scene[i+1].startFrame`.
   - **Audio clock (authoritative for audio clips & fades):** Integer samples at `48,000 Hz` (`[timelineStartSample, timelineEndSample)` and `[sourceTrimStartSample, sourceTrimEndSample)`).
   - **Explicit Separation:** `scenes[]`, `audioClips[]`, and `provenance` (`segmentToSceneMap`, `sceneToSegmentMap`) remain structurally distinct in `TimelineIRV1`.
2. **Selected Production Rounding Policy (`cumulative_boundary`):**
   - `cumulative_boundary` is selected as the production rounding policy so multi-scene sequential rounding tracks exact cumulative time rather than accumulating per-scene rounding drift (as observed at `24 FPS` in Stage 0.6: `445` per-scene frames vs `444` cumulative frames).
   - Every frame <-> sample and millisecond <-> frame/sample conversion must use **deterministic rational or exact integer arithmetic** (scaled integers / BigInt where needed for large durations), avoiding repeated floating-point rounding across chained steps.
3. **Cross-Clock Consistency Validation:**
   - Whenever an audio clip carries both its authoritative `48 kHz` sample positions and a visual `anchorFrame`, the compiler validates their agreement within the declared `RationalFrameRate` and `cumulative_boundary` conversion tolerance (max quantization error `<= 0.5` frame equivalent) and rejects contradictory placements.
4. **Independence from AAC Encoder Padding:**
   - `TimelineIRV1` defines only the ideal logical video and `48 kHz` audio timeline. It does **not** hardcode `expectedEncoderPaddingSamples` or any encoder-specific priming delay; encoder padding is strictly a renderer/muxer detail verified at runtime in `RenderReceiptV1` and QC.

---

## 9. Job Lifecycle, Ownership & Recovery Requirements

### 9.1 Explicit State Machine & Transitions

- **Active pipeline order:** `queued` -> `ingesting_assets` -> `aligning_speech` -> `compiling_timeline` -> `mixing_audio` -> `rendering_video` -> `muxing_av` -> `verifying_qc` -> `succeeded`.
- **Allowed Transitions:**
  - Any state `queued`..`verifying_qc` -> `failed` (unhandled/step validation or runtime error).
  - `queued` -> `cancelled` (immediate transition if cancelled before start).
  - Active states (`ingesting_assets`..`verifying_qc`) -> `cancelled` (when `cancel_requested = 1` is observed at step boundary or child-process termination completes cleanly).
- **Terminal States:** `succeeded`, `failed`, `cancelled` are immutable terminal states for that `render_jobs` row.
- **Retryability:** Failed or cancelled jobs are **never mutated back into `queued`**; retries create a new `render_jobs` record (incrementing `attempt_number` for the same `timeline_id`/`ir_hash`), preserving complete audit history in `job_events`.

### 9.2 Worker Ownership, Interrupted Jobs & Artifact Reuse

- **Stale Worker & PID Reuse Protection:** A `render_jobs` row claims execution via a unique **`worker_run_id`** (UUID/nonce per worker boot) alongside `worker_pid` and periodic `lease_heartbeat_at` updates. Startup recovery checks **both** whether the recorded `worker_run_id`/lease is stale (expired heartbeat or different `worker_run_id`) **and** OS PID liveness, preventing OS PID reuse after a crash or reboot from falsely looking like an active owner.
- **Interrupted-Job Recovery:** Stale mid-flight jobs (`ingesting_assets`..`verifying_qc`) transition atomically on recovery to `failed` with `ERR_PROCESS_INTERRUPTED` and record a recovery event in `job_events`.
- **Safe Artifact Reuse:** A retry attempt may reuse cached intermediate artifacts (e.g., `audio-master.m4a`, `video-silent.mp4`) **only** when the stored `irHash` matches, expected output file hashes/manifests exist, and FFprobe stream validation passes. Missing or corrupt intermediates trigger clean regeneration.

---

## 10. Error Taxonomy & Post-Render QC Gates

Structured engine errors emit `{ code, category, stage, retryable, message, remediation, details }`:

| Validation Gate | Execution Stage | Hard Failures (Block Execution) | Warnings (Diagnostics / Proceed) |
| :--- | :--- | :--- | :--- |
| **Gate 1: Handoff & Trust** | `Reel Engine Stage 1.5` / `Stage 4` | `ERR_SCHEMA_INVALID`, `ERR_UNSUPPORTED_CONTRACT_VERSION`, `ERR_APPROVAL_MISSING_OR_STALE`, `ERR_APPROVAL_ATTESTATION_FAILED`, `ERR_UNMATERIALIZED_RENDER_URL` | Unsigned attestation allowed only in explicit local-dev/`draft_preview` profile |
| **Gate 2: Asset Integrity** | `Reel Engine Stage 1.4` | `ERR_ASSET_MISSING`, `ERR_ASSET_SHA256_MISMATCH`, `ERR_MEDIA_CORRUPT_FFPROBE`, `ERR_UNSUPPORTED_MEDIA_CODEC` | Non-`48 kHz` audio source (resampled cleanly in `mixing_audio`) |
| **Gate 3: Speech & Alignment** | `Reel Engine Stage 2` | `ERR_SPEECH_WORKER_FAILED`, `ERR_EXTERNAL_TIMING_PARSE_FAILED`, `ERR_EMPTY_NARRATION_FOR_REQUIRED_MODE` | Low mean alignment confidence, elevated interpolated-word ratio |
| **Gate 4: Timeline Invariants** | `Reel Engine Stage 2` | `ERR_UNKNOWN_SCENE_TYPE`, `ERR_INVALID_SCENE_PROPS`, `ERR_FRAME_GAP_OR_OVERLAP`, `ERR_CLOCK_CONVERSION_MISMATCH`, `ERR_AUDIO_TRIM_EXCEEDS_SOURCE` | Scene shorter than spoken phrase above tolerance, missing optional SFX trigger |
| **Gate 5: Post-Render QC** | `Reel Engine Stage 3` | Distinct QC checks failing hard thresholds (below) | Provisional warning bands |

### Post-Render QC Measurements (Distinct Validation Axes)

In **Reel Engine Stage 3**, post-render QC measures five distinct properties on the final muxed `.mp4` rather than conflating container duration with true A/V sync:

1. **Exact Frame-Count Validation:** `actualVideoFrameCount === ir.video.totalFrames`.
2. **Expected Output Duration Validation:** Container, video stream, and audio stream durations compared against `expectedDurationMs` (`ir.video.expectedDurationRational`).
3. **A/V Synchronization Offset Validation (`avSyncOffsetMs`):** Measured timing offset between audio events/transients and corresponding visual frame transitions (distinct from `durationDeltaMs`!).
4. **Integrated Loudness Validation (`integratedLufs`):** Measured post-mux via FFmpeg `ebur128` against provisional target `-14.0 LUFS`.
5. **True-Peak Validation (`truePeakDbtp`):** Measured post-mux via FFmpeg `ebur128` against provisional ceiling (`<= -1.0 dBTP` warn / `> -0.5 dBTP` fail).

*(Note: Loudness and true-peak thresholds remain provisional targets for Reel Engine Stage 3 implementation, grounded in Stage 0.5's observation that direct 2-pass AAC `.m4a` achieved `-14.0 LUFS` / `-1.9 dBTP` while WAV->AAC 192k overshot `-1.2 dBTP` to `-0.5 dBTP`.)*

---

## 11. Hybrid Audio/Video & Reproducibility Model

1. **Empirical Basis (Reel Engine Stage 0.5 Tested Configuration):**
   - In the tested Stage 0.5 setup, Remotion-only audio (`Approach A`) produced a `+41 ms` (`+1.23 frames`) delay with `initialPadding: 0` and `-19.7 LUFS`, whereas Hybrid Approach C (Remotion silent visuals + FFmpeg 2-pass `loudnorm` audio + FFmpeg `-fps_mode cfr -movflags +faststart` mux) produced `-2 to -3 ms` (`-0.06f` to `-0.09f`) offset with `initialPadding: 1024`, `-14.0 LUFS`, and `-1.9 dBTP`.
   - These `1024`-sample `initialPadding` and offset measurements characterize that tested configuration and FFmpeg/AAC setup; encoder priming behavior is **observed and recorded in `RenderReceiptV1`** and validated by QC, not assumed universal in `TimelineIRV1`.
2. **Identity & Determinism:**
   - Canonical JSON serialization (`canonical-json.ts`: sorted keys, deterministic arrays, no timestamps/UUIDs inside hashed payload) yields bit-identical `inputContentHash` and `irHash`.
   - Output `.mp4` byte hashes (`outputVideoSha256`) are recorded for artifact integrity in `RenderReceiptV1`, while cross-run equivalence rests on `irHash` + post-render QC invariants.

---

## 12. Versioning & Compatibility Policy

1. Discriminated literal version markers (`"creator-handoff.v1"`, `"approval-attestation.v1"`, `"engine-project-spec.v1"`, `"timeline-ir.v1"`, `"render-receipt.v1"`).
2. Additive optional fields stay backward-compatible within `.v1`; breaking semantic changes (e.g., clock rounding or field removal) require a `.v2` contract and explicit migration/adapter code.
3. Creator OS remains decoupled behind `CreatorHandoffV1`; internal Creator OS migrations (`001`–`010+`) never break the engine directly.

---

## 13. Agreed Reel Engine Implementation Roadmap

This sequence aligns strictly with the agreed **Reel Engine roadmap** (`Stage 0`–`Stage 6`) without modifying Creator OS's independent roadmap:

| Reel Engine Stage | Scope & Deliverables | Key Dependencies | Target Verification |
| :--- | :--- | :--- | :--- |
| **Reel Engine Stage 0** *(Completed)* | Feasibility experiments (`spikes/ffmpeg`, `remotion`, `speech`, `audio`, `timeline`) & environment baseline (`docs/stage-0/*`). | Host baseline | Stage 0 spike scripts & unit tests |
| **Reel Engine Stage 1** *(1.1 Design Complete; 1.2–1.5 Next)* | **1.2:** Resolve `zod` version (`OQ-01`), build `contracts/*` + pure `core/*`. **1.3:** Complete SQLite schema specification -> `node:sqlite` migrations & DAL. **1.4:** Local asset ingestion (`assets/blobs/`, SHA-256, FFprobe). **1.5:** Standalone `EngineProjectSpecV1` loader, `draft_preview`/local handoff parser & registry schemas. | Stage 1.1 sign-off | Contract, DB transaction, SHA-256/FFprobe, and fixture spec tests |
| **Reel Engine Stage 2** | **Speech, Styles & Timeline Compiler:** Configurable speech providers (external timing bypass + Whisper worker), Hindi/Hinglish recordings & DP aligner calibration (`OQ-06`), `StylePack` resolution, and deterministic `TimelineIRV1` compiler (`cumulative_boundary` integer/rational math + tests). | Reel Engine Stage 1 | Alignment calibration tests & deterministic `TimelineIRV1` golden suite |
| **Reel Engine Stage 3** | **Scenes, Rendering & QC:** Remotion `4.0.501` scene catalog, FFmpeg 2-pass audio mixing, Hybrid Approach C muxer, job runner recovery/leases, and 5-axis post-render QC verifier (`frame_count`, `output_duration`, `av_sync_offset`, `integrated_loudness`, `true_peak`). | Reel Engine Stage 2 | End-to-end local fixture vertical infographic render passing QC |
| **Reel Engine Stage 4** | **Creator OS Integration:** Bridge between **Creator OS Stage 6** exporter and Reel Engine (`CreatorHandoffV1` bundle import, cryptographic `approvalAttestation` verification, `RenderReceiptV1` inbox return). | Reel Engine Stage 3 & Creator OS Stage 6 | Live handoff round-trip from approved Creator OS content item to rendered reel |
| **Reel Engine Stage 5** | **Expanded Production Capabilities:** Additional visual/audio modes, profiles (`OQ-05` fractional FPS / alternate aspect ratios), and configurable multi-worker host profiles. | Reel Engine Stage 4 | Multi-format production suite |
| **Reel Engine Stage 6** | **Visual Editor:** Interactive timeline/scene/caption inspection and editing interface built on top of `EngineProjectSpecV1` and `TimelineIRV1`. | Reel Engine Stage 5 | Editor-to-`TimelineIRV1` preview & export parity |
