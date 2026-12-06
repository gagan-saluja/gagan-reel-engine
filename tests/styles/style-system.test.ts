import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { compileAndPersistTimeline } from "../../src/compiler/index.js";
import type { EngineProjectSpecV1 } from "../../src/contracts/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  createEngineRepositories,
  listAppliedMigrations,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";
import {
  CLEAN_TECH_DARK_STYLE,
  listBuiltInStylePacks,
  resolveAndPersistStylePack,
  resolveStylePack,
} from "../../src/styles/index.js";

test("1. Built-in StylePacks validate cleanly and represent distinct visual directions", () => {
  const packs = listBuiltInStylePacks();
  assert.equal(packs.length, 3);
  const ids = packs.map((p) => p.id).sort();
  assert.deepEqual(ids, ["clean-tech-dark", "editorial-paper-light", "high-contrast-creator"]);
});

test("2. Rejects unknown style packs, invalid colors, unsafe CSS fonts, and impossible safe-area overrides", () => {
  assert.throws(
    () => resolveStylePack({ stylePackId: "non-existent-style" }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_STYLE_PACK_NOT_FOUND"
  );

  assert.throws(
    () =>
      resolveStylePack({
        stylePackId: "clean-tech-dark",
        overrides: { colors: { accent: "not-a-hex" } },
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_INVALID_STYLE_PACK"
  );

  assert.throws(
    () =>
      resolveStylePack({
        stylePackId: "clean-tech-dark",
        overrides: {
          typography: { headingFontFamily: "Inter; body { background: url(javascript:1); }" },
        },
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_INVALID_STYLE_PACK"
  );

  // Horizontal safe-area margins exceeding composition width (1080)
  assert.throws(
    () =>
      resolveStylePack({
        stylePackId: "clean-tech-dark",
        overrides: { safeArea: { leftPx: 600, rightPx: 500 } },
        expectedComposition: { width: 1080, height: 1920 },
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_INVALID_STYLE_PACK"
  );
});

test("3. Style resolution deterministically applies overrides, preserves sceneDefaults vs overrides, and hashes stably", () => {
  const r1 = resolveStylePack({
    stylePackId: "clean-tech-dark",
    overrides: {
      colors: { accent: "#22D3EE", background: "#090D16" },
      captions: { maxWordsPerLine: 3 },
    },
  });

  const r2 = resolveStylePack({
    stylePackId: "clean-tech-dark",
    overrides: {
      captions: { maxWordsPerLine: 3 },
      colors: { background: "#090D16", accent: "#22D3EE" },
    },
  });

  assert.equal(r1.snapshot.styleHash, r2.snapshot.styleHash);
  assert.equal(r1.snapshot.resolved.colors.accent, "#22D3EE");
  assert.equal(r1.snapshot.resolved.colors.surface, CLEAN_TECH_DARK_STYLE.colors.surface);
  assert.equal(r1.snapshot.resolved.captions.maxWordsPerLine, 3);

  const different = resolveStylePack({ stylePackId: "editorial-paper-light" });
  assert.notEqual(r1.snapshot.styleHash, different.snapshot.styleHash);
});

test("4. Migration 002 upgrades a Stage 1.3 database while preserving existing projects/timelines and deduplicates style_snapshots", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-style-mig-"));
  const only001Dir = join(tempRoot, "stage13-migs");

  try {
    // Copy only 001_initial_engine_state.sql into an isolated migration folder to simulate pre-Stage-2 DB
    mkdirSync(only001Dir, { recursive: true });
    copyFileSync(
      resolve(process.cwd(), "src/db/migrations/001_initial_engine_state.sql"),
      join(only001Dir, "001_initial_engine_state.sql")
    );

    const { db } = openEngineDatabase({ dbPath: join(tempRoot, "upgrade.sqlite") });
    try {
      const m1 = runMigrations(db, only001Dir);
      assert.deepEqual(m1.applied, ["001_initial_engine_state.sql"]);
      const repos = createEngineRepositories(db);
      const proj = repos.projects.createProject({
        id: "proj-pre-stage2",
        title: "Legacy Stage 1.3 Project",
        originKind: "standalone_spec",
        runMode: "draft_preview",
      });

      // Now run full production migrations directory (applies 002+ on top cleanly!)
      const m2 = runMigrations(db);
      assert.deepEqual(m2.applied, [
        "002_stage2_style_snapshots.sql",
        "003_stage2_hardening.sql",
        "004_stage3_render_artifacts.sql",
        "005_stage5_intelligence_and_brands.sql",
      ]);
      assert.deepEqual(m2.alreadyApplied, ["001_initial_engine_state.sql"]);
      assert.equal(listAppliedMigrations(db).length, 5);

      // Existing Stage 1.3 record survives intact
      assert.equal(repos.projects.getProjectById(proj.id)?.title, "Legacy Stage 1.3 Project");

      // Style snapshots deduplicate by deterministic styleHash
      const s1 = resolveAndPersistStylePack(repos.styles, {
        stylePackId: "clean-tech-dark",
        overrides: { colors: { accent: "#10B981" } },
      });
      const s2 = resolveAndPersistStylePack(repos.styles, {
        stylePackId: "clean-tech-dark",
        overrides: { colors: { accent: "#10B981" } },
      });
      assert.equal(s1.persisted.id, s2.persisted.id);
      assert.equal(s1.persisted.styleHash, s2.snapshot.styleHash);
      assert.equal(repos.styles.listStyleSnapshots().length, 1);
    } finally {
      db.close();
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("5. Deep sceneDefaults merge, hash verification, SQL immutability, timeline trigger integrity, and atomic rollback", () => {
  // Deep sceneDefaults merge preserves non-overridden fields and keeps base preset untouched
  const baseBefore = JSON.stringify(CLEAN_TECH_DARK_STYLE);
  const resolved = resolveStylePack({
    stylePackId: "clean-tech-dark",
    overrides: {
      sceneDefaults: {
        "metric-highlight": { accentOverride: "#22D3EE" },
        "cta-endcard": { emphasisTreatment: "glow" },
      },
    },
  });
  assert.equal(resolved.snapshot.resolved.sceneDefaults["metric-highlight"]?.accentOverride, "#22D3EE");
  assert.equal(
    resolved.snapshot.resolved.sceneDefaults["metric-highlight"]?.emphasisTreatment,
    "solid_fill"
  );
  assert.equal(resolved.snapshot.resolved.sceneDefaults["cta-endcard"]?.emphasisTreatment, "glow");
  assert.equal(JSON.stringify(CLEAN_TECH_DARK_STYLE), baseBefore);

  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    // Tampered styleHash rejected before persistence
    assert.throws(
      () =>
        repos.styles.saveOrGetStyleSnapshot({
          basePack: resolved.basePack,
          snapshot: {
            ...resolved.snapshot,
            styleHash: "f".repeat(64),
          },
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_INVALID_STYLE_PACK"
    );

    const savedSnap = repos.styles.saveOrGetStyleSnapshot({
      basePack: resolved.basePack,
      snapshot: resolved.snapshot,
    });

    // SQL-level UPDATE on style_snapshots rejected cleanly by trg_style_snapshots_no_update
    assert.throws(
      () => db.prepare("UPDATE style_snapshots SET resolved_style_json = ? WHERE id = ?").run("{}", savedSnap.id),
      /immutable/i
    );

    const proj = repos.projects.createProject({
      id: "proj-style-atomic",
      title: "Style Transaction Audit",
      originKind: "standalone_spec",
      runMode: "draft_preview",
    });

    // Failed compileAndPersistTimeline (both compile error and DB constraint error) rolls back atomically
    const invalidSpec: EngineProjectSpecV1 = {
      schemaVersion: "engine-project-spec.v1",
      projectId: proj.id,
      runMode: "draft_preview",
      origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
      output: {
        productionProfileId: "reel-vertical-1080x1920-30fps",
        stylePackId: "clean-tech-dark",
        language: "en",
      },
      resolvedAssets: {},
      narration: {
        mode: "audio_with_asr",
        audioAssetId: "missing-vo",
        externalTimingAssetId: null,
        trimStartMs: 0,
        trimEndMs: null,
        scriptSections: [],
      },
      segments: [],
      sceneDirectives: [
        {
          directiveId: "d1",
          sourceSegmentIds: ["s1"],
          sceneType: "hook-kinetic-title",
          timingAnchor: { kind: "explicit_ms", durationMs: 1000 },
          transitionAfter: null,
          props: { headline: "Hello" },
        },
      ],
      audioMix: { bgm: null, sfx: [] },
      captions: { enabled: false, mode: "off", maxWordsPerLine: 4, maxLinesPerCue: 2 },
    };

    const countBefore = repos.styles.listStyleSnapshots().length;
    assert.throws(() =>
      compileAndPersistTimeline({
        db,
        styleRepo: repos.styles,
        timelineRepo: repos.timelines,
        projectId: proj.id,
        specSnapshotId: "missing-spec",
        compileInput: {
          spec: invalidSpec,
          styleOverrides: { colors: { accent: "#EC4899" } },
        },
      })
    );
    assert.equal(repos.styles.listStyleSnapshots().length, countBefore);

    // Valid compilation + DB FK failure (nonexistent specSnapshotId) must roll back newly inserted style snapshot!
    const validNoNarrationSpec: EngineProjectSpecV1 = {
      ...invalidSpec,
      narration: {
        mode: "no_narration",
        audioAssetId: null,
        externalTimingAssetId: null,
        trimStartMs: 0,
        trimEndMs: null,
        scriptSections: [],
      },
      segments: [
        {
          segmentId: "s1",
          order: 0,
          mode: "text_card",
          scriptSectionKey: null,
          narrationText: null,
          visualDirection: null,
          onScreenText: null,
          estimatedDurationMs: 1000,
          assetRefs: [],
        },
      ],
    };

    assert.throws(() =>
      compileAndPersistTimeline({
        db,
        styleRepo: repos.styles,
        timelineRepo: repos.timelines,
        projectId: proj.id,
        specSnapshotId: "nonexistent-spec-id",
        compileInput: {
          spec: validNoNarrationSpec,
          styleOverrides: { colors: { accent: "#8B5CF6" } },
        },
      })
    );
    assert.equal(repos.styles.listStyleSnapshots().length, countBefore);

    // Succeeds atomically with valid specSnapshotId and enforces style_hash non-null trigger
    const snap = repos.projects.createSpecSnapshot({ projectId: proj.id, spec: validNoNarrationSpec });
    const persisted = compileAndPersistTimeline({
      db,
      styleRepo: repos.styles,
      timelineRepo: repos.timelines,
      projectId: proj.id,
      specSnapshotId: snap.id,
      compileInput: {
        spec: validNoNarrationSpec,
        styleOverrides: { colors: { accent: "#8B5CF6" } },
      },
    });
    assert.equal(repos.styles.listStyleSnapshots().length, countBefore + 1);

    assert.throws(() =>
      db
        .prepare("UPDATE timelines SET style_hash = NULL WHERE id = ?")
        .run(persisted.persistedTimeline.id)
    );
    assert.throws(() =>
      db
        .prepare("UPDATE timelines SET style_hash = ? WHERE id = ?")
        .run("0".repeat(64), persisted.persistedTimeline.id)
    );
    assert.throws(() =>
      db.prepare("DELETE FROM style_snapshots WHERE id = ?").run(persisted.styleSnapshotId)
    );
  } finally {
    db.close();
  }
});
