import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { EngineError } from "../core/errors.js";
import type { AssetRecord, AssetRepository } from "../db/repositories/asset-repo.js";
import { inspectMediaWithFfprobe, type InspectMediaOptions } from "./ffprobe.js";
import {
  getBlobStorageRelpath,
  resolveEngineDataDir,
  resolveSafeContainedPath,
  type AssetStorageConfig,
} from "./storage-layout.js";

export type AssetVerificationStatus =
  | "ok"
  | "missing_db_record"
  | "missing_file"
  | "size_mismatch"
  | "hash_mismatch"
  | "corrupt_metadata";

export interface AssetVerificationResult {
  assetId: string | null;
  sha256: string | null;
  status: AssetVerificationStatus;
  dbRegistered: boolean;
  fileExists: boolean;
  byteSizeMatches: boolean;
  sha256Matches: boolean;
  metadataConsistent: boolean;
  storageAbsPath: string | null;
  actualByteSize: number | null;
  actualSha256: string | null;
  details: string;
}

/**
 * Computes the SHA-256 hex digest and byte count of a file on disk using streaming I/O.
 */
export async function computeFileSha256(
  filePath: string
): Promise<{ sha256: string; byteSize: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    let byteSize = 0;
    const stream = createReadStream(filePath);

    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      byteSize += buf.length;
      hash.update(buf);
    });
    stream.on("error", (err) => {
      rejectPromise(
        new EngineError(
          {
            code: "ERR_ASSET_STORAGE_FAILED",
            category: "asset_integrity",
            stage: "asset_ingest",
            retryable: false,
            message: `Failed reading file '${filePath}' for SHA-256 verification: ${err.message}`,
          },
          { cause: err }
        )
      );
    });
    stream.on("end", () => {
      resolvePromise({ sha256: hash.digest("hex"), byteSize });
    });
  });
}

export interface VerifyAssetOptions extends AssetStorageConfig {
  /** Also re-probe stored A/V/image files with FFprobe to verify metadata parity. */
  probeMedia?: boolean;
  ffprobeOptions?: InspectMediaOptions;
}

/**
 * Verifies DB metadata against physical storage without modifying or repairing
 * any files on disk.
 */
export async function verifyStoredAsset(
  assetRepo: AssetRepository,
  assetIdOrSha: { assetId?: string; sha256?: string },
  options: VerifyAssetOptions = {}
): Promise<AssetVerificationResult> {
  const asset: AssetRecord | null = assetIdOrSha.assetId
    ? assetRepo.getAssetById(assetIdOrSha.assetId)
    : assetIdOrSha.sha256
      ? assetRepo.getAssetBySha256(assetIdOrSha.sha256)
      : null;

  if (!asset) {
    return {
      assetId: assetIdOrSha.assetId ?? null,
      sha256: assetIdOrSha.sha256 ?? null,
      status: "missing_db_record",
      dbRegistered: false,
      fileExists: false,
      byteSizeMatches: false,
      sha256Matches: false,
      metadataConsistent: false,
      storageAbsPath: null,
      actualByteSize: null,
      actualSha256: null,
      details: "No matching asset record found in SQLite.",
    };
  }

  const dataDir = resolveEngineDataDir(options);
  const expectedRel = getBlobStorageRelpath(asset.sha256);
  const storageAbsPath = resolveSafeContainedPath(dataDir, asset.storageRelpath);

  if (asset.storageRelpath !== expectedRel) {
    return {
      assetId: asset.id,
      sha256: asset.sha256,
      status: "corrupt_metadata",
      dbRegistered: true,
      fileExists: existsSync(storageAbsPath),
      byteSizeMatches: false,
      sha256Matches: false,
      metadataConsistent: false,
      storageAbsPath,
      actualByteSize: null,
      actualSha256: null,
      details: `DB storage_relpath '${asset.storageRelpath}' diverges from deterministic path '${expectedRel}'.`,
    };
  }

  if (!existsSync(storageAbsPath)) {
    return {
      assetId: asset.id,
      sha256: asset.sha256,
      status: "missing_file",
      dbRegistered: true,
      fileExists: false,
      byteSizeMatches: false,
      sha256Matches: false,
      metadataConsistent: false,
      storageAbsPath,
      actualByteSize: null,
      actualSha256: null,
      details: `Stored file missing at '${storageAbsPath}'.`,
    };
  }

  const st = statSync(storageAbsPath);
  if (st.size !== asset.byteSize) {
    return {
      assetId: asset.id,
      sha256: asset.sha256,
      status: "size_mismatch",
      dbRegistered: true,
      fileExists: true,
      byteSizeMatches: false,
      sha256Matches: false,
      metadataConsistent: false,
      storageAbsPath,
      actualByteSize: st.size,
      actualSha256: null,
      details: `Stored file size (${st.size} B) mismatches DB byte_size (${asset.byteSize} B).`,
    };
  }

  const { sha256: actualSha256 } = await computeFileSha256(storageAbsPath);
  if (actualSha256 !== asset.sha256) {
    return {
      assetId: asset.id,
      sha256: asset.sha256,
      status: "hash_mismatch",
      dbRegistered: true,
      fileExists: true,
      byteSizeMatches: true,
      sha256Matches: false,
      metadataConsistent: false,
      storageAbsPath,
      actualByteSize: st.size,
      actualSha256,
      details: `Stored file SHA-256 '${actualSha256}' mismatches DB digest '${asset.sha256}'.`,
    };
  }

  if (
    options.probeMedia &&
    (asset.mediaKind === "video" || asset.mediaKind === "audio" || asset.mediaKind === "image")
  ) {
    try {
      const probed = await inspectMediaWithFfprobe(
        storageAbsPath,
        asset.mediaKind,
        options.ffprobeOptions
      );
      if (
        (asset.width !== null && probed.width !== asset.width) ||
        (asset.height !== null && probed.height !== asset.height) ||
        (asset.sampleRateHz !== null && probed.sampleRateHz !== asset.sampleRateHz) ||
        (asset.channels !== null && probed.channels !== asset.channels)
      ) {
        return {
          assetId: asset.id,
          sha256: asset.sha256,
          status: "corrupt_metadata",
          dbRegistered: true,
          fileExists: true,
          byteSizeMatches: true,
          sha256Matches: true,
          metadataConsistent: false,
          storageAbsPath,
          actualByteSize: st.size,
          actualSha256,
          details: "Re-probed media metadata disagrees with persisted DB metadata.",
        };
      }
    } catch {
      return {
        assetId: asset.id,
        sha256: asset.sha256,
        status: "corrupt_metadata",
        dbRegistered: true,
        fileExists: true,
        byteSizeMatches: true,
        sha256Matches: true,
        metadataConsistent: false,
        storageAbsPath,
        actualByteSize: st.size,
        actualSha256,
        details: "Stored media file failed FFprobe verification.",
      };
    }
  }

  return {
    assetId: asset.id,
    sha256: asset.sha256,
    status: "ok",
    dbRegistered: true,
    fileExists: true,
    byteSizeMatches: true,
    sha256Matches: true,
    metadataConsistent: true,
    storageAbsPath,
    actualByteSize: st.size,
    actualSha256,
    details: "Database metadata and physical stored asset verified.",
  };
}

/**
 * Safely retrieves the verified absolute file path for a registered asset.
 * Distinguishes missing DB records from missing/corrupt files on disk.
 */
export async function getVerifiedAssetFilePath(
  assetRepo: AssetRepository,
  assetId: string,
  options: { dataDir?: string; verifySha256?: boolean } = {}
): Promise<{ asset: AssetRecord; filePath: string }> {
  const asset = assetRepo.getAssetById(assetId);
  if (!asset) {
    throw new EngineError({
      code: "ERR_DB_NOT_FOUND",
      category: "database",
      stage: "asset_ingest",
      retryable: false,
      message: `Asset '${assetId}' is not registered in SQLite.`,
    });
  }

  const dataDir = resolveEngineDataDir(options);
  const filePath = resolveSafeContainedPath(dataDir, asset.storageRelpath);

  if (!existsSync(filePath)) {
    throw new EngineError({
      code: "ERR_ASSET_MISSING",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Asset '${asset.id}' is registered in SQLite, but physical file is missing at '${filePath}'.`,
      details: { assetId: asset.id, sha256: asset.sha256, storageRelpath: asset.storageRelpath },
    });
  }

  const st = statSync(filePath);
  if (st.size !== asset.byteSize) {
    throw new EngineError({
      code: "ERR_ASSET_CORRUPT",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Asset '${asset.id}' file size (${st.size} B) disagrees with registered size (${asset.byteSize} B).`,
    });
  }

  if (options.verifySha256) {
    const { sha256 } = await computeFileSha256(filePath);
    if (sha256 !== asset.sha256) {
      throw new EngineError({
        code: "ERR_ASSET_SHA256_MISMATCH",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Asset '${asset.id}' failed SHA-256 verification on retrieval.`,
      });
    }
  }

  return { asset, filePath };
}
