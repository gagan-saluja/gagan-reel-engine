import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { EngineError } from "../../src/core/errors.js";
import { listAppliedMigrations, openEngineDatabase, runMigrations } from "../../src/db/index.js";

const SOURCE_MIGRATIONS_DIR = resolve(process.cwd(), "src", "db", "migrations");

test("Migration 005 upgrades a populated Stage 0-4 on-disk database cleanly, preserves history, and rolls back on failure", (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-mig005-upgrade-"));
  let openHandles: Array<{ close(): void }> = [];
  t.after(() => {
    for (const h of openHandles) {
      try {
        h.close();
      } catch {}
    }
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. Initialize on-disk database with ONLY migrations 001-004
  const migSubsetDir = join(workDir, "migs-stage4");
  mkdirSync(migSubsetDir, { recursive: true });
  for (const fname of [
    "001_initial_engine_state.sql",
    "002_stage2_style_snapshots.sql",
    "003_stage2_hardening.sql",
    "004_stage3_render_artifacts.sql",
  ]) {
    copyFileSync(join(SOURCE_MIGRATIONS_DIR, fname), join(migSubsetDir, fname));
  }

  const dbPath = join(workDir, "stage4-populated.sqlite");
  const s4 = openEngineDatabase({ dbPath });
  openHandles.push(s4.db);
  runMigrations(s4.db, migSubsetDir);

  // 2. Insert representative Stage 0-4 data across projects, specs, timelines, jobs, receipts & all 8 QC types
  const sha = "a".repeat(64);
  s4.db.exec(`
    INSERT INTO projects (id, title, origin_kind, run_mode, status, created_at, updated_at)
      VALUES ('proj_legacy', 'Legacy Stage 4 Reel', 'standalone_spec', 'approved_production', 'ready', '2026-11-01T10:00:00Z', '2026-11-01T10:00:00Z');
    INSERT INTO spec_snapshots (id, project_id, version_number, run_mode, spec_sha256, spec_json, created_at)
      VALUES ('spec_legacy', 'proj_legacy', 1, 'approved_production', '${sha}', '{"schemaVersion":"engine-project-spec.v1"}', '2026-11-01T10:00:00Z');
    INSERT INTO timelines (id, project_id, spec_snapshot_id, compiler_version, input_content_hash, ir_hash, run_mode, total_frames, fps_num, fps_den, ir_json, created_at)
      VALUES ('tl_legacy', 'proj_legacy', 'spec_legacy', '2.0.0', '${sha}', '${sha}', 'approved_production', 120, 30, 1, '{}', '2026-11-01T10:01:00Z');
    INSERT INTO render_jobs (id, project_id, timeline_id, ir_hash, run_mode, status, attempt_number, output_dir, created_at)
      VALUES ('job_legacy', 'proj_legacy', 'tl_legacy', '${sha}', 'approved_production', 'succeeded', 1, 'renders/legacy', '2026-11-01T10:02:00Z');
    INSERT INTO render_receipts (id, job_id, project_id, run_mode, ir_hash, output_video_sha256, receipt_json, qc_passed, created_at)
      VALUES ('rc_legacy', 'job_legacy', 'proj_legacy', 'approved_production', '${sha}', '${sha}', '{"receiptVersion":"render-receipt.v1"}', 1, '2026-11-01T10:05:00Z');
    INSERT INTO qc_checks (id, receipt_id, check_type, passed, severity, expected_value, actual_value) VALUES
      ('q1', 'rc_legacy', 'frame_count', 1, 'info', '120', '120'),
      ('q2', 'rc_legacy', 'output_duration', 1, 'info', '4000ms', '4000ms'),
      ('q3', 'rc_legacy', 'av_sync_offset', 1, 'info', '0ms', '0ms'),
      ('q4', 'rc_legacy', 'integrated_loudness', 1, 'info', '-14', '-14'),
      ('q5', 'rc_legacy', 'true_peak', 1, 'info', '-1.5', '-1.5'),
      ('q6', 'rc_legacy', 'stream_format', 1, 'info', 'h264', 'h264'),
      ('q7', 'rc_legacy', 'visual_frames', 1, 'info', '5/5', '5/5'),
      ('q8', 'rc_legacy', 'audio_silence', 1, 'info', '0%', '0%');
  `);
  s4.db.close();

  // 3. Apply failing 005 first on a copy to verify atomic rollback leaves Stage 4 DB untouched
  const rollbackDbPath = join(workDir, "rollback-test.sqlite");
  copyFileSync(dbPath, rollbackDbPath);
  const badMigDir = join(workDir, "migs-bad-005");
  mkdirSync(badMigDir, { recursive: true });
  for (const fname of [
    "001_initial_engine_state.sql",
    "002_stage2_style_snapshots.sql",
    "003_stage2_hardening.sql",
    "004_stage3_render_artifacts.sql",
  ]) {
    copyFileSync(join(migSubsetDir, fname), join(badMigDir, fname));
  }
  writeFileSync(
    join(badMigDir, "005_failing.sql"),
    `-- @disable_foreign_keys
     CREATE TABLE qc_checks_v5 (id TEXT PRIMARY KEY NOT NULL);
     INVALID SQL SYNTAX THAT FAILS MID MIGRATION;`,
    "utf8"
  );
  const rbConn = openEngineDatabase({ dbPath: rollbackDbPath });
  openHandles.push(rbConn.db);
  assert.throws(
    () => runMigrations(rbConn.db, badMigDir),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_MIGRATION_FAILED"
  );
  assert.equal(
    (rbConn.db.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number }).foreign_keys,
    1
  );
  assert.equal(
    (rbConn.db.prepare("SELECT COUNT(*) as c FROM qc_checks WHERE receipt_id = 'rc_legacy'").get() as { c: number }).c,
    8
  );
  assert.equal(listAppliedMigrations(rbConn.db).length, 4);
  rbConn.db.close();

  // 4. Now apply real migration 005 via normal migrator on populated Stage 4 DB
  copyFileSync(
    join(SOURCE_MIGRATIONS_DIR, "005_stage5_intelligence_and_brands.sql"),
    join(migSubsetDir, "005_stage5_intelligence_and_brands.sql")
  );
  const s5 = openEngineDatabase({ dbPath });
  openHandles.push(s5.db);

  const migResult = runMigrations(s5.db, migSubsetDir);
  assert.deepEqual(migResult.applied, ["005_stage5_intelligence_and_brands.sql"]);
  assert.equal(migResult.currentVersion, "005_stage5_intelligence_and_brands.sql");

  // 5. Verify historical rows survived unchanged
  assert.equal(
    (s5.db.prepare("SELECT title FROM projects WHERE id = 'proj_legacy'").get() as { title: string }).title,
    "Legacy Stage 4 Reel"
  );
  assert.equal(
    (s5.db.prepare("SELECT COUNT(*) as c FROM render_receipts WHERE id = 'rc_legacy'").get() as { c: number }).c,
    1
  );
  assert.equal(
    (s5.db.prepare("SELECT COUNT(*) as c FROM qc_checks WHERE receipt_id = 'rc_legacy'").get() as { c: number }).c,
    8
  );

  // 6. Verify expected indexes, trigger, FK pragma, and FK check
  const indexes = s5.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all() as Array<{ name: string }>;
  const idxNames = new Set(indexes.map((i) => i.name));
  assert.ok(idxNames.has("idx_qc_checks_receipt"));
  assert.ok(idxNames.has("idx_media_analyses_asset"));
  assert.ok(idxNames.has("idx_platform_variants_project"));

  const trig = s5.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_brand_kits_no_update'")
    .get();
  assert.ok(trig, "expected trg_brand_kits_no_update trigger");

  assert.equal(
    (s5.db.prepare("PRAGMA foreign_keys;").get() as { foreign_keys: number }).foreign_keys,
    1
  );
  const fkViolations = s5.db.prepare("PRAGMA foreign_key_check;").all();
  assert.equal(fkViolations.length, 0);

  // Verify new Stage 5 qc_checks constraint values work cleanly against legacy receipt
  s5.db
    .prepare(
      `INSERT INTO qc_checks (id, receipt_id, check_type, passed, severity, expected_value, actual_value)
       VALUES ('q9', 'rc_legacy', 'audio_clipping', 1, 'info', 'ok', 'ok')`
    )
    .run();

  // 7. Re-running migrations is completely idempotent
  const rerun = runMigrations(s5.db, migSubsetDir);
  assert.deepEqual(rerun.applied, []);
  assert.equal(rerun.alreadyApplied.length, 5);
  s5.db.close();
});
