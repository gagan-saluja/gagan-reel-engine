-- @disable_foreign_keys
-- Migration: 004_stage3_render_artifacts.sql
-- Purpose:
--   1. Expand qc_checks check_type & severity to support Stage 3 visual/audio checks and 'info' level.
--   2. Add immutable render_input_snapshots referencing TimelineIR, StyleSnapshot, assets, and tool config.
--   3. Add render_artifacts tracking staging/committed/quarantined outputs per job attempt.

-- 1. Rebuild qc_checks with expanded check_type & severity constraints
CREATE TABLE qc_checks_v4 (
  id TEXT PRIMARY KEY NOT NULL,
  receipt_id TEXT NOT NULL REFERENCES render_receipts(id) ON DELETE CASCADE,
  check_type TEXT NOT NULL CHECK (
    check_type IN (
      'frame_count',
      'output_duration',
      'av_sync_offset',
      'integrated_loudness',
      'true_peak',
      'stream_format',
      'visual_frames',
      'audio_silence'
    )
  ),
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  severity TEXT NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  expected_value TEXT NOT NULL,
  actual_value TEXT NOT NULL
);

INSERT INTO qc_checks_v4 (id, receipt_id, check_type, passed, severity, expected_value, actual_value)
SELECT id, receipt_id, check_type, passed, severity, expected_value, actual_value
FROM qc_checks;

DROP TABLE qc_checks;
ALTER TABLE qc_checks_v4 RENAME TO qc_checks;

CREATE INDEX idx_qc_checks_receipt
  ON qc_checks (receipt_id, check_type);

-- 2. Immutable per-job render input snapshot
CREATE TABLE render_input_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  job_id TEXT NOT NULL UNIQUE REFERENCES render_jobs(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  timeline_id TEXT NOT NULL REFERENCES timelines(id) ON DELETE RESTRICT,
  ir_hash TEXT NOT NULL,
  style_snapshot_id TEXT REFERENCES style_snapshots(id) ON DELETE RESTRICT,
  style_hash TEXT,
  render_input_hash TEXT NOT NULL,
  renderer_version TEXT NOT NULL,
  input_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_render_input_snapshots_hash
  ON render_input_snapshots (render_input_hash);

CREATE TRIGGER trg_render_input_snapshots_no_update
BEFORE UPDATE ON render_input_snapshots
BEGIN
  SELECT RAISE(ABORT, 'render_input_snapshots rows are immutable and cannot be updated');
END;

-- 3. Tracked render attempt artifacts (no binary payloads in SQLite)
CREATE TABLE render_artifacts (
  id TEXT PRIMARY KEY NOT NULL,
  job_id TEXT NOT NULL REFERENCES render_jobs(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  artifact_role TEXT NOT NULL CHECK (
    artifact_role IN (
      'final_mp4',
      'silent_video',
      'mixed_audio',
      'timeline_ir',
      'render_plan',
      'captions_srt',
      'qc_report',
      'quarantined_partial'
    )
  ),
  storage_relpath TEXT NOT NULL,
  sha256 TEXT,
  byte_size INTEGER CHECK (byte_size IS NULL OR byte_size >= 0),
  status TEXT NOT NULL CHECK (status IN ('staging', 'committed', 'quarantined', 'deleted')),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_render_artifacts_job
  ON render_artifacts (job_id, artifact_role);
