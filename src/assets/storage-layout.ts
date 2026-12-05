import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { EngineError } from "../core/errors.js";

const SHA256_REGEX = /^[0-9a-f]{64}$/;

export interface AssetStorageConfig {
  /** Override engine data root (defaults to `process.env.ENGINE_DATA_DIR` or `./data`). */
  dataDir?: string;
}

export interface AssetStorageDirectories {
  dataDir: string;
  assetsRootDir: string;
  blobsDir: string;
  probesDir: string;
  tmpDir: string;
  locksDir: string;
}

export function resolveEngineDataDir(config: AssetStorageConfig = {}): string {
  return resolve(config.dataDir ?? process.env.ENGINE_DATA_DIR ?? "./data");
}

export function assertValidSha256(sha256: string): void {
  if (!SHA256_REGEX.test(sha256)) {
    throw new EngineError({
      code: "ERR_ASSET_STORAGE_FAILED",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Invalid SHA-256 hash '${sha256}'. Expected 64 lowercase hexadecimal characters.`,
    });
  }
}

/**
 * Sanitizes an arbitrary filename strictly for metadata display; never trusted
 * as a filesystem path.
 */
export function sanitizeOriginalFilename(rawPathOrName: string): string {
  const base = basename(rawPathOrName).replace(/[\u0000-\u001f\u007f]/g, "");
  return base.length > 0 ? base : "unnamed-asset";
}

/**
 * Safely resolves a relative path inside `rootDir` while blocking traversal (`..`),
 * null bytes, absolute paths, Windows drive letters, or UNC escapes.
 */
export function resolveSafeContainedPath(rootDir: string, unsafeRelPath: string): string {
  if (
    unsafeRelPath.includes("\0") ||
    unsafeRelPath.length === 0 ||
    isAbsolute(unsafeRelPath) ||
    /^[A-Za-z]:/.test(unsafeRelPath) ||
    unsafeRelPath.startsWith("\\\\") ||
    unsafeRelPath.startsWith("/") ||
    unsafeRelPath.split(/[\\/]/).some((segment) => segment === "..")
  ) {
    throw new EngineError({
      code: "ERR_ASSET_STORAGE_FAILED",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Unsafe asset storage path rejected: '${unsafeRelPath}'.`,
    });
  }

  const normalizedRoot = resolve(rootDir);
  const candidate = resolve(normalizedRoot, normalize(unsafeRelPath));
  const rel = relative(normalizedRoot, candidate);

  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
    throw new EngineError({
      code: "ERR_ASSET_STORAGE_FAILED",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Path escapes managed asset storage root: '${unsafeRelPath}'.`,
    });
  }

  assertNoSymlinksInsideRoot(normalizedRoot, candidate);
  return candidate;
}

export interface SymlinkCheckFsOps {
  existsSync(p: string): boolean;
  lstatSync(p: string): { isSymbolicLink(): boolean };
  realpathSync(p: string): string;
}

const DEFAULT_SYMLINK_FS_OPS: SymlinkCheckFsOps = {
  existsSync,
  lstatSync,
  realpathSync,
};

/**
 * Verifies that no existing segment below `rootDir` on the path to `targetAbsPath`
 * is a symbolic link or resolves outside `realpathSync(rootDir)`.
 */
export function assertNoSymlinksInsideRoot(
  rootDir: string,
  targetAbsPath: string,
  fsOps: SymlinkCheckFsOps = DEFAULT_SYMLINK_FS_OPS
): void {
  const normalizedRoot = resolve(rootDir);
  if (!fsOps.existsSync(normalizedRoot)) {
    return;
  }

  const rootReal = fsOps.realpathSync(normalizedRoot);
  const rel = relative(normalizedRoot, resolve(targetAbsPath));
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new EngineError({
      code: "ERR_ASSET_STORAGE_FAILED",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Target path '${targetAbsPath}' is outside storage root '${normalizedRoot}'.`,
    });
  }

  const segments = rel.length === 0 ? [] : rel.split(sep).filter(Boolean);
  let cursor = normalizedRoot;
  let deepestExisting = normalizedRoot;

  for (const seg of segments) {
    cursor = resolve(cursor, seg);
    if (!fsOps.existsSync(cursor)) {
      break;
    }
    const lst = fsOps.lstatSync(cursor);
    if (lst.isSymbolicLink()) {
      throw new EngineError({
        code: "ERR_ASSET_STORAGE_FAILED",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Symbolic link detected inside managed asset storage: '${cursor}'.`,
      });
    }
    deepestExisting = cursor;
  }

  const deepestReal = fsOps.realpathSync(deepestExisting);
  const realRel = relative(rootReal, deepestReal);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new EngineError({
      code: "ERR_ASSET_STORAGE_FAILED",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `Managed asset storage path resolves outside root '${rootReal}' -> '${deepestReal}'.`,
    });
  }
}

export function getBlobStorageRelpath(sha256: string): string {
  assertValidSha256(sha256);
  const shard = sha256.slice(0, 2);
  return `assets/blobs/${shard}/${sha256}`;
}

export function getProbeStorageRelpath(sha256: string): string {
  assertValidSha256(sha256);
  return `assets/probes/${sha256}.json`;
}

export function getAssetStorageDirectories(config: AssetStorageConfig = {}): AssetStorageDirectories {
  const dataDir = resolveEngineDataDir(config);
  const assetsRootDir = resolve(dataDir, "assets");
  return {
    dataDir,
    assetsRootDir,
    blobsDir: resolve(assetsRootDir, "blobs"),
    probesDir: resolve(assetsRootDir, "probes"),
    tmpDir: resolve(assetsRootDir, "tmp"),
    locksDir: resolve(assetsRootDir, "locks"),
  };
}

function ensureDirSafe(dirPath: string): void {
  if (existsSync(dirPath)) {
    return;
  }
  try {
    mkdirSync(dirPath, { recursive: true });
  } catch (err) {
    if (!existsSync(dirPath)) {
      try {
        mkdirSync(dirPath, { recursive: true });
      } catch {
        if (!existsSync(dirPath)) {
          throw err;
        }
      }
    }
  }
}

export function ensureAssetStorageDirectories(
  config: AssetStorageConfig = {}
): AssetStorageDirectories {
  const dirs = getAssetStorageDirectories(config);
  try {
    ensureDirSafe(dirs.blobsDir);
    ensureDirSafe(dirs.probesDir);
    ensureDirSafe(dirs.tmpDir);
    ensureDirSafe(dirs.locksDir);
    assertNoSymlinksInsideRoot(dirs.dataDir, dirs.blobsDir);
    assertNoSymlinksInsideRoot(dirs.dataDir, dirs.probesDir);
    assertNoSymlinksInsideRoot(dirs.dataDir, dirs.tmpDir);
    assertNoSymlinksInsideRoot(dirs.dataDir, dirs.locksDir);
  } catch (err) {
    if (err instanceof EngineError) {
      throw err;
    }
    throw new EngineError(
      {
        code: "ERR_ASSET_STORAGE_FAILED",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Failed creating managed asset storage directories under '${dirs.dataDir}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
      { cause: err }
    );
  }
  return dirs;
}
