-- Migration: 001_initial_engine_state.sql
-- Purpose: Initial Gagan Reel Engine SQLite schema (Stage 1.3)
-- Spec: docs/stage-1/sqlite-schema-design.md

-- 1. Projects (mutable lifecycle root)
CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('creator_os_handoff', 'standalone_spec')),
  run_mode TEXT NOT NULL CHECK (run_mode IN ('approved_production', 'draft_preview')),
  creator_content_item_id TEXT,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'ready', 'archived')),
  active_spec_id TEXT REFERENCES spec_snapshots(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_projects_origin_content
  ON projects (origin_kind, creator_content_item_id);

CREATE INDEX idx_projects_status_updated
  ON projects (status, updated_at);

-- 2. Handoff imports (immutable import provenance)
CREATE TABLE handoff_imports (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  handoff_id TEXT NOT NULL UNIQUE,
  run_mode TEXT NOT NULL CHECK (run_mode IN ('approved_production', 'draft_preview')),
  approval_record_id TEXT,
  material_fingerprint TEXT,
  attestation_status TEXT NOT NULL CHECK (
    attestation_status IN (
      'verified',
      'unverified_unsigned',
      'verification_failed',
      'not_applicable_draft',
      'standalone_local'
    )
  ),
  manifest_sha256 TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  CHECK (NOT (run_mode = 'draft_preview' AND attestation_status = 'verified'))
);

CREATE INDEX idx_handoff_imports_project
  ON handoff_imports (project_id);

CREATE INDEX idx_handoff_imports_approval
  ON handoff_imports (approval_record_id, material_fingerprint);

-- 3. Content-addressed media asset metadata (no binary BLOBs stored in SQLite)
CREATE TABLE assets (
  id TEXT PRIMARY KEY NOT NULL,
  sha256 TEXT NOT NULL UNIQUE,
  media_kind TEXT NOT NULL CHECK (
    media_kind IN ('audio', 'video', 'image', 'subtitle', 'timing_json', 'document')
  ),
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  storage_relpath TEXT NOT NULL,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  width INTEGER CHECK (width IS NULL OR width > 0),
  height INTEGER CHECK (height IS NULL OR height > 0),
  sample_rate_hz INTEGER CHECK (sample_rate_hz IS NULL OR sample_rate_hz > 0),
  channels INTEGER CHECK (channels IS NULL OR channels > 0),
  ffprobe_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_assets_media_kind
  ON assets (media_kind);

-- 4. Project-to-asset bindings
CREATE TABLE project_assets (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  source_asset_key TEXT NOT NULL,
  role_kind TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, source_asset_key)
);

CREATE INDEX idx_project_assets_asset
  ON project_assets (asset_id);

-- 5. Immutable versioned normalized EngineProjectSpecV1 snapshots
CREATE TABLE spec_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  run_mode TEXT NOT NULL CHECK (run_mode IN ('approved_production', 'draft_preview')),
  spec_sha256 TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, version_number)
);

CREATE INDEX idx_spec_snapshots_sha
  ON spec_snapshots (spec_sha256);

-- 6. Immutable speech alignment caches/runs
CREATE TABLE speech_alignments (
  id TEXT PRIMARY KEY NOT NULL,
  audio_asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  script_hash TEXT NOT NULL,
  provider_kind TEXT NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('en', 'hi', 'hinglish')),
  alignment_json TEXT NOT NULL,
  word_count INTEGER NOT NULL CHECK (word_count >= 0),
  mean_confidence REAL CHECK (
    mean_confidence IS NULL OR (mean_confidence >= 0.0 AND mean_confidence <= 1.0)
  ),
  created_at TEXT NOT NULL,
  UNIQUE (audio_asset_id, script_hash, provider_kind, language)
);

CREATE INDEX idx_speech_alignments_asset
  ON speech_alignments (audio_asset_id);

-- 7. Immutable compiled TimelineIRV1 records
CREATE TABLE timelines (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  spec_snapshot_id TEXT NOT NULL REFERENCES spec_snapshots(id) ON DELETE RESTRICT,
  speech_alignment_id TEXT REFERENCES speech_alignments(id) ON DELETE RESTRICT,
  compiler_version TEXT NOT NULL,
  input_content_hash TEXT NOT NULL,
  ir_hash TEXT NOT NULL,
  run_mode TEXT NOT NULL CHECK (run_mode IN ('approved_production', 'draft_preview')),
  total_frames INTEGER NOT NULL CHECK (total_frames > 0),
  fps_num INTEGER NOT NULL CHECK (fps_num > 0),
  fps_den INTEGER NOT NULL CHECK (fps_den > 0),
  ir_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (spec_snapshot_id, input_content_hash, compiler_version)
);

CREATE INDEX idx_timelines_project
  ON timelines (project_id);

CREATE INDEX idx_timelines_ir_hash
  ON timelines (ir_hash);

-- 8. Render job attempts (mutable only during active lifecycle states)
CREATE TABLE render_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  timeline_id TEXT NOT NULL REFERENCES timelines(id) ON DELETE RESTRICT,
  ir_hash TEXT NOT NULL,
  run_mode TEXT NOT NULL CHECK (run_mode IN ('approved_production', 'draft_preview')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN (
      'queued',
      'ingesting_assets',
      'aligning_speech',
      'compiling_timeline',
      'mixing_audio',
      'rendering_video',
      'muxing_av',
      'verifying_qc',
      'succeeded',
      'failed',
      'cancelled'
    )
  ),
  attempt_number INTEGER NOT NULL DEFAULT 1 CHECK (attempt_number > 0),
  parent_job_id TEXT REFERENCES render_jobs(id) ON DELETE RESTRICT,
  worker_run_id TEXT,
  worker_pid INTEGER CHECK (worker_pid IS NULL OR worker_pid > 0),
  lease_heartbeat_at TEXT,
  lease_expires_at TEXT,
  current_step TEXT,
  progress_pct INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct >= 0 AND progress_pct <= 100),
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  output_dir TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (timeline_id, attempt_number)
);

CREATE INDEX idx_render_jobs_status
  ON render_jobs (status, created_at);

CREATE INDEX idx_render_jobs_project
  ON render_jobs (project_id, created_at);

CREATE INDEX idx_render_jobs_lease
  ON render_jobs (status, lease_expires_at);

-- 9. Immutable lifecycle audit log
CREATE TABLE job_events (
  id TEXT PRIMARY KEY NOT NULL,
  job_id TEXT NOT NULL REFERENCES render_jobs(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'job_queued',
      'worker_claimed',
      'step_started',
      'heartbeat',
      'cancel_requested',
      'job_cancelled',
      'job_failed',
      'job_succeeded',
      'recovery_interrupted',
      'retry_created'
    )
  ),
  from_status TEXT,
  to_status TEXT,
  step_name TEXT,
  worker_run_id TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_job_events_job_time
  ON job_events (job_id, created_at, id);

-- 10. Immutable output receipts (restricts parent render_job and project deletion)
CREATE TABLE render_receipts (
  id TEXT PRIMARY KEY NOT NULL,
  job_id TEXT NOT NULL UNIQUE REFERENCES render_jobs(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  run_mode TEXT NOT NULL CHECK (run_mode IN ('approved_production', 'draft_preview')),
  ir_hash TEXT NOT NULL,
  output_video_sha256 TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  qc_passed INTEGER NOT NULL CHECK (qc_passed IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_render_receipts_project
  ON render_receipts (project_id, created_at);

-- 11. Immutable normalized QC check rows
CREATE TABLE qc_checks (
  id TEXT PRIMARY KEY NOT NULL,
  receipt_id TEXT NOT NULL REFERENCES render_receipts(id) ON DELETE CASCADE,
  check_type TEXT NOT NULL CHECK (
    check_type IN (
      'frame_count',
      'output_duration',
      'av_sync_offset',
      'integrated_loudness',
      'true_peak',
      'stream_format'
    )
  ),
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  severity TEXT NOT NULL CHECK (severity IN ('error', 'warning')),
  expected_value TEXT NOT NULL,
  actual_value TEXT NOT NULL
);

CREATE INDEX idx_qc_checks_receipt
  ON qc_checks (receipt_id, check_type);

-- Cross-table consistency triggers
CREATE TRIGGER trg_projects_active_spec_insert
BEFORE INSERT ON projects
WHEN NEW.active_spec_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM spec_snapshots s WHERE s.id = NEW.active_spec_id AND s.project_id = NEW.id
    )
    THEN RAISE(ABORT, 'active_spec_id must belong to this project')
  END;
END;

CREATE TRIGGER trg_projects_active_spec_update
BEFORE UPDATE OF id, active_spec_id ON projects
WHEN NEW.active_spec_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM spec_snapshots s WHERE s.id = NEW.active_spec_id AND s.project_id = NEW.id
    )
    THEN RAISE(ABORT, 'active_spec_id must belong to this project')
  END;
END;

CREATE TRIGGER trg_timelines_spec_match
BEFORE INSERT ON timelines
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM spec_snapshots s
      WHERE s.id = NEW.spec_snapshot_id
        AND s.project_id = NEW.project_id
        AND s.run_mode = NEW.run_mode
    )
    THEN RAISE(ABORT, 'timeline project_id and run_mode must match spec_snapshot')
  END;
END;

CREATE TRIGGER trg_timelines_spec_match_update
BEFORE UPDATE OF project_id, spec_snapshot_id, run_mode ON timelines
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM spec_snapshots s
      WHERE s.id = NEW.spec_snapshot_id
        AND s.project_id = NEW.project_id
        AND s.run_mode = NEW.run_mode
    )
    THEN RAISE(ABORT, 'timeline project_id and run_mode must match spec_snapshot')
  END;
END;

CREATE TRIGGER trg_render_jobs_timeline_match
BEFORE INSERT ON render_jobs
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM timelines t
      WHERE t.id = NEW.timeline_id
        AND t.project_id = NEW.project_id
        AND t.ir_hash = NEW.ir_hash
        AND t.run_mode = NEW.run_mode
    )
    THEN RAISE(ABORT, 'render_job project_id, ir_hash, and run_mode must match timeline')
  END;
  SELECT CASE
    WHEN NEW.parent_job_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM render_jobs p
      WHERE p.id = NEW.parent_job_id
        AND p.timeline_id = NEW.timeline_id
        AND p.project_id = NEW.project_id
    )
    THEN RAISE(ABORT, 'render_job parent_job_id must belong to same timeline and project')
  END;
END;

CREATE TRIGGER trg_render_jobs_timeline_match_update
BEFORE UPDATE OF project_id, timeline_id, ir_hash, run_mode, parent_job_id ON render_jobs
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM timelines t
      WHERE t.id = NEW.timeline_id
        AND t.project_id = NEW.project_id
        AND t.ir_hash = NEW.ir_hash
        AND t.run_mode = NEW.run_mode
    )
    THEN RAISE(ABORT, 'render_job project_id, ir_hash, and run_mode must match timeline')
  END;
  SELECT CASE
    WHEN NEW.parent_job_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM render_jobs p
      WHERE p.id = NEW.parent_job_id
        AND p.timeline_id = NEW.timeline_id
        AND p.project_id = NEW.project_id
    )
    THEN RAISE(ABORT, 'render_job parent_job_id must belong to same timeline and project')
  END;
END;

CREATE TRIGGER trg_render_receipts_job_match
BEFORE INSERT ON render_receipts
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM render_jobs j
      WHERE j.id = NEW.job_id
        AND j.project_id = NEW.project_id
        AND j.ir_hash = NEW.ir_hash
        AND j.run_mode = NEW.run_mode
    )
    THEN RAISE(ABORT, 'render_receipt project_id, ir_hash, and run_mode must match render_job')
  END;
END;

CREATE TRIGGER trg_render_receipts_job_match_update
BEFORE UPDATE OF job_id, project_id, ir_hash, run_mode ON render_receipts
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM render_jobs j
      WHERE j.id = NEW.job_id
        AND j.project_id = NEW.project_id
        AND j.ir_hash = NEW.ir_hash
        AND j.run_mode = NEW.run_mode
    )
    THEN RAISE(ABORT, 'render_receipt project_id, ir_hash, and run_mode must match render_job')
  END;
END;
