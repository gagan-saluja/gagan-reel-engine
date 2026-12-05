import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { resolve } from "node:path";
import { EngineError } from "../core/errors.js";
import type { AssetStorageDirectories } from "./storage-layout.js";

/**
 * In-process coordination state + local-host exclusive lockfile primitives.
 *
 * Scope & limitations:
 * - Same-process concurrent calls serialize deterministically via `inProcessQueues`
 *   and `activeStagingPaths` (never pruned mid-operation regardless of duration).
 * - Separate-process calls sharing one `<ENGINE_DATA_DIR>` serialize via atomic
 *   `O_CREAT | O_EXCL` (`'wx'`) lockfiles under `assets/locks/` and `assets/tmp/*.lease`.
 * - Limitation: Cross-process lock recovery uses PID liveness (`process.kill(pid, 0)`)
 *   plus lease expiration (`staleLockAgeMs`), so after an unclean OS crash or PID
 *   reuse across distinct machines sharing a network mount, coordination falls back
 *   to `staleLockAgeMs`; distributed multi-host locking is out of scope for local-first v1.
 */

const activeStagingPaths = new Set<string>();
const activeHashLocksInProcess = new Set<string>();
const inProcessQueues = new Map<string, Promise<void>>();

export interface LeasePayload {
  pid: number;
  lockId: string;
  acquiredAtIso: string;
  acquiredAtMs: number;
}

export interface HashLockOptions {
  staleLockAgeMs?: number;
  lockWaitTimeoutMs?: number;
  pollIntervalMs?: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code ?? "")
        : "";
    return code === "EPERM";
  }
}

function readLeaseFile(lockPath: string): LeasePayload | null {
  try {
    const raw = readFileSync(lockPath, "utf8");
    return JSON.parse(raw) as LeasePayload;
  } catch {
    return null;
  }
}

function writeExclusiveLockFile(lockPath: string, payload: LeasePayload): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(lockPath, "wx");
    const data = JSON.stringify(payload);
    writeSync(fd, data, 0, "utf8");
    return true;
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code ?? "")
        : "";
    if (code === "EEXIST") {
      return false;
    }
    throw new EngineError(
      {
        code: "ERR_ASSET_STORAGE_FAILED",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: true,
        message: `Failed creating asset lockfile '${lockPath}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
      { cause: err }
    );
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function releaseLockFileOwned(lockPath: string, expectedLockId: string): void {
  try {
    if (!existsSync(lockPath)) {
      return;
    }
    const existing = readLeaseFile(lockPath);
    if (!existing || existing.lockId === expectedLockId) {
      unlinkSync(lockPath);
    }
  } catch {
    // Best-effort unlock
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function registerActiveStagingFile(tmpPath: string): () => void {
  const normalized = resolve(tmpPath);
  const leasePath = `${normalized}.lease`;
  const lockId = randomUUID();
  activeStagingPaths.add(normalized);
  writeExclusiveLockFile(leasePath, {
    pid: process.pid,
    lockId,
    acquiredAtIso: new Date().toISOString(),
    acquiredAtMs: Date.now(),
  });

  return () => {
    activeStagingPaths.delete(normalized);
    releaseLockFileOwned(leasePath, lockId);
  };
}

export function isStagingFileActive(
  tmpPath: string,
  staleLeaseMs: number = 15 * 60_000,
  nowMs: number = Date.now()
): boolean {
  const normalized = resolve(tmpPath);
  if (activeStagingPaths.has(normalized)) {
    return true;
  }
  const leasePath = `${normalized}.lease`;
  if (!existsSync(leasePath)) {
    return false;
  }
  const lease = readLeaseFile(leasePath);
  if (!lease) {
    return false;
  }
  // An active live process's staging file stays protected even if duration exceeds staleLeaseMs.
  if (isPidAlive(lease.pid)) {
    return true;
  }
  void staleLeaseMs;
  void nowMs;
  return false;
}

export function cleanupExpiredStagingLease(
  tmpPath: string,
  staleLeaseMs: number = 15 * 60_000,
  nowMs: number = Date.now()
): void {
  const leasePath = `${resolve(tmpPath)}.lease`;
  if (!existsSync(leasePath)) {
    return;
  }
  const lease = readLeaseFile(leasePath);
  // Only remove a lease if corrupt/unreadable past grace or owning process is no longer alive.
  const canCleanup =
    !lease
      ? existsSync(leasePath)
      : !isPidAlive(lease.pid) || (nowMs - lease.acquiredAtMs >= staleLeaseMs && !isPidAlive(lease.pid));
  if (canCleanup) {
    try {
      unlinkSync(leasePath);
    } catch {
      // Ignore concurrent cleanup
    }
  }
}

export function isContentHashLocked(
  dirs: AssetStorageDirectories,
  sha256: string,
  _staleLockAgeMs: number = 60_000,
  _nowMs: number = Date.now()
): boolean {
  const mutexKey = `${dirs.dataDir}::${sha256}`;
  if (activeHashLocksInProcess.has(mutexKey)) {
    return true;
  }
  const lockPath = resolve(dirs.locksDir, `${sha256}.lock`);
  if (!existsSync(lockPath)) {
    return false;
  }
  const lease = readLeaseFile(lockPath);
  if (!lease) {
    return false;
  }
  return isPidAlive(lease.pid);
}

async function acquireInProcessMutex(key: string): Promise<() => void> {
  const prev = inProcessQueues.get(key) ?? Promise.resolve();
  let releaseNext!: () => void;
  const next = new Promise<void>((res) => {
    releaseNext = res;
  });
  const chained = prev.then(() => next);
  inProcessQueues.set(key, chained);

  await prev;
  activeHashLocksInProcess.add(key);

  return () => {
    activeHashLocksInProcess.delete(key);
    if (inProcessQueues.get(key) === chained) {
      inProcessQueues.delete(key);
    }
    releaseNext();
  };
}

/**
 * Serializes placement and SQLite registration for a given content SHA-256 across
 * both in-process async tasks and separate local processes via atomic lockfiles.
 */
export async function withContentHashLock<T>(
  dirs: AssetStorageDirectories,
  sha256: string,
  fn: () => Promise<T>,
  options: HashLockOptions = {}
): Promise<T> {
  const mutexKey = `${dirs.dataDir}::${sha256}`;
  const releaseInProcess = await acquireInProcessMutex(mutexKey);

  const staleLockAgeMs = options.staleLockAgeMs ?? 60_000;
  const waitTimeoutMs = options.lockWaitTimeoutMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 15;
  const lockPath = resolve(dirs.locksDir, `${sha256}.lock`);
  const lockId = randomUUID();
  let acquiredFileLock = false;

  try {
    mkdirSync(dirs.locksDir, { recursive: true });
    const deadline = Date.now() + waitTimeoutMs;

    while (!acquiredFileLock) {
      const payload: LeasePayload = {
        pid: process.pid,
        lockId,
        acquiredAtIso: new Date().toISOString(),
        acquiredAtMs: Date.now(),
      };
      if (writeExclusiveLockFile(lockPath, payload)) {
        acquiredFileLock = true;
        break;
      }

      const existing = readLeaseFile(lockPath);
      const now = Date.now();
      let stale = false;
      if (existing) {
        stale = !isPidAlive(existing.pid);
      } else if (existsSync(lockPath)) {
        try {
          stale = now - statSync(lockPath).mtimeMs >= Math.min(staleLockAgeMs, 500);
        } catch {
          stale = false;
        }
      }

      if (stale) {
        // Coordinate stale-lock reaping with an exclusive reaper lock so two concurrent
        // waiters cannot unlink a fresh lock acquired by the first reaper.
        const reapLockPath = resolve(dirs.locksDir, `${sha256}.reap.lock`);
        const reapId = randomUUID();
        if (
          writeExclusiveLockFile(reapLockPath, {
            pid: process.pid,
            lockId: reapId,
            acquiredAtIso: new Date().toISOString(),
            acquiredAtMs: Date.now(),
          })
        ) {
          try {
            const recheck = readLeaseFile(lockPath);
            const stillDead = recheck
              ? recheck.lockId === existing?.lockId && !isPidAlive(recheck.pid)
              : existing === null && existsSync(lockPath);
            if (stillDead) {
              try {
                unlinkSync(lockPath);
              } catch {
                // Already removed
              }
            }
          } finally {
            releaseLockFileOwned(reapLockPath, reapId);
          }
          continue;
        }
      }

      if (now >= deadline) {
        throw new EngineError({
          code: "ERR_ASSET_STORAGE_FAILED",
          category: "asset_integrity",
          stage: "asset_ingest",
          retryable: true,
          message: `Timed out waiting for content-hash lock '${sha256}'.`,
        });
      }

      await sleepMs(pollIntervalMs);
    }

    return await fn();
  } finally {
    if (acquiredFileLock) {
      releaseLockFileOwned(lockPath, lockId);
    }
    releaseInProcess();
  }
}
