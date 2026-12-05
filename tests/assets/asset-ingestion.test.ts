import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  getBlobStorageRelpath,
  getVerifiedAssetFilePath,
  ingestLocalAsset,
  resolveSafeContainedPath,
  sanitizeOriginalFilename,
} from "../../src/assets/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";

function generateSmallTestVideo(outPath: string, withAudio: boolean): void {
  const args = [
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x0B1120:s=160x284:d=0.2:r=30",
    ...(withAudio
      ? ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.2"]
      : []),
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    ...(withAudio ? ["-c:a", "aac", "-ac", "2", "-shortest"] : []),
    outPath,
  ];
  const res = spawnSync("ffmpeg", args, { encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, `ffmpeg failed generating test video: ${res.stderr}`);
}

function generateSmallTestPng(outPath: string): void {
  const res = spawnSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "color=c=0x38BDF8:s=128x128:d=0.1", "-frames:v", "1", outPath],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(res.status, 0, `ffmpeg failed generating test PNG: ${res.stderr}`);
}

test("1. Storage layout blocks traversal and derives deterministic content-addressed paths", () => {
  const root = resolve(tmpdir(), "reel-safe-root");
  const validSha = "a".repeat(64);

  const blobRel = getBlobStorageRelpath(validSha);
  assert.equal(blobRel, `assets/blobs/aa/${validSha}`);
  const safePath = resolveSafeContainedPath(root, blobRel);
  assert.ok(safePath.startsWith(root));

  assert.equal(sanitizeOriginalFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeOriginalFilename("C:\\secret\\clip final.mp4"), "clip final.mp4");

  for (const unsafe of [
    "../escape.wav",
    "assets/blobs/../../outside.wav",
    "/absolute/path.wav",
    "C:\\windows\\system32\\cmd.exe",
    "\\\\server\\share\\file.mp4",
    "bad\0null.wav",
  ]) {
    assert.throws(
      () => resolveSafeContainedPath(root, unsafe),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_STORAGE_FAILED"
    );
  }
});

test("2. Successful ingestion stores audio/video/image outside SQLite with accurate metadata", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-asset-ingest-"));
  const dataDir = join(tempRoot, "engine-data");
  const sourcesDir = join(tempRoot, "sources");
  mkdirSync(sourcesDir, { recursive: true });

  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    const wavFixture = resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav");
    const audioRes = await ingestLocalAsset(repos.assets, {
      dataDir,
      sourcePath: wavFixture,
    });
    assert.equal(audioRes.deduplicated, false);
    assert.equal(audioRes.asset.mediaKind, "audio");
    assert.equal(audioRes.asset.sampleRateHz, 48000);
    assert.ok(audioRes.asset.storageRelpath.startsWith("assets/blobs/"));
    assert.equal(existsSync(audioRes.storageAbsPath), true);

    const mp4Path = join(sourcesDir, "clip-av.mp4");
    generateSmallTestVideo(mp4Path, true);
    const videoRes = await ingestLocalAsset(repos.assets, {
      dataDir,
      sourcePath: mp4Path,
    });
    assert.equal(videoRes.asset.mediaKind, "video");
    assert.equal(videoRes.asset.width, 160);
    assert.equal(videoRes.asset.height, 284);
    assert.equal(videoRes.probeMetadata?.hasAudio, true);

    const pngPath = join(sourcesDir, "graphic.png");
    generateSmallTestPng(pngPath);
    const imgRes = await ingestLocalAsset(repos.assets, {
      dataDir,
      sourcePath: pngPath,
    });
    assert.equal(imgRes.asset.mediaKind, "image");
    assert.equal(imgRes.asset.width, 128);
    assert.equal(imgRes.asset.height, 128);

    const lookup = await getVerifiedAssetFilePath(repos.assets, videoRes.asset.id, {
      dataDir,
      verifySha256: true,
    });
    assert.equal(lookup.filePath, videoRes.storageAbsPath);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("3. Duplicate content under different filenames deduplicates while same filenames with distinct content stay separate", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-asset-dedup-"));
  const dataDir = join(tempRoot, "engine-data");
  const dirA = join(tempRoot, "take-a");
  const dirB = join(tempRoot, "take-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    const wav1 = resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav");
    const wavCopyRenamed = join(dirA, "pop-renamed.wav");
    copyFileSync(wav1, wavCopyRenamed);

    // First ingest + duplicate ingest under different filename
    const r1 = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: wav1 });
    const r2 = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: wavCopyRenamed });
    assert.equal(r1.deduplicated, false);
    assert.equal(r2.deduplicated, true);
    assert.equal(r1.asset.id, r2.asset.id);
    assert.equal(r1.originalFilename, "sfx-1-pop.wav");
    assert.equal(r2.originalFilename, "pop-renamed.wav");

    // Different content with identical filename across two folders
    const fileA = join(dirA, "captions.srt");
    const fileB = join(dirB, "captions.srt");
    writeFileSync(fileA, "1\n00:00:00,000 --> 00:00:01,000\nFirst take\n", "utf8");
    writeFileSync(fileB, "1\n00:00:00,000 --> 00:00:01,000\nSecond take\n", "utf8");

    const c1 = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: fileA });
    const c2 = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: fileB });
    assert.notEqual(c1.asset.id, c2.asset.id);
    assert.notEqual(c1.asset.sha256, c2.asset.sha256);
    assert.equal(repos.assets.listAssets().length, 3);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("4. Rejects empty, unsupported, missing, non-file, SHA-mismatch, and interrupted copies cleanly", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-asset-errors-"));
  const dataDir = join(tempRoot, "engine-data");
  const srcDir = join(tempRoot, "src");
  mkdirSync(srcDir, { recursive: true });

  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    const emptyFile = join(srcDir, "empty.wav");
    writeFileSync(emptyFile, Buffer.alloc(0));
    await assert.rejects(
      () => ingestLocalAsset(repos.assets, { dataDir, sourcePath: emptyFile }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_CORRUPT"
    );

    const unsupportedFile = join(srcDir, "binary.exe");
    writeFileSync(unsupportedFile, "MZ-fake");
    await assert.rejects(
      () => ingestLocalAsset(repos.assets, { dataDir, sourcePath: unsupportedFile }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_UNSUPPORTED_MEDIA_TYPE"
    );

    await assert.rejects(
      () => ingestLocalAsset(repos.assets, { dataDir, sourcePath: join(srcDir, "missing.wav") }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_MISSING"
    );

    await assert.rejects(
      () => ingestLocalAsset(repos.assets, { dataDir, sourcePath: srcDir.replace(/src$/, "src.wav") }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_MISSING"
    );
    mkdirSync(join(srcDir, "dir-as.wav"));
    await assert.rejects(
      () => ingestLocalAsset(repos.assets, { dataDir, sourcePath: join(srcDir, "dir-as.wav") }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_STORAGE_FAILED"
    );

    const wavFixture = resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav");
    await assert.rejects(
      () =>
        ingestLocalAsset(repos.assets, {
          dataDir,
          sourcePath: wavFixture,
          expectedSha256: "f".repeat(64),
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_SHA256_MISMATCH"
    );

    // Interrupted copy cleans up tmp artifact and leaves zero DB rows
    await assert.rejects(
      () =>
        ingestLocalAsset(repos.assets, {
          dataDir,
          sourcePath: wavFixture,
          copyWithHashImpl: async (_src, destTmp) => {
            writeFileSync(destTmp, "partial-bytes");
            throw new EngineError({
              code: "ERR_ASSET_STORAGE_FAILED",
              category: "asset_integrity",
              stage: "asset_ingest",
              retryable: true,
              message: "Simulated copy interruption",
            });
          },
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_STORAGE_FAILED"
    );

    assert.equal(repos.assets.listAssets().length, 0);
    assert.deepEqual(readdirSync(join(dataDir, "assets", "tmp")), []);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
