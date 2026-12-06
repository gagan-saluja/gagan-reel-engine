# Gagan Reel Engine — Stage 1.3 Implementation-Ready SQLite Schema Design

**Stage:** Reel Engine Stage 1.3 — SQLite Foundation (extended additively in Stage 2)  
**Migrations:** [`001_initial_engine_state.sql`](../../src/db/migrations/001_initial_engine_state.sql), [`002_stage2_style_snapshots.sql`](../../src/db/migrations/002_stage2_style_snapshots.sql)  
**Runtime:** Node `24.18.0` built-in `node:sqlite` (`DatabaseSync`)

---

## 1. Engine Database Configuration & Ownership Rules

- **Database Path:** `<ENGINE_DATA_DIR>/db/reel-engine.sqlite` (configurable via `ENGINE_DATA_DIR`, defaulting to `./data` when omitted or explicit path in tests; isolated `:memory:` or temp-dir DBs used in automated tests).
- **Zero Cross-DB Coupling:** Exclusively owned by Gagan Reel Engine (`ADR-001`); never touches `creator-os.sqlite`.
- **Connection Pragmas:**
  - `PRAGMA foreign_keys = ON;` (strict FK enforcement on every connection)
  - `PRAGMA journal_mode = WAL;` (file-backed databases)
  - `PRAGMA busy_timeout = 5000;`
  - `PRAGMA synchronous = NORMAL;` (standard WAL durability/throughput balance)
- **Single-Writer Transaction Policy:** Top-level write operations execute inside short synchronous `BEGIN IMMEDIATE ... COMMIT` blocks; nested transactional calls use `SAVEPOINT`. No child processes, rendering, or FFprobe/FFmpeg runs occur inside transactions.
- **No Media BLOBs in SQLite:** `assets` stores metadata, `sha256`, and storage reference (`storage_relpath`). Physical bytes belong to Stage 1.4.

---

## 2. Table Specifications (11 Core Entities + `schema_migrations`)

### 2.0 `schema_migrations` *(Internal Migration Tracking — Append-Only)*
| Column | Type | Constraints | Default | Semantics |
| :--- | :--- | :--- | :--- | :--- |
| `version` | `TEXT` | `PRIMARY KEY NOT NULL` | — | Migration filename (`001_initial_engine_state.sql`) |
| `checksum_sha256` | `TEXT` | `NOT NULL` | — | SHA-256 of SQL file; rerun fails if modified |
| `applied_at` | `TEXT` | `NOT NULL` | — | ISO-8601 UTC timestamp |

---

### 2.1 `projects` *(Mutable Lifecycle Root)*
- **Mutability:** Mutable (`title`, `status`, `active_spec_id`, `updated_at`). `origin_kind`, `run_mode`, and `created_at` remain fixed after creation.
- **Deletion Behavior:** Deleting a project cascades to `handoff_imports`, `project_assets`, `spec_snapshots`, `timelines`, and `render_jobs` unless restricted by `render_receipts` (`ON DELETE RESTRICT` on `render_receipts.job_id` prevents silent deletion of projects with finalized audit receipts).

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `title` | `TEXT` | `NOT NULL` | — | — |
| `origin_kind` | `TEXT` | `NOT NULL` | `CHECK (origin_kind IN ('creator_os_handoff', 'standalone_spec'))` | — |
| `run_mode` | `TEXT` | `NOT NULL` | `CHECK (run_mode IN ('approved_production', 'draft_preview'))` | — |
| `creator_content_item_id` | `TEXT` | `NULL` | — | `NULL` |
| `status` | `TEXT` | `NOT NULL` | `CHECK (status IN ('created', 'ready', 'archived'))` | `'created'` |
| `active_spec_id` | `TEXT` | `NULL` | `REFERENCES spec_snapshots(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED` | `NULL` |
| `created_at` | `TEXT` | `NOT NULL` | — | — |
| `updated_at` | `TEXT` | `NOT NULL` | — | — |

- **Indexes:** `idx_projects_origin_content (origin_kind, creator_content_item_id)`, `idx_projects_status_updated (status, updated_at)`.
- **Cross-Table Invariant:** Trigger `trg_projects_active_spec_match` verifies that if `active_spec_id IS NOT NULL`, the referenced `spec_snapshots.project_id` equals `projects.id`.

---

### 2.2 `handoff_imports` *(Immutable)*
- **Mutability:** Strictly immutable append-only import provenance.
- **Deletion Behavior:** `ON DELETE CASCADE` when parent `projects(id)` is deleted.

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `project_id` | `TEXT` | `NOT NULL` | `REFERENCES projects(id) ON DELETE CASCADE` | — |
| `handoff_id` | `TEXT` | `NOT NULL` | `UNIQUE` | — |
| `run_mode` | `TEXT` | `NOT NULL` | `CHECK (run_mode IN ('approved_production', 'draft_preview'))` | — |
| `approval_record_id` | `TEXT` | `NULL` | — | `NULL` |
| `material_fingerprint` | `TEXT` | `NULL` | — | `NULL` |
| `attestation_status` | `TEXT` | `NOT NULL` | `CHECK (attestation_status IN ('verified', 'unverified_unsigned', 'verification_failed', 'not_applicable_draft', 'standalone_local'))` | — |
| `manifest_sha256` | `TEXT` | `NOT NULL` | — | — |
| `manifest_json` | `TEXT` | `NOT NULL` | — | — |
| `imported_at` | `TEXT` | `NOT NULL` | — | — |

- **Indexes:** `idx_handoff_imports_project (project_id)`, `idx_handoff_imports_approval (approval_record_id, material_fingerprint)`.
- **Cross-Table Invariant:** Cannot hold `run_mode = 'draft_preview'` with `attestation_status = 'verified'`.

---

### 2.3 `assets` *(Immutable Metadata Record)*
- **Mutability:** Immutable once registered for a given content SHA-256.
- **Deletion Behavior:** Protected (`ON DELETE RESTRICT` from `project_assets` and `speech_alignments`) so shared content-addressed media metadata cannot be orphaned or deleted while referenced.

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `sha256` | `TEXT` | `NOT NULL` | `UNIQUE` | — |
| `media_kind` | `TEXT` | `NOT NULL` | `CHECK (media_kind IN ('audio', 'video', 'image', 'subtitle', 'timing_json', 'document'))` | — |
| `mime_type` | `TEXT` | `NOT NULL` | — | — |
| `byte_size` | `INTEGER` | `NOT NULL` | `CHECK (byte_size >= 0)` | — |
| `storage_relpath` | `TEXT` | `NOT NULL` | — | — |
| `duration_ms` | `INTEGER` | `NULL` | `CHECK (duration_ms IS NULL OR duration_ms >= 0)` | `NULL` |
| `width` | `INTEGER` | `NULL` | `CHECK (width IS NULL OR width > 0)` | `NULL` |
| `height` | `INTEGER` | `NULL` | `CHECK (height IS NULL OR height > 0)` | `NULL` |
| `sample_rate_hz` | `INTEGER` | `NULL` | `CHECK (sample_rate_hz IS NULL OR sample_rate_hz > 0)` | `NULL` |
| `channels` | `INTEGER` | `NULL` | `CHECK (channels IS NULL OR channels > 0)` | `NULL` |
| `ffprobe_json` | `TEXT` | `NULL` | — | `NULL` |
| `created_at` | `TEXT` | `NOT NULL` | — | — |

- **Indexes:** Implicit unique index on `sha256`, plus `idx_assets_media_kind (media_kind)`.

---

### 2.4 `project_assets` *(Append-Only Project Binding)*
- **Mutability:** Immutable binding per `(project_id, source_asset_key)`.
- **Deletion Behavior:** `project_id ON DELETE CASCADE`; `asset_id ON DELETE RESTRICT`.

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `project_id` | `TEXT` | `NOT NULL` | `REFERENCES projects(id) ON DELETE CASCADE` | — |
| `asset_id` | `TEXT` | `NOT NULL` | `REFERENCES assets(id) ON DELETE RESTRICT` | — |
| `source_asset_key` | `TEXT` | `NOT NULL` | `UNIQUE (project_id, source_asset_key)` | — |
| `role_kind` | `TEXT` | `NOT NULL` | — | — |
| `created_at` | `TEXT` | `NOT NULL` | — | — |

- **Indexes:** `idx_project_assets_asset (asset_id)`.

---

### 2.5 `spec_snapshots` *(Immutable Versioned Spec)*
- **Mutability:** Strictly immutable once inserted; revisions increment `version_number`.
- **Deletion Behavior:** `project_id ON DELETE CASCADE`; restricted if referenced by `timelines` (`ON DELETE RESTRICT`).

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `project_id` | `TEXT` | `NOT NULL` | `REFERENCES projects(id) ON DELETE CASCADE` | — |
| `version_number` | `INTEGER` | `NOT NULL` | `CHECK (version_number > 0)`, `UNIQUE (project_id, version_number)` | — |
| `run_mode` | `TEXT` | `NOT NULL` | `CHECK (run_mode IN ('approved_production', 'draft_preview'))` | — |
| `spec_sha256` | `TEXT` | `NOT NULL` | — | — |
| `spec_json` | `TEXT` | `NOT NULL` | — | — |
| `created_at` | `TEXT` | `NOT NULL` | — | — |

- **Indexes:** `idx_spec_snapshots_sha (spec_sha256)`.

---

### 2.6 `speech_alignments` *(Immutable)*
- **Mutability:** Strictly immutable per alignment execution / import.
- **Deletion Behavior:** `audio_asset_id ON DELETE RESTRICT`; restricted while referenced by `timelines` (`ON DELETE RESTRICT`).

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `audio_asset_id` | `TEXT` | `NOT NULL` | `REFERENCES assets(id) ON DELETE RESTRICT` | — |
| `script_hash` | `TEXT` | `NOT NULL` | — | — |
| `provider_kind` | `TEXT` | `NOT NULL` | — | — |
| `language` | `TEXT` | `NOT NULL` | `CHECK (language IN ('en', 'hi', 'hinglish'))` | — |
| `alignment_json` | `TEXT` | `NOT NULL` | — | — |
| `word_count` | `INTEGER` | `NOT NULL` | `CHECK (word_count >= 0)` | — |
| `mean_confidence` | `REAL` | `NULL` | `CHECK (mean_confidence IS NULL OR (mean_confidence >= 0.0 AND mean_confidence <= 1.0))` | `NULL` |
| `created_at` | `TEXT` | `NOT NULL` | — | — |

- **Unique Constraints & Indexes:** `UNIQUE (audio_asset_id, script_hash, provider_kind, language)`, `idx_speech_alignments_asset (audio_asset_id)`.

---

### 2.7 `timelines` *(Immutable Compiled IR)*
- **Mutability:** Strictly immutable once compiled.
- **Deletion Behavior:** `project_id ON DELETE CASCADE`; `spec_snapshot_id ON DELETE RESTRICT`; `speech_alignment_id ON DELETE RESTRICT`. Restricted from deletion while referenced by `render_jobs` (`ON DELETE RESTRICT`).

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `project_id` | `TEXT` | `NOT NULL` | `REFERENCES projects(id) ON DELETE CASCADE` | — |
| `spec_snapshot_id` | `TEXT` | `NOT NULL` | `REFERENCES spec_snapshots(id) ON DELETE RESTRICT` | — |
| `speech_alignment_id` | `TEXT` | `NULL` | `REFERENCES speech_alignments(id) ON DELETE RESTRICT` | `NULL` |
| `compiler_version` | `TEXT` | `NOT NULL` | — | — |
| `input_content_hash` | `TEXT` | `NOT NULL` | — | — |
| `ir_hash` | `TEXT` | `NOT NULL` | — | — |
| `run_mode` | `TEXT` | `NOT NULL` | `CHECK (run_mode IN ('approved_production', 'draft_preview'))` | — |
| `total_frames` | `INTEGER` | `NOT NULL` | `CHECK (total_frames > 0)` | — |
| `fps_num` | `INTEGER` | `NOT NULL` | `CHECK (fps_num > 0)` | — |
| `fps_den` | `INTEGER` | `NOT NULL` | `CHECK (fps_den > 0)` | — |
| `ir_json` | `TEXT` | `NOT NULL` | — | — |
| `created_at` | `TEXT` | `NOT NULL` | — | — |

- **Unique Constraints & Indexes:** `UNIQUE (spec_snapshot_id, input_content_hash, compiler_version)`, `idx_timelines_project (project_id)`, `idx_timelines_ir_hash (ir_hash)`.
- **Cross-Table Invariant:** Trigger `trg_timelines_spec_match` enforces that `timelines.project_id` and `timelines.run_mode` equal the parent `spec_snapshots` row.

---

### 2.8 `render_jobs` *(Mutable Active Lifecycle Cursor; Immutable History Per Attempt)*
- **Mutability:** `status`, `worker_run_id`, `worker_pid`, `lease_heartbeat_at`, `lease_expires_at`, `current_step`, `progress_pct`, `cancel_requested`, `error_code`, `error_message`, `started_at`, `finished_at` mutate only during active lifecycle states. Terminal states (`succeeded`, `failed`, `cancelled`) never re-enter active states; retries insert a new row (`attempt_number + 1`, `parent_job_id`).
- **Deletion Behavior:** `project_id ON DELETE CASCADE`; `timeline_id ON DELETE RESTRICT`; `parent_job_id ON DELETE RESTRICT`. Blocked from deletion if `render_receipts` exists (`ON DELETE RESTRICT`).

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `project_id` | `TEXT` | `NOT NULL` | `REFERENCES projects(id) ON DELETE CASCADE` | — |
| `timeline_id` | `TEXT` | `NOT NULL` | `REFERENCES timelines(id) ON DELETE RESTRICT` | — |
| `ir_hash` | `TEXT` | `NOT NULL` | — | — |
| `run_mode` | `TEXT` | `NOT NULL` | `CHECK (run_mode IN ('approved_production', 'draft_preview'))` | — |
| `status` | `TEXT` | `NOT NULL` | `CHECK (status IN ('queued','ingesting_assets','aligning_speech','compiling_timeline','mixing_audio','rendering_video','muxing_av','verifying_qc','succeeded','failed','cancelled'))` | `'queued'` |
| `attempt_number` | `INTEGER` | `NOT NULL` | `CHECK (attempt_number > 0)`, `UNIQUE (timeline_id, attempt_number)` | `1` |
| `parent_job_id` | `TEXT` | `NULL` | `REFERENCES render_jobs(id) ON DELETE RESTRICT` | `NULL` |
| `worker_run_id` | `TEXT` | `NULL` | — | `NULL` |
| `worker_pid` | `INTEGER` | `NULL` | `CHECK (worker_pid IS NULL OR worker_pid > 0)` | `NULL` |
| `lease_heartbeat_at` | `TEXT` | `NULL` | — | `NULL` |
| `lease_expires_at` | `TEXT` | `NULL` | — | `NULL` |
| `current_step` | `TEXT` | `NULL` | — | `NULL` |
| `progress_pct` | `INTEGER` | `NOT NULL` | `CHECK (progress_pct >= 0 AND progress_pct <= 100)` | `0` |
| `cancel_requested` | `INTEGER` | `NOT NULL` | `CHECK (cancel_requested IN (0, 1))` | `0` |
| `output_dir` | `TEXT` | `NOT NULL` | — | — |
| `error_code` | `TEXT` | `NULL` | — | `NULL` |
| `error_message` | `TEXT` | `NULL` | — | `NULL` |
| `created_at` | `TEXT` | `NOT NULL` | — | — |
| `started_at` | `TEXT` | `NULL` | — | `NULL` |
| `finished_at` | `TEXT` | `NULL` | — | `NULL` |

- **Indexes:** `idx_render_jobs_status (status, created_at)`, `idx_render_jobs_project (project_id, created_at)`, `idx_render_jobs_lease (status, lease_expires_at)`.
- **Cross-Table Invariant:** Trigger `trg_render_jobs_timeline_match` enforces `render_jobs.project_id`, `render_jobs.ir_hash`, and `render_jobs.run_mode` match the referenced `timelines` row.

---

### 2.9 `job_events` *(Immutable Audit Log)*
- **Mutability:** Strictly append-only.
- **Deletion Behavior:** `job_id ON DELETE CASCADE`.

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `job_id` | `TEXT` | `NOT NULL` | `REFERENCES render_jobs(id) ON DELETE CASCADE` | — |
| `event_type` | `TEXT` | `NOT NULL` | `CHECK (event_type IN ('job_queued','worker_claimed','step_started','heartbeat','cancel_requested','job_cancelled','job_failed','job_succeeded','recovery_interrupted','retry_created'))` | — |
| `from_status` | `TEXT` | `NULL` | — | `NULL` |
| `to_status` | `TEXT` | `NULL` | — | `NULL` |
| `step_name` | `TEXT` | `NULL` | — | `NULL` |
| `worker_run_id` | `TEXT` | `NULL` | — | `NULL` |
| `payload_json` | `TEXT` | `NULL` | — | `NULL` |
| `created_at` | `TEXT` | `NOT NULL` | — | — |

- **Indexes:** `idx_job_events_job_time (job_id, created_at, id)`.

---

### 2.10 `render_receipts` *(Immutable Receipt Record)*
- **Mutability:** Strictly immutable once persisted.
- **Deletion Behavior:** `job_id ON DELETE RESTRICT` and `project_id ON DELETE RESTRICT` (protects finalized production receipts from silent deletion).

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `job_id` | `TEXT` | `NOT NULL` | `UNIQUE REFERENCES render_jobs(id) ON DELETE RESTRICT` | — |
| `project_id` | `TEXT` | `NOT NULL` | `REFERENCES projects(id) ON DELETE RESTRICT` | — |
| `run_mode` | `TEXT` | `NOT NULL` | `CHECK (run_mode IN ('approved_production', 'draft_preview'))` | — |
| `ir_hash` | `TEXT` | `NOT NULL` | — | — |
| `output_video_sha256` | `TEXT` | `NOT NULL` | — | — |
| `receipt_json` | `TEXT` | `NOT NULL` | — | — |
| `qc_passed` | `INTEGER` | `NOT NULL` | `CHECK (qc_passed IN (0, 1))` | — |
| `created_at` | `TEXT` | `NOT NULL` | — | — |

- **Indexes:** `idx_render_receipts_project (project_id, created_at)`.
- **Cross-Table Invariant:** Trigger `trg_render_receipts_job_match` enforces `render_receipts.project_id`, `render_receipts.run_mode`, and `render_receipts.ir_hash` match `render_jobs`.

---

### 2.11 `qc_checks` *(Immutable QC Check Rows)*
- **Mutability:** Strictly immutable once recorded.
- **Deletion Behavior:** `receipt_id ON DELETE CASCADE`.

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `receipt_id` | `TEXT` | `NOT NULL` | `REFERENCES render_receipts(id) ON DELETE CASCADE` | — |
| `check_type` | `TEXT` | `NOT NULL` | `CHECK (check_type IN ('frame_count','output_duration','av_sync_offset','integrated_loudness','true_peak','stream_format'))` | — |
| `passed` | `INTEGER` | `NOT NULL` | `CHECK (passed IN (0, 1))` | — |
| `severity` | `TEXT` | `NOT NULL` | `CHECK (severity IN ('error', 'warning'))` | — |
| `expected_value` | `TEXT` | `NOT NULL` | — | — |
| `actual_value` | `TEXT` | `NOT NULL` | — | — |

- **Indexes:** `idx_qc_checks_receipt (receipt_id, check_type)`.

---

### 2.12 `style_snapshots` *(Stage 2 Additive Migration `002_stage2_style_snapshots.sql` — Immutable)*
- **Why added:** Stage 1.3 did not store resolved visual style snapshots; persisting immutable `ResolvedStyleSnapshotV1` rows deduplicated by `style_hash` ensures previously compiled `timelines` retain exact historical visual tokens even if preset defaults evolve.
- **Preservation guarantee:** Existing Stage 1.3 `timelines` rows are preserved cleanly with nullable `style_snapshot_id` (`REFERENCES style_snapshots(id) ON DELETE RESTRICT`) and `style_hash`.

| Column | Type | Nullability | Key / Constraints | Default |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `TEXT` | `NOT NULL` | `PRIMARY KEY` | — |
| `style_pack_id` | `TEXT` | `NOT NULL` | — | — |
| `style_version` | `TEXT` | `NOT NULL` | — | — |
| `style_hash` | `TEXT` | `NOT NULL` | `UNIQUE` | — |
| `base_pack_json` | `TEXT` | `NOT NULL` | — | — |
| `overrides_json` | `TEXT` | `NULL` | — | `NULL` |
| `resolved_style_json` | `TEXT` | `NOT NULL` | — | — |
| `created_at` | `TEXT` | `NOT NULL` | — | — |

- **Added columns on `timelines`:** `style_snapshot_id TEXT REFERENCES style_snapshots(id) ON DELETE RESTRICT`, `style_hash TEXT`, index `idx_timelines_style_snapshot (style_snapshot_id)`, plus `BEFORE INSERT`/`UPDATE` cross-table triggers verifying `style_hash` consistency with `style_snapshots`.

---

### 2.13 `qc_checks` Expansion & Stage 3 Tables *(Additive Migration `004_stage3_render_artifacts.sql`)*

- **Expanded `qc_checks`:** Rebuilds `qc_checks` preserving existing Stage 1/2 rows (`-- @disable_foreign_keys`) to add `'visual_frames'` and `'audio_silence'` to `check_type`, and `'info'` to `severity`.

#### `render_input_snapshots` *(Immutable)*
- Captures the deterministic `RenderPlanV1` inputs per job (`job_id` `UNIQUE`, `ir_hash`, `style_snapshot_id`, `style_hash`, `render_input_hash`, `renderer_version`, canonical `input_json`).
- Protected by `trg_render_input_snapshots_no_update` (`BEFORE UPDATE` raises `ABORT`).
- Indexed by `idx_render_input_snapshots_hash (render_input_hash)`.

#### `render_artifacts`
- Tracks local artifact paths (`storage_relpath`), digests (`sha256`), `byte_size`, `attempt_number`, `artifact_role` (`final_mp4`, `silent_video`, `mixed_audio`, `timeline_ir`, `render_plan`, `captions_srt`, `qc_report`, `quarantined_partial`), and lifecycle `status` (`staging`, `committed`, `quarantined`, `deleted`) without storing any binary media in SQLite.
- Indexed by `idx_render_artifacts_job (job_id, artifact_role)`.
