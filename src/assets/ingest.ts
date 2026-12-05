import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { EngineError } from "../core/errors.js";
import type {
  AssetRecord,
  AssetRepository,
  MediaKind,
} from "../db/repositories/asset-repo.js";
import {
  inspectMediaWithFfprobe,
  type InspectMediaOptions,
  type ProbedMediaMetadata,
} from "./ffprobe.js";
import {
  registerActiveStagingFile,
  withContentHashLock,
  type HashLockOptions,
} from "./locks.js";
import { resolveSupportedAssetFormat } from "./media-types.js";
import {
  assertValidSha256,
  ensureAssetStorageDirectories,
  getBlobStorageRelpath,
  getProbeStorageRelpath,
  resolveSafeContainedPath,
  sanitizeOriginalFilename,
  type AssetStorageConfig,
} from "./storage-layout.js";
import { computeFileSha256 } from "./verify.js";

export type StreamCopyWithHashFn = (
  sourcePath: string,
  destPath: string
) => Promise<{ sha256: string; byteSize: number }>;

export interface IngestAssetInput extends AssetStorageConfig {
  sourcePath: string;
  expectedMediaKind?: MediaKind;
  expectedSha256?: string;
  ffprobeOptions?: InspectMediaOptions;
  lockOptions?: HashLockOptions;
  /** Optional test hook overriding the single-pass stream copy+hash operation. */
  copyWithHashImpl?: StreamCopyWithHashFn;
}

export interface AssetIngestResult {
  asset: AssetRecord;
  deduplicated: boolean;
  repairedMissingDbFromValidBlob: boolean;
  originalFilename: string;
  storageAbsPath: string;
  probeMetadata: ProbedMediaMetadata | null;
}

export async function defaultStreamCopyWithHash(
  sourcePath: string,
  destPath: string
): Promise<{ sha256: string; byteSize: number }> {
  const hash = createHash("sha256");
  let byteSize = 0;

  const hasher = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      byteSize += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      createReadStream(sourcePath),
      hasher,
      createWriteStream(destPath, { flags: "wx" })
    );
  } catch (err) {
    throw new EngineError(
      {
        code: "ERR_ASSET_STORAGE_FAILED",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: true,
        message: `Failed copying '${sourcePath}' to staging path '${destPath}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
      { cause: err }
    );
  }

  return { sha256: hash.digest("hex"), byteSize };
}

function safeUnlink(path: string | null): void {
  if (!path) return;
  try {
    if (existsSync(path)) {
      unlinkSync(path);
    }
  } catch {
    // Best-effort cleanup
  }
}

function validateTextBasedAsset(filePath: string, mediaKind: MediaKind): void {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new EngineError(
      {
        code: "ERR_ASSET_CORRUPT",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Failed reading UTF-8 text asset '${filePath}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
      { cause: err }
    );
  }

  if (content.trim().length === 0) {
    throw new EngineError({
      code: "ERR_ASSET_CORRUPT",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Text asset '${filePath}' contains only whitespace or is empty.`,
    });
  }

  if (mediaKind === "timing_json") {
    try {
      JSON.parse(content);
    } catch (err) {
      throw new EngineError(
        {
          code: "ERR_ASSET_CORRUPT",
          category: "asset_integrity",
          stage: "asset_ingest",
          retryable: false,
          message: `JSON asset '${filePath}' failed JSON syntax validation.`,
        },
        { cause: err }
      );
    }
  }
}

/**
 * Ingests a local file into content-addressed storage, probes media metadata,
 * enforces SHA-256 verification, deduplicates identical content, and persists
 * metadata via `AssetRepository` outside long transactions.
 */
export async function ingestLocalAsset(
  assetRepo: AssetRepository,
  input: IngestAssetInput
): Promise<AssetIngestResult> {
  const sourceAbs = resolve(input.sourcePath);
  const originalFilename = sanitizeOriginalFilename(sourceAbs);

  if (input.expectedSha256 !== undefined) {
    assertValidSha256(input.expectedSha256);
  }

  const format = resolveSupportedAssetFormat(sourceAbs, input.expectedMediaKind);

  if (!existsSync(sourceAbs)) {
    throw new EngineError({
      code: "ERR_ASSET_MISSING",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Source asset does not exist: '${sourceAbs}'.`,
    });
  }

  let sourceStat;
  try {
    sourceStat = statSync(sourceAbs);
    accessSync(sourceAbs, fsConstants.R_OK);
  } catch (err) {
    throw new EngineError(
      {
        code: "ERR_ASSET_STORAGE_FAILED",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Source asset is unreadable: '${sourceAbs}'.`,
      },
      { cause: err }
    );
  }

  if (!sourceStat.isFile()) {
    throw new EngineError({
      code: "ERR_ASSET_STORAGE_FAILED",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Source asset path is not a regular file: '${sourceAbs}'.`,
    });
  }

  if (sourceStat.size === 0) {
    throw new EngineError({
      code: "ERR_ASSET_CORRUPT",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Source asset file is empty (0 bytes): '${sourceAbs}'.`,
    });
  }

  const dirs = ensureAssetStorageDirectories({ dataDir: input.dataDir });
  const tmpPath = resolve(dirs.tmpDir, `ingest-${randomUUID()}.tmp`);
  const releaseStagingLease = registerActiveStagingFile(tmpPath);
  const copyImpl = input.copyWithHashImpl ?? defaultStreamCopyWithHash;

  let stagedCleaned = false;

  try {
    // Steps 3-4: Stream copy once into managed tmp directory while hashing SHA-256
    const { sha256, byteSize } = await copyImpl(sourceAbs, tmpPath);

    // Step 5: Verify copied file completeness and expected digest
    if (!existsSync(tmpPath)) {
      throw new EngineError({
        code: "ERR_ASSET_STORAGE_FAILED",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: "Staged temporary copy disappeared before verification.",
      });
    }
    const stagedStat = statSync(tmpPath);
    if (stagedStat.size !== byteSize || stagedStat.size !== sourceStat.size) {
      throw new EngineError({
        code: "ERR_ASSET_STORAGE_FAILED",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Copied asset size mismatch (source=${sourceStat.size}, stream=${byteSize}, staged=${stagedStat.size}).`,
      });
    }

    if (input.expectedSha256 && sha256 !== input.expectedSha256) {
      throw new EngineError({
        code: "ERR_ASSET_SHA256_MISMATCH",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Ingested asset SHA-256 '${sha256}' does not match expected '${input.expectedSha256}'.`,
        details: { expectedSha256: input.expectedSha256, actualSha256: sha256 },
      });
    }

    // Step 6: Inspect media / validate text BEFORE acquiring per-hash lock or touching DB
    let probeMetadata: ProbedMediaMetadata | null = null;
    if (
      format.requiresFfprobe &&
      (format.mediaKind === "video" ||
        format.mediaKind === "audio" ||
        format.mediaKind === "image")
    ) {
      probeMetadata = await inspectMediaWithFfprobe(
        tmpPath,
        format.mediaKind,
        input.ffprobeOptions
      );
    } else {
      validateTextBasedAsset(tmpPath, format.mediaKind);
    }

    // Steps 7-9 serialized under per-content-hash lock across tasks & local processes
    return await withContentHashLock(
      dirs,
      sha256,
      async () => {
        const blobRelpath = getBlobStorageRelpath(sha256);
        const finalBlobPath = resolveSafeContainedPath(dirs.dataDir, blobRelpath);
        const probeRelpath = getProbeStorageRelpath(sha256);
        const finalProbePath = resolveSafeContainedPath(dirs.dataDir, probeRelpath);

        let placedNewBlob = false;
        let placedNewProbe = false;

        const existingDbAsset = assetRepo.getAssetBySha256(sha256);
        const destExists = existsSync(finalBlobPath);

        if (existingDbAsset) {
          if (!destExists) {
            throw new EngineError({
              code: "ERR_ASSET_MISSING",
              category: "asset_integrity",
              stage: "asset_ingest",
              retryable: false,
              message: `Database record exists for SHA-256 '${sha256}', but stored blob is missing at '${finalBlobPath}'.`,
            });
          }
          const existingCheck = await computeFileSha256(finalBlobPath);
          if (
            existingCheck.byteSize !== existingDbAsset.byteSize ||
            existingCheck.sha256 !== existingDbAsset.sha256
          ) {
            throw new EngineError({
              code: "ERR_ASSET_CORRUPT",
              category: "asset_integrity",
              stage: "asset_ingest",
              retryable: false,
              message: `Existing stored blob for SHA-256 '${sha256}' failed integrity verification and was not overwritten.`,
            });
          }

          safeUnlink(tmpPath);
          stagedCleaned = true;

          return {
            asset: existingDbAsset,
            deduplicated: true,
            repairedMissingDbFromValidBlob: false,
            originalFilename,
            storageAbsPath: finalBlobPath,
            probeMetadata,
          };
        }

        let repairedMissingDbFromValidBlob = false;
        if (destExists) {
          const orphanCheck = await computeFileSha256(finalBlobPath);
          if (orphanCheck.sha256 !== sha256 || orphanCheck.byteSize !== byteSize) {
            throw new EngineError({
              code: "ERR_ASSET_CORRUPT",
              category: "asset_integrity",
              stage: "asset_ingest",
              retryable: false,
              message: `Existing unindexed file at '${finalBlobPath}' does not match content hash '${sha256}' and will not be overwritten.`,
            });
          }
          safeUnlink(tmpPath);
          stagedCleaned = true;
          repairedMissingDbFromValidBlob = true;
        } else {
          const blobParent = dirname(finalBlobPath);
          if (!existsSync(blobParent)) {
            try {
              mkdirSync(blobParent, { recursive: true });
            } catch (mkdirErr) {
              if (!existsSync(blobParent)) throw mkdirErr;
            }
          }
          renameSync(tmpPath, finalBlobPath);
          stagedCleaned = true;
          placedNewBlob = true;
        }

        if (probeMetadata && !existsSync(finalProbePath)) {
          const tmpProbe = resolve(dirs.tmpDir, `probe-${randomUUID()}.json`);
          const releaseProbeLease = registerActiveStagingFile(tmpProbe);
          try {
            writeFileSync(tmpProbe, probeMetadata.rawJson, { encoding: "utf8", flag: "wx" });
            renameSync(tmpProbe, finalProbePath);
            placedNewProbe = true;
          } finally {
            safeUnlink(tmpProbe);
            releaseProbeLease();
          }
        }

        try {
          const createdAsset = assetRepo.registerAsset({
            sha256,
            mediaKind: format.mediaKind,
            mimeType: format.mimeType,
            byteSize,
            storageRelpath: blobRelpath,
            durationMs: probeMetadata?.durationMs ?? null,
            width: probeMetadata?.width ?? null,
            height: probeMetadata?.height ?? null,
            sampleRateHz: probeMetadata?.sampleRateHz ?? null,
            channels: probeMetadata?.channels ?? null,
            ffprobeJson: probeMetadata?.rawJson ?? null,
          });

          return {
            asset: createdAsset,
            deduplicated: false,
            repairedMissingDbFromValidBlob,
            originalFilename,
            storageAbsPath: finalBlobPath,
            probeMetadata,
          };
        } catch (dbErr) {
          // Only unlink if WE placed the blob AND SQLite has no asset row for sha256
          if (placedNewBlob && !assetRepo.getAssetBySha256(sha256)) {
            safeUnlink(finalBlobPath);
          }
          if (placedNewProbe && !assetRepo.getAssetBySha256(sha256)) {
            safeUnlink(finalProbePath);
          }
          throw dbErr;
        }
      },
      input.lockOptions
    );
  } finally {
    if (!stagedCleaned) {
      safeUnlink(tmpPath);
    }
    releaseStagingLease();
  }
}
