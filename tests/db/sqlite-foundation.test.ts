import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import type { EngineProjectSpecV1, TimelineIRV1 } from "../../src/contracts/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  ManagedEngineDatabase,
  createEngineRepositories,
  listAppliedMigrations,
  openEngineDatabase,
  resolveEngineDatabasePath,
  runMigrations,
  withTransaction,
} from "../../src/db/index.js";

const SHA_1 = "a".repeat(64);
const SHA_2 = "b".repeat(64);

function makeSampleSpec(projectId: string): EngineProjectSpecV1 {
  return {
    schemaVersion: "engine-project-spec.v1",
    projectId,
    runMode: "draft_preview",
    origin: {
      kind: "standalone_spec",
      attestationStatus: "standalone_local",
    },
    output: {
      productionProfileId: "reel-vertical-1080x1920-30fps",
      stylePackId: "clean-tech-dark",
      language: "en",
    },
    resolvedAssets: {},
    narration: {
      mode: "no_narration",
      audioAssetId: null,
      externalTimingAssetId: null,
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections: [{ sectionKey: "hook", sectionType: "hook", text: "Hello" }],
    },
    segments: [],
    sceneDirectives: [
      {
        directiveId: "dir-01",
        sourceSegmentIds: ["seg-01"],
        sceneType: "hook-kinetic-title",
        timingAnchor: { kind: "explicit_ms", durationMs: 3000 },
        transitionAfter: null,
        props: { headline: "Hello" },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
    captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
  };
}

function makeSampleIr(projectId: string, runMode: "draft_preview" | "approved_production"): TimelineIRV1 {
  return {
    irVersion: "timeline-ir.v1",
    compilerVersion: "1.0.0",
    determinism: {
      inputContentHash: SHA_1,
      irHash: SHA_2,
      roundingPolicy: "cumulative_boundary",
      transitionOverlapPolicy: "non_overlapping_cuts",
    },
    video: {
      width: 1080,
      height: 1920,
      fps: { numerator: 30, denominator: 1 },
      totalFrames: 90,
      expectedDurationRational: { numerator: 3, denominator: 1 },
      stylePackId: "clean-tech-dark",
      backgroundColor: "#0B1120",
    },
    audio: {
      sampleRateHz: 48000,
      channels: 2,
      totalSamples: 144000,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
    },
    scenes: [
      {
        sceneId: "scene-01",
        sceneType: "hook-kinetic-title",
        sourceSegmentIds: ["seg-01"],
        startFrame: 0,
        endFrame: 90,
        durationFrames: 90,
        props: { headline: "Hello" },
        transitionIn: null,
        transitionOut: null,
      },
    ],
    captions: [],
    audioClips: [],
    provenance: {
      projectId,
      runMode,
      contentItemId: null,
      scriptVersionId: null,
      productionPlanId: null,
      segmentToSceneMap: { "seg-01": ["scene-01"] },
      sceneToSegmentMap: { "scene-01": ["seg-01"] },
    },
    diagnostics: [],
  };
}

test("1. Database setup resolves ENGINE_DATA_DIR, enables WAL + FK pragmas, and tracks idempotent migrations", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-engine-db-test-"));
  const prevEnv = process.env.ENGINE_DATA_DIR;
  process.env.ENGINE_DATA_DIR = tempRoot;

  try {
    const resolvedPath = resolveEngineDatabasePath();
    assert.equal(resolvedPath, resolve(tempRoot, "db", "reel-engine.sqlite"));

    const manager = new ManagedEngineDatabase();
    try {
      assert.equal(existsSync(resolvedPath), true);
      assert.equal(manager.info.foreignKeysEnabled, true);
      assert.equal(manager.info.journalMode, "wal");
      assert.equal(manager.info.busyTimeoutMs, 5000);

      const firstRun = runMigrations(manager.connection);
      assert.deepEqual(firstRun.applied, [
        "001_initial_engine_state.sql",
        "002_stage2_style_snapshots.sql",
        "003_stage2_hardening.sql",
        "004_stage3_render_artifacts.sql",
        "005_stage5_intelligence_and_brands.sql",
      ]);
      assert.deepEqual(firstRun.alreadyApplied, []);
      assert.equal(firstRun.currentVersion, "005_stage5_intelligence_and_brands.sql");

      // Repeated startup / idempotent re-run recognizes migration cleanly
      const secondRun = runMigrations(manager.connection);
      assert.deepEqual(secondRun.applied, []);
      assert.deepEqual(secondRun.alreadyApplied, [
        "001_initial_engine_state.sql",
        "002_stage2_style_snapshots.sql",
        "003_stage2_hardening.sql",
        "004_stage3_render_artifacts.sql",
        "005_stage5_intelligence_and_brands.sql",
      ]);

      const recorded = listAppliedMigrations(manager.connection);
      assert.equal(recorded.length, 5);
      assert.equal(recorded[0]!.version, "001_initial_engine_state.sql");
      assert.equal(recorded[0]!.checksumSha256.length, 64);
      assert.equal(recorded[1]!.version, "002_stage2_style_snapshots.sql");
      assert.equal(recorded[1]!.checksumSha256.length, 64);
      assert.equal(recorded[2]!.version, "003_stage2_hardening.sql");
      assert.equal(recorded[2]!.checksumSha256.length, 64);
      assert.equal(recorded[3]!.version, "004_stage3_render_artifacts.sql");
      assert.equal(recorded[3]!.checksumSha256.length, 64);
      assert.equal(recorded[4]!.version, "005_stage5_intelligence_and_brands.sql");
      assert.equal(recorded[4]!.checksumSha256.length, 64);
    } finally {
      manager.close();
    }
  } finally {
    if (prevEnv === undefined) {
      delete process.env.ENGINE_DATA_DIR;
    } else {
      process.env.ENGINE_DATA_DIR = prevEnv;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("2. Migration runner rejects modified already-applied SQL checksums cleanly", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-engine-mig-tamper-"));
  const migrationsDir = join(tempRoot, "migrations");
  mkdirSync(migrationsDir, { recursive: true });
  const sqlFile = join(migrationsDir, "001_sample.sql");
  writeFileSync(sqlFile, "CREATE TABLE demo (id TEXT PRIMARY KEY NOT NULL);", "utf8");

  const { db } = openEngineDatabase({ dbPath: join(tempRoot, "test.sqlite") });
  try {
    runMigrations(db, migrationsDir);
    writeFileSync(sqlFile, "CREATE TABLE demo (id TEXT PRIMARY KEY NOT NULL, extra TEXT);", "utf8");

    assert.throws(
      () => runMigrations(db, migrationsDir),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_MIGRATION_FAILED"
    );
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("3. Schema integrity enforces foreign keys, unique constraints, cross-table invariants, and deletion rules", () => {
  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    const project = repos.projects.createProject({
      id: "proj-1",
      title: "Test Project",
      originKind: "standalone_spec",
      runMode: "draft_preview",
    });

    const asset = repos.assets.registerAsset({
      id: "ast-1",
      sha256: SHA_1,
      mediaKind: "audio",
      mimeType: "audio/wav",
      byteSize: 1024,
      storageRelpath: `assets/blobs/${SHA_1.slice(0, 2)}/${SHA_1}`,
      durationMs: 3000,
      sampleRateHz: 48000,
      channels: 2,
    });

    repos.assets.bindAssetToProject({
      projectId: project.id,
      assetId: asset.id,
      sourceAssetKey: "vo-main",
      roleKind: "narration",
    });

    // Duplicate SHA-256 asset rejected cleanly via EngineError
    assert.throws(
      () =>
        repos.assets.registerAsset({
          sha256: SHA_1,
          mediaKind: "audio",
          mimeType: "audio/wav",
          byteSize: 1024,
          storageRelpath: "assets/blobs/dup",
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_CONSTRAINT_VIOLATION"
    );

    // ON DELETE RESTRICT protects referenced asset from deletion
    assert.throws(
      () => repos.assets.deleteAsset(asset.id),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_CONSTRAINT_VIOLATION"
    );

    // Cross-table trigger: timeline run_mode must match parent spec_snapshot
    const spec = repos.projects.createSpecSnapshot({
      id: "spec-1",
      projectId: project.id,
      spec: makeSampleSpec(project.id),
    });

    assert.throws(
      () =>
        repos.timelines.saveTimeline({
          projectId: project.id,
          specSnapshotId: spec.id,
          ir: makeSampleIr(project.id, "approved_production"),
        }),
      (err: unknown) => err instanceof EngineError
    );

    const timeline = repos.timelines.saveTimeline({
      id: "tl-1",
      projectId: project.id,
      specSnapshotId: spec.id,
      ir: makeSampleIr(project.id, "draft_preview"),
    });
    assert.equal(timeline.totalFrames, 90);

    // Deleting a project without receipts cascades snapshots, bindings, and timelines cleanly
    assert.equal(repos.projects.deleteProject(project.id), true);
    assert.equal(repos.projects.getProjectById(project.id), null);
    assert.equal(repos.timelines.getTimelineById(timeline.id), null);

    // After project deletion removed project_assets binding, asset can now be deleted cleanly
    assert.equal(repos.assets.deleteAsset(asset.id), true);
  } finally {
    db.close();
  }
});

test("4. Repositories handle CRUD, missing records, and atomic transaction rollbacks", () => {
  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    assert.equal(repos.projects.getProjectById("missing-id"), null);
    assert.throws(
      () => repos.projects.updateProjectStatus("missing-id", "ready"),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_NOT_FOUND"
    );

    const p1 = repos.projects.createProject({
      id: "proj-tx",
      title: "Transactional Project",
      originKind: "standalone_spec",
      runMode: "draft_preview",
    });

    // Multi-step transaction rolls back completely on failure
    assert.throws(() => {
      withTransaction(db, () => {
        repos.projects.createSpecSnapshot({
          id: "spec-tx-1",
          projectId: p1.id,
          spec: makeSampleSpec(p1.id),
        });
        repos.projects.updateProjectStatus(p1.id, "ready");
        throw new Error("Simulated mid-transaction crash");
      });
    }, /Simulated mid-transaction crash/);

    const reloaded = repos.projects.getProjectById(p1.id)!;
    assert.equal(reloaded.status, "created");
    assert.equal(reloaded.activeSpecId, null);
    assert.equal(repos.projects.listSpecSnapshots(p1.id).length, 0);
  } finally {
    db.close();
  }
});

test("5. Cross-project boundaries, active_spec_id, UPDATE triggers, and receipt lineage protection", () => {
  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    const p1 = repos.projects.createProject({
      id: "proj-a",
      title: "Project A",
      originKind: "standalone_spec",
      runMode: "draft_preview",
    });
    const p2 = repos.projects.createProject({
      id: "proj-b",
      title: "Project B",
      originKind: "standalone_spec",
      runMode: "draft_preview",
    });

    const specA = repos.projects.createSpecSnapshot({
      id: "spec-a",
      projectId: p1.id,
      spec: makeSampleSpec(p1.id),
    });
    const specB = repos.projects.createSpecSnapshot({
      id: "spec-b",
      projectId: p2.id,
      spec: makeSampleSpec(p2.id),
    });

    // active_spec_id cannot reference another project's snapshot (INSERT or UPDATE)
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO projects (id, title, origin_kind, run_mode, status, active_spec_id, created_at, updated_at)
             VALUES ('proj-bad', 'Bad', 'standalone_spec', 'draft_preview', 'created', ?, '2026-12-06T00:00:00Z', '2026-12-06T00:00:00Z')`
          )
          .run(specA.id),
      /active_spec_id must belong to this project/
    );
    assert.throws(
      () => db.prepare("UPDATE projects SET active_spec_id = ? WHERE id = ?").run(specA.id, p2.id),
      /active_spec_id must belong to this project/
    );

    const tlA = repos.timelines.saveTimeline({
      id: "tl-a",
      projectId: p1.id,
      specSnapshotId: specA.id,
      ir: makeSampleIr(p1.id, "draft_preview"),
    });

    // UPDATE triggers prevent moving timeline or render_job across projects
    assert.throws(
      () => db.prepare("UPDATE timelines SET project_id = ? WHERE id = ?").run(p2.id, tlA.id),
      /timeline project_id and run_mode must match spec_snapshot/
    );

    const jobA = repos.jobs.enqueueJob({
      id: "job-a",
      timelineId: tlA.id,
      outputDir: "jobs/job-a",
    });
    assert.throws(
      () => db.prepare("UPDATE render_jobs SET project_id = ? WHERE id = ?").run(p2.id, jobA.id),
      /render_job project_id, ir_hash, and run_mode must match timeline/
    );

    // Cross-timeline parent_job_id rejected
    const tlB = repos.timelines.saveTimeline({
      id: "tl-b",
      projectId: p2.id,
      specSnapshotId: specB.id,
      ir: makeSampleIr(p2.id, "draft_preview"),
    });
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO render_jobs (id, project_id, timeline_id, ir_hash, run_mode, status, attempt_number, parent_job_id, output_dir, created_at)
             VALUES ('job-bad-parent', ?, ?, ?, 'draft_preview', 'queued', 1, ?, 'jobs/bad', '2026-12-06T00:00:00Z')`
          )
          .run(p2.id, tlB.id, tlB.irHash, jobA.id),
      /parent_job_id must belong to same timeline and project/
    );

    // Invalid qc_checks receipt_id fails FK constraint
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO qc_checks (id, receipt_id, check_type, passed, severity, expected_value, actual_value)
             VALUES ('qc-orphan', 'missing-receipt', 'frame_count', 1, 'error', '90', '90')`
          )
          .run(),
      /FOREIGN KEY constraint failed/
    );
  } finally {
    db.close();
  }
});

test("6. Reopen preserves existing records across migrations, runs multi-file migrations in order, and rolls back partial failures", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-engine-mig-order-"));
  try {
    // Part A: Real schema preserves existing rows on reopen + rerun
    const dbFile = join(tempRoot, "persisted.sqlite");
    const m1 = new ManagedEngineDatabase({ dbPath: dbFile });
    runMigrations(m1.connection);
    const r1 = createEngineRepositories(m1.connection);
    const proj = r1.projects.createProject({
      id: "proj-persist",
      title: "Persisted Project",
      originKind: "standalone_spec",
      runMode: "draft_preview",
    });
    m1.close();

    const m2 = new ManagedEngineDatabase({ dbPath: dbFile });
    try {
      const rerun = runMigrations(m2.connection);
      assert.deepEqual(rerun.applied, []);
      assert.deepEqual(rerun.alreadyApplied, [
        "001_initial_engine_state.sql",
        "002_stage2_style_snapshots.sql",
        "003_stage2_hardening.sql",
        "004_stage3_render_artifacts.sql",
        "005_stage5_intelligence_and_brands.sql",
      ]);
      const reloaded = createEngineRepositories(m2.connection).projects.getProjectById(proj.id);
      assert.equal(reloaded?.title, "Persisted Project");
    } finally {
      m2.close();
    }

    // Part B: Ordered execution + atomic rollback on partial migration failure
    const customMigDir = join(tempRoot, "custom-migs");
    mkdirSync(customMigDir, { recursive: true });
    writeFileSync(
      join(customMigDir, "002_second.sql"),
      "INSERT INTO mig_items (id) VALUES ('from-002');",
      "utf8"
    );
    writeFileSync(
      join(customMigDir, "001_first.sql"),
      "CREATE TABLE mig_items (id TEXT PRIMARY KEY NOT NULL);",
      "utf8"
    );
    writeFileSync(
      join(customMigDir, "003_broken.sql"),
      "INSERT INTO mig_items (id) VALUES ('should-rollback'); INVALID SQL SYNTAX HERE;",
      "utf8"
    );

    const { db } = openEngineDatabase({ dbPath: join(tempRoot, "ordered.sqlite") });
    try {
      assert.throws(
        () => runMigrations(db, customMigDir),
        (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_MIGRATION_FAILED"
      );

      // 001 and 002 succeeded in order; 003 rolled back atomically without partial writes or tracking row
      const items = db.prepare("SELECT id FROM mig_items ORDER BY id").all() as Array<{ id: string }>;
      assert.deepEqual(
        items.map((x) => x.id),
        ["from-002"]
      );
      const versions = listAppliedMigrations(db).map((m) => m.version);
      assert.deepEqual(versions, ["001_first.sql", "002_second.sql"]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("7. Nested withTransaction SAVEPOINT rolls back failed inner unit cleanly without corrupting outer transaction", () => {
  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    withTransaction(db, () => {
      repos.projects.createProject({
        id: "proj-outer",
        title: "Outer Survivor",
        originKind: "standalone_spec",
        runMode: "draft_preview",
      });

      assert.throws(() => {
        withTransaction(db, () => {
          repos.projects.createProject({
            id: "proj-inner-fail",
            title: "Inner Rolled Back",
            originKind: "standalone_spec",
            runMode: "draft_preview",
          });
          throw new Error("Inner savepoint failure");
        });
      }, /Inner savepoint failure/);
    });

    assert.ok(repos.projects.getProjectById("proj-outer"));
    assert.equal(repos.projects.getProjectById("proj-inner-fail"), null);
  } finally {
    db.close();
  }
});
