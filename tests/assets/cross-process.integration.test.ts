import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  computeFileSha256,
  getBlobStorageRelpath,
  getProbeStorageRelpath,
  reconcileAssetStorage,
  resolveSafeContainedPath,
  verifyStoredAsset,
} from "../../src/assets/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";

const WORKER_SCRIPT = resolve(process.cwd(), "tests/assets/cross-process-worker.ts");

function spawnWorker(env: Record<string, string>): {
  child: ChildProcess;
  nextMessage: () => Promise<Record<string, unknown>>;
  waitExit: () => Promise<number | null>;
} {
  const child = spawn(process.execPath, ["--import", "tsx", WORKER_SCRIPT], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });

  const queue: Array<Record<string, unknown>> = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  let stderrBuf = "";

  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
  });

  child.on("message", (msg) => {
    const rec = msg as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) {
      waiter(rec);
    } else {
      queue.push(rec);
    }
  });

  const nextMessage = () =>
    new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const queued = queue.shift();
      if (queued) {
        resolvePromise(queued);
        return;
      }
      const onExit = (code: number | null) => {
        const idx = waiters.indexOf(resolveMsg);
        if (idx >= 0) waiters.splice(idx, 1);
        rejectPromise(
          new Error(`Worker exited early (code ${code}) before sending IPC message. stderr:\n${stderrBuf}`)
        );
      };
      const resolveMsg = (rec: Record<string, unknown>) => {
        child.off("exit", onExit);
        resolvePromise(rec);
      };
      waiters.push(resolveMsg);
      child.once("exit", onExit);
    });

  const waitExit = () =>
    new Promise<number | null>((resolvePromise) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolvePromise(child.exitCode);
        return;
      }
      child.once("exit", (code) => resolvePromise(code));
    });

  return { child, nextMessage, waitExit };
}

test("1. Real OS child processes ingest identical content concurrently with 1 DB row, 1 blob, valid probe, and deduplication", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-xproc-ingest-"));
  const dataDir = join(tempRoot, "engine-data");
  const srcA = join(tempRoot, "proc-a.wav");
  const srcB = join(tempRoot, "proc-b.wav");
  const fixture = resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav");
  copyFileSync(fixture, srcA);
  copyFileSync(fixture, srcB);

  const w1 = spawnWorker({
    WORKER_MODE: "ingest_barrier",
    WORKER_DATA_DIR: dataDir,
    WORKER_SOURCE_PATH: srcA,
  });
  const w2 = spawnWorker({
    WORKER_MODE: "ingest_barrier",
    WORKER_DATA_DIR: dataDir,
    WORKER_SOURCE_PATH: srcB,
  });

  try {
    const r1 = await w1.nextMessage();
    const r2 = await w2.nextMessage();
    assert.equal(r1.event, "ready");
    assert.equal(r2.event, "ready");
    assert.notEqual(r1.pid, r2.pid);

    // Start both OS processes simultaneously
    w1.child.send({ cmd: "start" });
    w2.child.send({ cmd: "start" });

    const [d1, d2] = await Promise.all([w1.nextMessage(), w2.nextMessage()]);
    const [e1, e2] = await Promise.all([w1.waitExit(), w2.waitExit()]);
    assert.equal(e1, 0);
    assert.equal(e2, 0);
    assert.equal(d1.event, "done");
    assert.equal(d2.event, "done");
    assert.equal(d1.sha256, d2.sha256);
    assert.equal(d1.assetId, d2.assetId);
    assert.equal(Number(Boolean(d1.deduplicated)) + Number(Boolean(d2.deduplicated)), 1);

    const { db } = openEngineDatabase({ dataDir });
    try {
      const repos = createEngineRepositories(db);
      const assets = repos.assets.listAssets();
      assert.equal(assets.length, 1);
      const verified = await verifyStoredAsset(repos.assets, { assetId: assets[0]!.id }, { dataDir, probeMedia: true });
      assert.equal(verified.status, "ok");

      const probePath = join(dataDir, getProbeStorageRelpath(assets[0]!.sha256));
      assert.equal(existsSync(probePath), true);
      assert.doesNotThrow(() => JSON.parse(readFileSync(probePath, "utf8")));
    } finally {
      db.close();
    }
  } finally {
    w1.child.kill();
    w2.child.kill();
    await Promise.all([w1.waitExit(), w2.waitExit()]);
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("2. Cross-process DB failure cleanup never deletes another process's committed blob", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-xproc-fail-"));
  const dataDir = join(tempRoot, "engine-data");
  const srcA = join(tempRoot, "winner.wav");
  const srcB = join(tempRoot, "loser.wav");
  copyFileSync(resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav"), srcA);
  copyFileSync(resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav"), srcB);

  const wWin = spawnWorker({
    WORKER_MODE: "ingest_barrier",
    WORKER_DATA_DIR: dataDir,
    WORKER_SOURCE_PATH: srcA,
  });
  const wFail = spawnWorker({
    WORKER_MODE: "fail_after_other_registers",
    WORKER_DATA_DIR: dataDir,
    WORKER_SOURCE_PATH: srcB,
  });

  try {
    const wWinReady = await wWin.nextMessage();
    assert.equal(wWinReady.event, "ready", JSON.stringify(wWinReady));
    const wFailReady = await wFail.nextMessage();
    assert.equal(wFailReady.event, "ready", JSON.stringify(wFailReady));

    wWin.child.send({ cmd: "start" });
    const winDone = await wWin.nextMessage();
    assert.equal(winDone.event, "done");
    assert.equal(await wWin.waitExit(), 0);

    // Second process runs after first succeeded and throws inside registerAsset
    wFail.child.send({ cmd: "start" });
    const failMsg = await wFail.nextMessage();
    assert.equal(failMsg.event, "expected_failure");
    assert.equal(failMsg.code, "ERR_DB_CONSTRAINT_VIOLATION");
    assert.equal(await wFail.waitExit(), 0);

    const { db } = openEngineDatabase({ dataDir });
    try {
      const repos = createEngineRepositories(db);
      const assetId = String(winDone.assetId);
      const check = await verifyStoredAsset(repos.assets, { assetId }, { dataDir, probeMedia: true });
      assert.equal(check.status, "ok");
    } finally {
      db.close();
    }
  } finally {
    wWin.child.kill();
    wFail.child.kill();
    await Promise.all([wWin.waitExit(), wFail.waitExit()]);
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("3. Active process lock cannot be stolen past time threshold; SIGKILL crash allows clean lock and lease recovery", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-xproc-crash-"));
  const dataDir = join(tempRoot, "engine-data");
  const src = join(tempRoot, "crash-src.wav");
  copyFileSync(resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav"), src);
  const { sha256 } = await computeFileSha256(src);

  const holder = spawnWorker({
    WORKER_MODE: "hold_lock_and_stage",
    WORKER_DATA_DIR: dataDir,
    WORKER_SOURCE_PATH: src,
    WORKER_SHA256: sha256,
    WORKER_STALE_LOCK_MS: "50",
    WORKER_LOCK_TIMEOUT_MS: "5000",
  });

  const contender = spawnWorker({
    WORKER_MODE: "attempt_lock_timeout",
    WORKER_DATA_DIR: dataDir,
    WORKER_SHA256: sha256,
    WORKER_STALE_LOCK_MS: "50",
    WORKER_LOCK_TIMEOUT_MS: "180",
  });

  let recoverer: ReturnType<typeof spawnWorker> | null = null;

  try {
    const heldMsg = await holder.nextMessage();
    assert.equal(heldMsg.event, "lock_held", JSON.stringify(heldMsg));
    const liveTmpPath = String(heldMsg.tmpPath);
    const liveBlobPath = String(heldMsg.unindexedBlob);

    const contenderReady = await contender.nextMessage();
    assert.equal(contenderReady.event, "ready", JSON.stringify(contenderReady));

    // Wait > staleLockAgeMs (50 ms) while holder is still ALIVE -> contender must time out, NOT steal!
    await new Promise((res) => setTimeout(res, 80));
    contender.child.send({ cmd: "start" });
    const contenderMsg = await contender.nextMessage();
    assert.equal(contenderMsg.event, "lock_timeout");
    assert.equal(contenderMsg.code, "ERR_ASSET_STORAGE_FAILED");
    assert.equal(await contender.waitExit(), 0);

    // Reconciliation while holder is alive must NOT delete its active staging file (even old mtime) or locked blob
    const { db } = openEngineDatabase({ dataDir });
    try {
      runMigrations(db);
      const repos = createEngineRepositories(db);
      const rLive = reconcileAssetStorage(repos.assets, {
        dataDir,
        staleTempMinAgeMs: 50,
        cleanupStaleTempFiles: true,
        deleteOrphanedBlobs: true,
        staleOrphanBlobMinAgeMs: 0,
      });
      assert.equal(rLive.skippedActiveTempFiles.includes(liveTmpPath), true);
      assert.equal(rLive.skippedInFlightBlobs.includes(liveBlobPath), true);
      assert.equal(existsSync(liveTmpPath), true);
      assert.equal(existsSync(liveBlobPath), true);
    } finally {
      db.close();
    }

    // Now simulate sudden process crash (SIGKILL) while holding lock + staging lease
    holder.child.kill("SIGKILL");
    await holder.waitExit();

    // New child process must safely recover the crashed PID's lock and adopt/ingest the asset
    recoverer = spawnWorker({
      WORKER_MODE: "ingest_barrier",
      WORKER_DATA_DIR: dataDir,
      WORKER_SOURCE_PATH: src,
      WORKER_STALE_LOCK_MS: "50",
      WORKER_LOCK_TIMEOUT_MS: "2000",
    });
    assert.equal((await recoverer.nextMessage()).event, "ready");
    recoverer.child.send({ cmd: "start" });
    const recoveredMsg = await recoverer.nextMessage();
    assert.equal(recoveredMsg.event, "done");
    assert.equal(recoveredMsg.sha256, sha256);
    assert.equal(await recoverer.waitExit(), 0);

    // Post-crash reconciliation now cleans up the crashed process's orphaned tmp & lease files
    const { db: db2 } = openEngineDatabase({ dataDir });
    try {
      const repos2 = createEngineRepositories(db2);
      const rAfterCrash = reconcileAssetStorage(repos2.assets, {
        dataDir,
        staleTempMinAgeMs: 50,
        cleanupStaleTempFiles: true,
      });
      assert.equal(rAfterCrash.deletedTempFiles.includes(liveTmpPath), true);
      assert.equal(existsSync(liveTmpPath), false);
      assert.equal(existsSync(`${liveTmpPath}.lease`), false);
    } finally {
      db2.close();
    }
  } finally {
    holder.child.kill();
    contender.child.kill();
    recoverer?.child.kill();
    await Promise.all([
      holder.waitExit(),
      contender.waitExit(),
      recoverer ? recoverer.waitExit() : Promise.resolve(null),
    ]);
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("4. Real OS filesystem symlink and junction escape verification (records actual OS capability)", (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-real-links-"));
  const dataDir = join(tempRoot, "engine-data");
  const outsideDir = join(tempRoot, "outside-dir");
  const outsideFile = join(tempRoot, "outside-file.txt");
  mkdirSync(join(dataDir, "assets", "blobs"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(outsideFile, "outside-secret", "utf8");

  const results: Array<{ kind: string; created: boolean; rejected: boolean; error?: string }> = [];

  try {
    // 1. Directory junction (Windows) or dir symlink
    const junctionPath = join(dataDir, "assets", "blobs", "11");
    try {
      symlinkSync(outsideDir, junctionPath, "junction");
      let rejected = false;
      assert.throws(
        () => resolveSafeContainedPath(dataDir, getBlobStorageRelpath("11" + "a".repeat(62))),
        (err: unknown) => {
          rejected = err instanceof EngineError && err.code === "ERR_ASSET_STORAGE_FAILED";
          return rejected;
        }
      );
      results.push({ kind: "junction", created: true, rejected });
    } catch (err) {
      results.push({ kind: "junction", created: false, rejected: false, error: String(err) });
    }

    // 2. Directory symlink
    const dirLinkPath = join(dataDir, "assets", "blobs", "22");
    try {
      symlinkSync(outsideDir, dirLinkPath, "dir");
      let rejected = false;
      assert.throws(
        () => resolveSafeContainedPath(dataDir, getBlobStorageRelpath("22" + "a".repeat(62))),
        (err: unknown) => {
          rejected = err instanceof EngineError && err.code === "ERR_ASSET_STORAGE_FAILED";
          return rejected;
        }
      );
      results.push({ kind: "dir_symlink", created: true, rejected });
    } catch (err) {
      results.push({ kind: "dir_symlink", created: false, rejected: false, error: String(err) });
    }

    // 3. File symlink
    mkdirSync(join(dataDir, "assets", "blobs", "33"), { recursive: true });
    const fileSha = "33" + "a".repeat(62);
    const fileLinkPath = join(dataDir, getBlobStorageRelpath(fileSha));
    try {
      symlinkSync(outsideFile, fileLinkPath, "file");
      let rejected = false;
      assert.throws(
        () => resolveSafeContainedPath(dataDir, getBlobStorageRelpath(fileSha)),
        (err: unknown) => {
          rejected = err instanceof EngineError && err.code === "ERR_ASSET_STORAGE_FAILED";
          return rejected;
        }
      );
      results.push({ kind: "file_symlink", created: true, rejected });
    } catch (err) {
      results.push({ kind: "file_symlink", created: false, rejected: false, error: String(err) });
    }

    t.diagnostic(`OS link test capability matrix: ${JSON.stringify(results)}`);
    for (const item of results) {
      if (item.created) {
        assert.equal(item.rejected, true, `${item.kind} was created on OS and must be rejected`);
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
