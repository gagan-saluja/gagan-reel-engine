import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  getAssetStorageDirectories,
  getBlobStorageRelpath,
  ingestLocalAsset,
  registerActiveStagingFile,
  withContentHashLock,
} from "../../src/assets/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";

function sendMsg(msg: Record<string, unknown>): void {
  if (typeof process.send === "function") {
    process.send(msg);
  }
}

function waitForCommand(expectedCmd: string): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise) => {
    const handler = (msg: unknown) => {
      if (typeof msg === "object" && msg !== null && (msg as { cmd?: string }).cmd === expectedCmd) {
        process.off("message", handler);
        resolvePromise(msg as Record<string, unknown>);
      }
    };
    process.on("message", handler);
  });
}

async function main(): Promise<void> {
  const mode = process.env.WORKER_MODE ?? "ingest_barrier";
  const dataDir = process.env.WORKER_DATA_DIR!;
  const sourcePath = process.env.WORKER_SOURCE_PATH ?? "";
  const sha256 = process.env.WORKER_SHA256 ?? "";
  const staleLockAgeMs = Number(process.env.WORKER_STALE_LOCK_MS ?? "60000");
  const lockWaitTimeoutMs = Number(process.env.WORKER_LOCK_TIMEOUT_MS ?? "15000");

  const { db } = openEngineDatabase({ dataDir });
  runMigrations(db);
  const repos = createEngineRepositories(db);
  const dirs = getAssetStorageDirectories({ dataDir });

  try {
    if (mode === "ingest_barrier") {
      sendMsg({ event: "ready", pid: process.pid });
      await waitForCommand("start");
      const res = await ingestLocalAsset(repos.assets, {
        dataDir,
        sourcePath,
        lockOptions: { staleLockAgeMs, lockWaitTimeoutMs },
      });
      sendMsg({
        event: "done",
        assetId: res.asset.id,
        sha256: res.asset.sha256,
        deduplicated: res.deduplicated,
        repairedMissingDbFromValidBlob: res.repairedMissingDbFromValidBlob,
        storageRelpath: res.asset.storageRelpath,
      });
      return;
    }

    if (mode === "fail_after_other_registers") {
      sendMsg({ event: "ready", pid: process.pid });
      await waitForCommand("start");

      let sawRegisterFailure = false;
      const proxyRepo = {
        getAssetBySha256: (h: string) => {
          // Pretend DB didn't have it on initial check so registerAsset executes
          if (!sawRegisterFailure) return null;
          return repos.assets.getAssetBySha256(h);
        },
        registerAsset: () => {
          sawRegisterFailure = true;
          throw new EngineError({
            code: "ERR_DB_CONSTRAINT_VIOLATION",
            category: "database",
            stage: "db",
            retryable: false,
            message: "Simulated child process DB registration failure",
          });
        },
      } as unknown as typeof repos.assets;

      try {
        await ingestLocalAsset(proxyRepo, {
          dataDir,
          sourcePath,
          lockOptions: { staleLockAgeMs, lockWaitTimeoutMs },
        });
        sendMsg({ event: "unexpected_success" });
      } catch (err) {
        const code = err instanceof EngineError ? err.code : "UNKNOWN";
        sendMsg({ event: "expected_failure", code, message: String(err) });
      }
      return;
    }

    if (mode === "hold_lock_and_stage") {
      const tmpPath = resolve(dirs.tmpDir, `ingest-live-${randomUUID()}.tmp`);
      mkdirSync(dirs.tmpDir, { recursive: true });
      const releaseLease = registerActiveStagingFile(tmpPath);
      writeFileSync(tmpPath, "active-process-staging", "utf8");
      const pastSec = (Date.now() - 2 * 60 * 60_000) / 1000;
      utimesSync(tmpPath, pastSec, pastSec);

      const unindexedBlob = join(dataDir, getBlobStorageRelpath(sha256));
      mkdirSync(dirname(unindexedBlob), { recursive: true });
      if (sourcePath) {
        copyFileSync(sourcePath, unindexedBlob);
      } else {
        writeFileSync(unindexedBlob, "live-in-flight-blob", "utf8");
      }

      await withContentHashLock(
        dirs,
        sha256,
        async () => {
          sendMsg({ event: "lock_held", pid: process.pid, tmpPath, unindexedBlob });
          await waitForCommand("release");
        },
        { staleLockAgeMs, lockWaitTimeoutMs }
      );
      releaseLease();
      sendMsg({ event: "released" });
      return;
    }

    if (mode === "attempt_lock_timeout") {
      sendMsg({ event: "ready", pid: process.pid });
      await waitForCommand("start");
      try {
        await withContentHashLock(
          dirs,
          sha256,
          async () => {
            sendMsg({ event: "lock_acquired_unexpectedly", pid: process.pid });
          },
          { staleLockAgeMs, lockWaitTimeoutMs, pollIntervalMs: 10 }
        );
      } catch (err) {
        const code = err instanceof EngineError ? err.code : "UNKNOWN";
        sendMsg({ event: "lock_timeout", code, message: String(err) });
      }
      return;
    }

    throw new Error(`Unknown WORKER_MODE: ${mode}`);
  } finally {
    db.close();
  }
}

main().catch((err) => {
  sendMsg({ event: "fatal", message: err instanceof Error ? err.stack ?? err.message : String(err) });
  process.exitCode = 1;
});
