import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { AssetRecord, AssetRepository } from "../db/repositories/asset-repo.js";
import {
  cleanupExpiredStagingLease,
  isContentHashLocked,
  isStagingFileActive,
} from "./locks.js";
import {
  assertNoSymlinksInsideRoot,
  getAssetStorageDirectories,
  getBlobStorageRelpath,
  resolveSafeContainedPath,
  type AssetStorageConfig,
} from "./storage-layout.js";

const SHA256_REGEX = /^[0-9a-f]{64}$/;

export interface ReconcileAssetStorageOptions extends AssetStorageConfig {
  /** Minimum age before removing abandoned leftover files in assets/tmp/ (default: 15 min). */
  staleTempMinAgeMs?: number;
  /** Minimum age before removing unindexed blobs when `deleteOrphanedBlobs: true`. */
  staleOrphanBlobMinAgeMs?: number;
  /** Delete abandoned expired temporary files in assets/tmp/ (default: true). */
  cleanupStaleTempFiles?: boolean;
  /** Delete unindexed orphaned files in assets/blobs/ only when explicitly enabled (default: false). */
  deleteOrphanedBlobs?: boolean;
  /** Reference clock timestamp in ms (default: Date.now()). */
  nowMs?: number;
}

export interface AssetStorageReconciliationReport {
  totalDbAssets: number;
  missingStoredFiles: AssetRecord[];
  referencedAssetsCount: number;
  unreferencedDbAssets: AssetRecord[];
  orphanedStoredFiles: string[];
  skippedInFlightBlobs: string[];
  deletedOrphanedFiles: string[];
  staleTempFilesFound: string[];
  deletedTempFiles: string[];
  skippedActiveTempFiles: string[];
}

function collectFilesSafe(rootDir: string, dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  assertNoSymlinksInsideRoot(rootDir, dir);

  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      // Never traverse or follow symlinks inside managed asset storage
      assertNoSymlinksInsideRoot(rootDir, resolve(dir, entry.name));
    }
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesSafe(rootDir, full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Audits filesystem storage vs SQLite `assets` metadata and performs safe cleanup
 * of abandoned temp files (and optionally unindexed orphaned blobs).
 *
 * Guarantees:
 * - Never deletes active temporary staging files tracked in-process or holding a live lease,
 *   even if their mtime exceeds `staleTempMinAgeMs`.
 * - Never deletes blobs tied to SQLite `assets` rows, shared assets, or hashes with active locks.
 * - Never follows symlinks escaping the managed storage root.
 */
export function reconcileAssetStorage(
  assetRepo: AssetRepository,
  options: ReconcileAssetStorageOptions = {}
): AssetStorageReconciliationReport {
  const dirs = getAssetStorageDirectories({ dataDir: options.dataDir });
  const nowMs = options.nowMs ?? Date.now();
  const staleTempMinAgeMs = options.staleTempMinAgeMs ?? 15 * 60_000;
  const staleOrphanBlobMinAgeMs = options.staleOrphanBlobMinAgeMs ?? 15 * 60_000;
  const cleanupTemp = options.cleanupStaleTempFiles ?? true;
  const deleteOrphans = options.deleteOrphanedBlobs ?? false;

  const dbAssets = assetRepo.listAssets();
  const expectedPathSet = new Set<string>();
  const missingStoredFiles: AssetRecord[] = [];
  let referencedAssetsCount = 0;

  for (const asset of dbAssets) {
    const refs = assetRepo.countAssetReferences(asset.id);
    if (refs.total > 0) {
      referencedAssetsCount += 1;
    }

    const expectedRel = getBlobStorageRelpath(asset.sha256);
    const absPath = resolveSafeContainedPath(dirs.dataDir, asset.storageRelpath);
    expectedPathSet.add(absPath);
    if (expectedRel !== asset.storageRelpath || !existsSync(absPath)) {
      missingStoredFiles.push(asset);
    }
  }

  const unreferencedDbAssets = assetRepo.listUnreferencedAssets();

  // Scan assets/blobs for files not backed by any DB assets row
  const orphanedStoredFiles: string[] = [];
  const skippedInFlightBlobs: string[] = [];
  const deletedOrphanedFiles: string[] = [];

  for (const blobPath of collectFilesSafe(dirs.dataDir, dirs.blobsDir)) {
    const abs = resolve(blobPath);
    if (expectedPathSet.has(abs)) {
      continue;
    }

    const name = basename(abs);
    if (SHA256_REGEX.test(name)) {
      // Check live content-hash lock AND double-check DB before treating as orphan
      if (isContentHashLocked(dirs, name, 60_000, nowMs) || assetRepo.getAssetBySha256(name)) {
        skippedInFlightBlobs.push(abs);
        continue;
      }
    }

    orphanedStoredFiles.push(abs);
    if (deleteOrphans) {
      const st = statSync(abs);
      if (nowMs - st.mtimeMs >= staleOrphanBlobMinAgeMs) {
        if (!SHA256_REGEX.test(name) || (!isContentHashLocked(dirs, name, 60_000, nowMs) && !assetRepo.getAssetBySha256(name))) {
          unlinkSync(abs);
          deletedOrphanedFiles.push(abs);
        } else {
          skippedInFlightBlobs.push(abs);
        }
      }
    }
  }

  // Scan assets/tmp for genuinely abandoned staging files
  const staleTempFilesFound: string[] = [];
  const deletedTempFiles: string[] = [];
  const skippedActiveTempFiles: string[] = [];

  for (const tmpFile of collectFilesSafe(dirs.dataDir, dirs.tmpDir)) {
    if (tmpFile.endsWith(".lease")) {
      const targetTmp = tmpFile.slice(0, -".lease".length);
      if (!existsSync(targetTmp) && !isStagingFileActive(targetTmp, staleTempMinAgeMs, nowMs)) {
        cleanupExpiredStagingLease(targetTmp, staleTempMinAgeMs, nowMs);
      }
      continue;
    }

    if (isStagingFileActive(tmpFile, staleTempMinAgeMs, nowMs)) {
      skippedActiveTempFiles.push(tmpFile);
      continue;
    }

    const st = statSync(tmpFile);
    if (nowMs - st.mtimeMs >= staleTempMinAgeMs) {
      staleTempFilesFound.push(tmpFile);
      if (cleanupTemp) {
        unlinkSync(tmpFile);
        cleanupExpiredStagingLease(tmpFile, staleTempMinAgeMs, nowMs);
        deletedTempFiles.push(tmpFile);
      }
    } else {
      skippedActiveTempFiles.push(tmpFile);
    }
  }

  return {
    totalDbAssets: dbAssets.length,
    missingStoredFiles,
    referencedAssetsCount,
    unreferencedDbAssets,
    orphanedStoredFiles,
    skippedInFlightBlobs,
    deletedOrphanedFiles,
    staleTempFilesFound,
    deletedTempFiles,
    skippedActiveTempFiles,
  };
}
