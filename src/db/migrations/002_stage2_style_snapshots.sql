-- Migration: 002_stage2_style_snapshots.sql
-- Purpose: Immutable Stage 2 style snapshot persistence and timeline style provenance
-- Preserves all existing Stage 1.3 data cleanly via nullable foreign-key references.

CREATE TABLE style_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  style_pack_id TEXT NOT NULL,
  style_version TEXT NOT NULL,
  style_hash TEXT NOT NULL UNIQUE,
  base_pack_json TEXT NOT NULL,
  overrides_json TEXT,
  resolved_style_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_style_snapshots_pack_id
  ON style_snapshots (style_pack_id, style_version);

ALTER TABLE timelines
  ADD COLUMN style_snapshot_id TEXT REFERENCES style_snapshots(id) ON DELETE RESTRICT;

ALTER TABLE timelines
  ADD COLUMN style_hash TEXT;

CREATE INDEX idx_timelines_style_snapshot
  ON timelines (style_snapshot_id);

CREATE TRIGGER trg_timelines_style_insert
BEFORE INSERT ON timelines
WHEN NEW.style_snapshot_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM style_snapshots ss
      WHERE ss.id = NEW.style_snapshot_id
        AND (NEW.style_hash IS NULL OR ss.style_hash = NEW.style_hash)
    )
    THEN RAISE(ABORT, 'timeline style_snapshot_id and style_hash must match style_snapshots')
  END;
END;

CREATE TRIGGER trg_timelines_style_update
BEFORE UPDATE OF style_snapshot_id, style_hash ON timelines
WHEN NEW.style_snapshot_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM style_snapshots ss
      WHERE ss.id = NEW.style_snapshot_id
        AND (NEW.style_hash IS NULL OR ss.style_hash = NEW.style_hash)
    )
    THEN RAISE(ABORT, 'timeline style_snapshot_id and style_hash must match style_snapshots')
  END;
END;
