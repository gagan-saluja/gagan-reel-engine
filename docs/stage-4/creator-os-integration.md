# Gagan Reel Engine — Stage 4: Creator OS Integration Architecture & Operations Guide

## 1. Boundaries & State Ownership

Gagan Creator OS (`gagan-creator-os`) and Gagan Reel Engine (`gagan-reel-engine`) remain separate repositories with separate SQLite databases (`creator-os.sqlite` vs `reel-engine.sqlite`), separate build toolchains, and zero cross-repository code imports.

- **Creator OS owns:** discovery ideas, sources, claims, creative briefs, script drafts/versions, production plans/segments, review cycles, checklist sign-offs, human approval records (`approval_records`), and the Creator OS integration link table (`engine_handoffs`).
- **Reel Engine owns:** handoff import validation (`handoff_imports`), cryptographic attestation verification, `EngineProjectSpecV1` normalization, content-addressed asset ingestion (`assets`, `project_assets`), speech alignment (`speech_alignments`), compiled `TimelineIRV1` (`timelines`), render jobs & worker leases (`render_jobs`), Remotion + FFmpeg rendering, independent QC (`qc_checks`), and render receipts (`render_receipts`).
- **Offline / Standalone Resilience:** Creator OS operates normally with zero Reel Engine runtime present. When `REEL_ENGINE_DIR` / `REEL_ENGINE_CLI_ENTRY` is unconfigured or unavailable, Creator OS still exports immutable handoff bundles into `HANDOFF_DIR/outbox/` and ingests results written to `HANDOFF_DIR/inbox/`.
- **Legacy Reference Boundary:** The legacy `ai-reel-engine` repository remains strictly untouched and unintegrated.

---

## 2. Filesystem & Local CLI Transport

All data exchange crosses the boundary via atomic versioned JSON bundles under `HANDOFF_DIR` (default `./data/handoff`):

```text
<HANDOFF_DIR>/
├── outbox/
│   └── <handoffId>/
│       ├── handoff.manifest.json        # CreatorHandoffV1 JSON
│       └── assets/
│           └── <assetId>_<filename>     # Copied local media with SHA-256
└── inbox/
    └── <handoffId>.result.json          # ReelEngineResultV1 JSON (atomic .tmp -> rename)
```

Optional local invocation uses Creator OS's `LocalReelEngineCliAdapter` spawning Reel Engine's CLI:

`src/cli/reel-engine-cli.ts` (`import`, `render`, `status`, `cancel`, `recover`).

---

## 3. Compatibility Assessment & Schema Resolutions

1. **Contract Alignment:** Creator OS Stage 0 draft placeholders (`0.1.0-draft`) were superseded by `creator-handoff.v1` (`CreatorHandoffV1`) for outbound bundles and `reel-engine-result.v1` (`ReelEngineResultV1`) for inbound results.
2. **Audio Uploads in Creator OS:** `ALLOWED_ASSET_MIME_BY_EXT` (`src/modules/creative/asset-storage.ts`) was extended additively for `.wav`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.flac` stored cleanly under existing `creative_assets` constraints (`assetKind: 'other'`).
3. **SHA-256 Materialization:** Creator OS's `creative_assets` table stores relative paths without a `sha256` column. `exportCreatorHandoffBundle` computes SHA-256 while copying files from `ASSETS_DIR` into `outbox/<handoffId>/assets/` and refuses unmaterialized `external_url` assets marked renderable.
4. **Language & Segment Normalization:** Script languages (`"English"`, `"Hindi"`, `"Hinglish"`) map to `en | hi | hinglish`. Unsupported/custom Creator OS segment modes normalize safely to `"custom"`.
5. **External Timing Identification:** Because Reel Engine stores ingested blobs without file extensions, external timing ingestion inspects both asset MIME metadata and the original `CreatorHandoffV1` filename (`*.srt`, `*.vtt`, `*.json`) before selecting the parser.

---

## 4. Approval Gate & Cryptographic Attestation Trust Policy

Creator OS enforces human approval (`ReviewRepository.getReviewWorkspace`) before allowing `runMode: "approved_production"` handoff exports:

- Requires an active `approved` `ApprovalRecord` whose `materialFingerprint`, `scriptVersionId`, and `productionPlanId` match live database hashes (`ERR` / HTTP `409` if missing or invalidated by post-approval edits).
- Explicit `runMode: "draft_preview"` is permitted without approval and is marked `"not_applicable_draft"` (`runMode: "draft_preview"`).

On verification (`src/handoff/attestation.ts`):

- When `CREATOR_OS_ATTESTATION_HMAC_SECRET` is configured in both processes, Creator OS signs `ApprovalAttestationV1` with HMAC-SHA256 over canonical domain `gagan-creator-os/approval-attestation/v1`, bound refs (`contentItemId`, `scriptVersionId`, `productionPlanId`, `materialFingerprint`, `snapshotHashes`), and decision metadata.
- Reel Engine verifies the digest using constant-time comparison (`timingSafeEqual`) before setting `attestationStatus = "verified"`.
- Unsigned or keyless `approved_production` handoffs **fail closed** (`ERR_APPROVAL_ATTESTATION_FAILED`) unless `allowUnverifiedUnsignedApproved: true` is explicitly passed for local dev, in which case `attestationStatus` is recorded strictly as `"unverified_unsigned"` (never `"verified"`).

---

## 5. Normalizer & Many-to-Many Segment↔Scene Compilation

`normalizeCreatorHandoffToProjectSpec` (`src/handoff/normalizer.ts`) preserves Creator OS lineage (`handoffId`, `contentItemId`, `scriptVersionId`, `productionPlanId`, `approvalRecordId`, `materialFingerprint`) while compiling onto Stage 2/3 scene directives:

- **1:1:** Standard segments map to compatible registered scenes (`hook-kinetic-title`, `media-asset-showcase`, `metric-highlight`, `data-stat-comparison`, `narration-caption-card`, `text-emphasis-card`, `cta-endcard`, `pause-beat`).
- **1:N:** Segments with multiple visual assets (or compatible segments combining a visual asset with rich `onScreenText`) split deterministically into multiple directives sharing `sourceSegmentIds: [segmentId]`.
- **N:1:** Adjacent short `text_card`/`carousel_slide` segments or segments sharing `[combine_group:<name>]` merge into a single `infographic-process-steps` scene with `sourceSegmentIds: [seg1, seg2, ...]`.
- **Narration Modes:** Supports `supplied_audio` (`audio_with_asr`), `external_timing` (`audio_with_external_timing`), and `tts_pending` (defaults to `no_narration` storyboard compilation without paid/cloud TTS unless disabled via `allowTtsPendingAsNoNarration: false`).

---

## 6. Idempotency, Result Validation & Monotonicity

- **Reel Engine Import:** Duplicate imports with identical `(handoffId, manifestSha256)` are idempotent. Re-submitting the same `handoffId` with a modified payload fails with `ERR_DB_CONSTRAINT_VIOLATION`. Missing or checksum-mismatched assets fail before creating SQLite project records.
- **Creator OS Result Ingestion (`ingestReelEngineResult`):** Validates `ReelEngineResultV1`, requires non-null `receiptId`, `qcPassed === true`, and independent on-disk verification of `outputVideoPath` SHA-256 before marking `engine_handoffs.status = 'succeeded'`. Replays of the exact same result are idempotent; older `attemptNumber` updates or downgrades cannot overwrite a newer succeeded attempt (`409 HandoffConflictError`). Creator OS `content_items.status` and historical `approval_records` remain intact.

---

## 7. API Endpoints (Creator OS) & Setup

- `GET /api/content/:id/handoffs` — List exported/tracked handoffs and local engine connectivity.
- `POST /api/content/:id/handoff` — Export `CreatorHandoffV1` bundle (`approved_production` or `draft_preview`) and optionally execute via configured local Reel Engine CLI (`submitToEngine: true`).
- `GET /api/handoffs/:handoffId` — Fetch status (refreshing cleanly from `inbox/<handoffId>.result.json` if present).
- `POST /api/handoffs/:handoffId/ingest-result` — Explicitly ingest/validate an inbox result payload.
- `POST /api/handoffs/:handoffId/cancel` — Forward cancellation request to configured local Reel Engine CLI.

### Configuration Environment Variables

- `HANDOFF_DIR` — Shared filesystem root for `outbox/` and `inbox/` (used by both Creator OS & Reel Engine CLI).
- `CREATOR_OS_ATTESTATION_HMAC_SECRET` — Optional shared secret enabling HMAC-SHA256 attestation signing & verification (never logged).
- `REEL_ENGINE_DIR` / `REEL_ENGINE_CLI_ENTRY` / `REEL_ENGINE_DATA_DIR` — Optional Creator OS paths enabling local CLI execution.
