import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  assertNoSymlinksInsideRoot,
  computeFileSha256,
  defaultStreamCopyWithHash,
  getAssetStorageDirectories,
  getBlobStorageRelpath,
  getProbeStorageRelpath,
  ingestLocalAsset,
  reconcileAssetStorage,
  resolveSafeContainedPath,
  verifyStoredAsset,
  withContentHashLock,
} from "../../src/assets/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";

function createBarrier() {
  let release!: () => void;
  const promise = new Promise<void>((res) => {
    release = res;
  });
  return { promise, release };
}

test("1. Concurrent identical ingestion serializes placement cleanly with single blob, single DB row, and intact probe", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-conc-identical-"));
  const dataDir = join(tempRoot, "engine-data");
  const srcA = join(tempRoot, "vo-alpha.wav");
  const srcB = join(tempRoot, "vo-beta.wav");
  const fixture = resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav");
  copyFileSync(fixture, srcA);
  copyFileSync(fixture, srcB);

  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    const [resA, resB] = await Promise.all([
      ingestLocalAsset(repos.assets, { dataDir, sourcePath: srcA }),
      ingestLocalAsset(repos.assets, { dataDir, sourcePath: srcB }),
    ]);

    assert.equal(resA.asset.sha256, resB.asset.sha256);
    assert.equal(resA.asset.id, resB.asset.id);
    assert.equal(Number(resA.deduplicated) + Number(resB.deduplicated), 1);
    assert.equal(repos.assets.listAssets().length, 1);

    const probePath = join(dataDir, getProbeStorageRelpath(resA.asset.sha256));
    assert.equal(existsSync(probePath), true);
    assert.doesNotThrow(() => JSON.parse(readFileSync(probePath, "utf8")));
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("2. Concurrent failure: losing or failing registration never deletes a blob committed by another operation", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-conc-fail-preserve-"));
  const dataDir = join(tempRoot, "engine-data");
  const srcA = join(tempRoot, "a.wav");
  const srcB = join(tempRoot, "b.wav");
  const fixture = resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav");
  copyFileSync(fixture, srcA);
  copyFileSync(fixture, srcB);

  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    // Worker B enters copy cleanly, waits until Worker A succeeds, then B's repo proxy
    // simulates an anomalous post-placement failure after DB already holds A's record.
    const workerACompleted = createBarrier();
    const probePathTarget = join(dataDir, getProbeStorageRelpath((await computeFileSha256(fixture)).sha256));

    const failingSideProxy = {
      getAssetBySha256: (sha: string) => {
        // Pretend row missing during initial check to force Step 9 attempt while A already inserted
        if (!workerACompletedDone) return null;
        return repos.assets.getAssetBySha256(sha);
      },
      registerAsset: () => {
        workerACompletedDone = true;
        throw new EngineError({
          code: "ERR_DB_CONSTRAINT_VIOLATION",
          category: "database",
          stage: "db",
          retryable: false,
          message: "Simulated race DB error",
        });
      },
    } as unknown as typeof repos.assets;
    let workerACompletedDone = false;

    const pA = ingestLocalAsset(repos.assets, { dataDir, sourcePath: srcA }).then((r) => {
      workerACompleted.release();
      return r;
    });

    const pB = ingestLocalAsset(failingSideProxy, {
      dataDir,
      sourcePath: srcB,
      copyWithHashImpl: async (s, d) => {
        const res = await defaultStreamCopyWithHash(s, d);
        await workerACompleted.promise;
        return res;
      },
    });

    const winner = await pA;
    await assert.rejects(
      () => pB,
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_CONSTRAINT_VIOLATION"
    );

    // Winner's blob and probe JSON MUST still exist and pass verification
    assert.equal(existsSync(winner.storageAbsPath), true);
    assert.equal(existsSync(probePathTarget), true);
    assert.equal(
      (await verifyStoredAsset(repos.assets, { assetId: winner.asset.id }, { dataDir })).status,
      "ok"
    );
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("3. Active long-running temp file exceeding staleTempMinAgeMs is protected during concurrent reconciliation", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-conc-reconcile-"));
  const dataDir = join(tempRoot, "engine-data");
  const src = join(tempRoot, "long-ingest.wav");
  copyFileSync(resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav"), src);

  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);
    const dirs = getAssetStorageDirectories({ dataDir });

    const stagedReached = createBarrier();
    const allowFinish = createBarrier();
    let capturedTmpPath = "";

    // Abandoned old temp file with no active lease MUST still be deleted
    mkdirSync(dirs.tmpDir, { recursive: true });
    const abandonedTmp = join(dirs.tmpDir, "ingest-abandoned.tmp");
    writeFileSync(abandonedTmp, "abandoned");
    const pastSec = (Date.now() - 2 * 60 * 60_000) / 1000;
    utimesSync(abandonedTmp, pastSec, pastSec);

    const activeIngest = ingestLocalAsset(repos.assets, {
      dataDir,
      sourcePath: src,
      copyWithHashImpl: async (s, d) => {
        const out = await defaultStreamCopyWithHash(s, d);
        capturedTmpPath = d;
        // Backdate the active temp file's mtime far past staleTempMinAgeMs!
        utimesSync(d, pastSec, pastSec);
        stagedReached.release();
        await allowFinish.promise;
        return out;
      },
    });

    await stagedReached.promise;
    assert.equal(existsSync(capturedTmpPath), true);

    // Run reconciliation while ingestion is paused mid-flight
    const report = reconcileAssetStorage(repos.assets, {
      dataDir,
      staleTempMinAgeMs: 60_000,
      cleanupStaleTempFiles: true,
    });
    assert.deepEqual(report.deletedTempFiles, [abandonedTmp]);
    assert.equal(report.skippedActiveTempFiles.includes(capturedTmpPath), true);
    assert.equal(existsSync(capturedTmpPath), true);

    // Also hold a content-hash lock over an unindexed blob and confirm reconcile skips deleting it
    const lockedSha = "d".repeat(64);
    const lockedBlobPath = join(dataDir, getBlobStorageRelpath(lockedSha));
    mkdirSync(dirname(lockedBlobPath), { recursive: true });
    writeFileSync(lockedBlobPath, "in-flight-placement");
    await withContentHashLock(dirs, lockedSha, async () => {
      const rLocked = reconcileAssetStorage(repos.assets, {
        dataDir,
        deleteOrphanedBlobs: true,
        staleOrphanBlobMinAgeMs: 0,
      });
      assert.equal(rLocked.skippedInFlightBlobs.includes(lockedBlobPath), true);
      assert.equal(existsSync(lockedBlobPath), true);
    });

    // Release active ingest and verify it completes cleanly and repeatedly re-reconciling is idempotent
    allowFinish.release();
    const result = await activeIngest;
    assert.equal((await verifyStoredAsset(repos.assets, { assetId: result.asset.id }, { dataDir })).status, "ok");

    const rep1 = reconcileAssetStorage(repos.assets, { dataDir, cleanupStaleTempFiles: true });
    const rep2 = reconcileAssetStorage(repos.assets, { dataDir, cleanupStaleTempFiles: true });
    assert.equal(rep1.totalDbAssets, 1);
    assert.equal(rep2.totalDbAssets, 1);
    assert.equal(rep2.deletedTempFiles.length, 0);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("4. Concurrent orphan adoption succeeds cleanly without duplicate DB rows or file corruption", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-conc-orphan-"));
  const dataDir = join(tempRoot, "engine-data");
  const srcA = join(tempRoot, "orphan-a.txt");
  const srcB = join(tempRoot, "orphan-b.txt");
  writeFileSync(srcA, "shared orphan content", "utf8");
  writeFileSync(srcB, "shared orphan content", "utf8");

  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);
    const { sha256 } = await computeFileSha256(srcA);
    const preExistingBlob = join(dataDir, getBlobStorageRelpath(sha256));
    mkdirSync(dirname(preExistingBlob), { recursive: true });
    writeFileSync(preExistingBlob, "shared orphan content", "utf8");

    const [a, b] = await Promise.all([
      ingestLocalAsset(repos.assets, { dataDir, sourcePath: srcA }),
      ingestLocalAsset(repos.assets, { dataDir, sourcePath: srcB }),
    ]);

    assert.equal(a.asset.id, b.asset.id);
    assert.equal(Number(a.repairedMissingDbFromValidBlob) + Number(b.repairedMissingDbFromValidBlob), 1);
    assert.equal(Number(a.deduplicated) + Number(b.deduplicated), 1);
    assert.equal(repos.assets.listAssets().length, 1);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("5. Managed storage rejects symlinks or junctions pointing inside/outside root", (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-symlink-safe-"));
  const dataDir = join(tempRoot, "engine-data");
  const outsideDir = join(tempRoot, "outside-secret");
  mkdirSync(join(dataDir, "assets", "blobs"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const linkDir = join(dataDir, "assets", "blobs", "ab");
  const escapedSha = "ab" + "c".repeat(62);
  const targetBlob = resolve(dataDir, getBlobStorageRelpath(escapedSha));

  let osSymlinkCreated = false;
  try {
    symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    osSymlinkCreated = true;
  } catch (err) {
    // Windows sandbox / non-elevated environment may return EPERM on symlink/junction creation;
    // keep deterministic verification active via assertNoSymlinksInsideRoot FS probe below.
    t.diagnostic(`OS symlink creation skipped (${String(err)}); verifying symlink & realpath escape guards directly.`);
  }

  try {
    if (osSymlinkCreated) {
      assert.throws(
        () => resolveSafeContainedPath(dataDir, getBlobStorageRelpath(escapedSha)),
        (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_STORAGE_FAILED"
      );
    }

    // Deterministic verification of both isSymbolicLink() and realpathSync() escape guards
    assert.throws(
      () =>
        assertNoSymlinksInsideRoot(dataDir, targetBlob, {
          existsSync: () => true,
          lstatSync: (p) => ({ isSymbolicLink: () => resolve(p) === resolve(linkDir) }),
          realpathSync: (p) => resolve(p),
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_STORAGE_FAILED"
    );

    assert.throws(
      () =>
        assertNoSymlinksInsideRoot(dataDir, targetBlob, {
          existsSync: () => true,
          lstatSync: () => ({ isSymbolicLink: () => false }),
          realpathSync: (p) =>
            resolve(p) === resolve(dataDir) ? resolve(dataDir) : resolve(outsideDir),
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_STORAGE_FAILED"
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
