-- @disable_foreign_keys
-- Migration: 005_stage5_intelligence_and_brands.sql
-- Purpose:
--   1. Expand qc_checks check_type to cover Stage 5 visual, audio, and timeline content QC.
--   2. Add cached media_analyses keyed by content hash, analyzer version, kind, and config hash.
--   3. Add versioned immutable brand_kits for consistent multi-project visual identity.
--   4. Add platform_delivery_variants tracking multi-format outputs without modifying render_receipts.

-- 1. Rebuild qc_checks with expanded check_type constraint
CREATE TABLE qc_checks_v5 (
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
      'audio_silence',
      'freeze_frames',
      'letterbox_bars',
      'audio_clipping',
      'timeline_content'
    )
  ),
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  severity TEXT NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  expected_value TEXT NOT NULL,
  actual_value TEXT NOT NULL
);

INSERT INTO qc_checks_v5 (id, receipt_id, check_type, passed, severity, expected_value, actual_value)
SELECT id, receipt_id, check_type, passed, severity, expected_value, actual_value
FROM qc_checks;

DROP TABLE qc_checks;
ALTER TABLE qc_checks_v5 RENAME TO qc_checks;

CREATE INDEX idx_qc_checks_receipt
  ON qc_checks (receipt_id, check_type);

-- 2. Cached content-addressed media analyses (JSON metadata only; binary assets remain on disk)
CREATE TABLE media_analyses (
  id TEXT PRIMARY KEY NOT NULL,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  asset_sha256 TEXT NOT NULL,
  analyzer_version TEXT NOT NULL,
  analysis_kind TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  analysis_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (asset_sha256, analyzer_version, analysis_kind, config_hash)
);

CREATE INDEX idx_media_analyses_asset
  ON media_analyses (asset_id, created_at DESC);

-- 3. Versioned Brand Kits (immutable per version)
CREATE TABLE brand_kits (
  id TEXT PRIMARY KEY NOT NULL,
  brand_id TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  name TEXT NOT NULL,
  kit_hash TEXT NOT NULL,
  kit_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (brand_id, version_number),
  UNIQUE (kit_hash)
);

CREATE TRIGGER trg_brand_kits_no_update
BEFORE UPDATE ON brand_kits
BEGIN
  SELECT RAISE(ABORT, 'brand_kits versions are immutable and cannot be updated');
END;

-- 4. Platform delivery variants linked cleanly to project, timeline, and optional job
CREATE TABLE platform_delivery_variants (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform_key TEXT NOT NULL CHECK (
    platform_key IN ('instagram_reels', 'youtube_shorts', 'tiktok', 'facebook_reels', 'generic_vertical', 'square_social', 'landscape_widescreen')
  ),
  profile_id TEXT NOT NULL,
  timeline_id TEXT REFERENCES timelines(id) ON DELETE SET NULL,
  job_id TEXT REFERENCES render_jobs(id) ON DELETE SET NULL,
  brand_kit_id TEXT REFERENCES brand_kits(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('planned', 'compiled', 'rendered', 'failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, platform_key, profile_id)
);

CREATE INDEX idx_platform_variants_project
  ON platform_delivery_variants (project_id, updated_at DESC);
