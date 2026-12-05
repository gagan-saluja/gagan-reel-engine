-- @disable_foreign_keys
-- Migration: 003_stage2_hardening.sql
-- Purpose:
--   1. Upgrade speech_alignments with canonical alignment_input_hash uniqueness while preserving
--      all historical speech_alignments rows and timelines.speech_alignment_id foreign keys.
--   2. Enforce SQLite-level BEFORE UPDATE immutability on style_snapshots.
--   3. Tighten timeline style-reference triggers so non-null style_snapshot_id always requires
--      non-null matching style_hash.

-- 1. Rebuild speech_alignments without the narrow 4-column UNIQUE constraint
CREATE TABLE speech_alignments_v3 (
  id TEXT PRIMARY KEY NOT NULL,
  audio_asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  script_hash TEXT NOT NULL,
  provider_kind TEXT NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('en', 'hi', 'hinglish')),
  alignment_json TEXT NOT NULL,
  word_count INTEGER NOT NULL CHECK (word_count >= 0),
  mean_confidence REAL,
  created_at TEXT NOT NULL,
  alignment_input_hash TEXT
);

INSERT INTO speech_alignments_v3 (
  id, audio_asset_id, script_hash, provider_kind, language,
  alignment_json, word_count, mean_confidence, created_at, alignment_input_hash
)
SELECT
  id, audio_asset_id, script_hash, provider_kind, language,
  alignment_json, word_count, mean_confidence, created_at, NULL
FROM speech_alignments;

DROP TABLE speech_alignments;
ALTER TABLE speech_alignments_v3 RENAME TO speech_alignments;

CREATE UNIQUE INDEX idx_speech_alignments_input_hash
  ON speech_alignments (alignment_input_hash)
  WHERE alignment_input_hash IS NOT NULL;

CREATE INDEX idx_speech_alignments_lookup
  ON speech_alignments (audio_asset_id, script_hash, provider_kind, language, created_at);

-- 2. Enforce style_snapshots immutability at SQLite trigger level
CREATE TRIGGER trg_style_snapshots_no_update
BEFORE UPDATE ON style_snapshots
BEGIN
  SELECT RAISE(ABORT, 'style_snapshots rows are immutable and cannot be updated');
END;

-- 3. Tighten timeline style-reference triggers so style_snapshot_id requires matching non-null style_hash
DROP TRIGGER IF EXISTS trg_timelines_style_insert;
DROP TRIGGER IF EXISTS trg_timelines_style_update;

CREATE TRIGGER trg_timelines_style_insert
BEFORE INSERT ON timelines
WHEN NEW.style_snapshot_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NEW.style_hash IS NULL OR NOT EXISTS (
      SELECT 1 FROM style_snapshots ss
      WHERE ss.id = NEW.style_snapshot_id
        AND ss.style_hash = NEW.style_hash
    )
    THEN RAISE(ABORT, 'timeline style_snapshot_id requires matching non-null style_hash in style_snapshots')
  END;
END;

CREATE TRIGGER trg_timelines_style_update
BEFORE UPDATE OF style_snapshot_id, style_hash ON timelines
WHEN NEW.style_snapshot_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN NEW.style_hash IS NULL OR NOT EXISTS (
      SELECT 1 FROM style_snapshots ss
      WHERE ss.id = NEW.style_snapshot_id
        AND ss.style_hash = NEW.style_hash
    )
    THEN RAISE(ABORT, 'timeline style_snapshot_id requires matching non-null style_hash in style_snapshots')
  END;
END;
