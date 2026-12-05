import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  computeFileSha256,
  getBlobStorageRelpath,
  getVerifiedAssetFilePath,
  ingestLocalAsset,
  inspectMediaWithFfprobe,
  reconcileAssetStorage,
  verifyStoredAsset,
} from "../../src/assets/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";

function runFfmpeg(args: string[]): void {
  const res = spawnSync("ffmpeg", args, { encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, `ffmpeg failed: ${res.stderr}`);
}

test("1. FFprobe inspects video+audio, video-only, audio-only, image, and VFR metadata", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-ffprobe-media-"));
  try {
    const vidAv = join(tempRoot, "av.mp4");
    runFfmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x180:d=0.25:r=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=500:sample_rate=44100:duration=0.25",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-shortest",
      vidAv,
    ]);
    const avMeta = await inspectMediaWithFfprobe(vidAv, "video");
    assert.equal(avMeta.hasVideo, true);
    assert.equal(avMeta.hasAudio, true);
    assert.equal(avMeta.width, 320);
    assert.equal(avMeta.height, 180);
    assert.deepEqual(avMeta.avgFrameRate, { numerator: 24, denominator: 1 });
    assert.equal(avMeta.sampleRateHz, 44100);

    const vidOnly = join(tempRoot, "silent.mp4");
    runFfmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=240x320:d=0.2:r=30",
      "-an",
      "-c:v",
      "libx264",
      vidOnly,
    ]);
    const silentMeta = await inspectMediaWithFfprobe(vidOnly, "video");
    assert.equal(silentMeta.hasVideo, true);
    assert.equal(silentMeta.hasAudio, false);
    assert.equal(silentMeta.sampleRateHz, null);

    const mp3Fixture = resolve(process.cwd(), "fixtures/audio/music-bed.mp3");
    const mp3Meta = await inspectMediaWithFfprobe(mp3Fixture, "audio");
    assert.equal(mp3Meta.hasVideo, false);
    assert.equal(mp3Meta.hasAudio, true);
    assert.ok((mp3Meta.sampleRateHz ?? 0) > 0);
    assert.ok((mp3Meta.channels ?? 0) > 0);

    const pngPath = join(tempRoot, "frame.png");
    runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=green:s=64x96:d=0.1", "-frames:v", "1", pngPath]);
    const imgMeta = await inspectMediaWithFfprobe(pngPath, "image");
    assert.equal(imgMeta.hasVideo, true);
    assert.equal(imgMeta.width, 64);
    assert.equal(imgMeta.height, 96);

    // Variable-frame-rate clip: r_frame_rate !== avg_frame_rate accepted natively
    const vfrMeta = await inspectMediaWithFfprobe(vidOnly, "video", {
      executor: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "1.500", size: "12345" },
          streams: [
            {
              codec_type: "video",
              codec_name: "h264",
              width: 1080,
              height: 1920,
              pix_fmt: "yuv420p",
              r_frame_rate: "60/1",
              avg_frame_rate: "29450/1000",
              duration: "1.500",
            },
          ],
        }),
      }),
    });
    assert.equal(vfrMeta.isVariableFrameRate, true);
    assert.deepEqual(vfrMeta.avgFrameRate, { numerator: 29450, denominator: 1000 });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("2. FFprobe handles missing executable, timeout, non-zero exit, malformed JSON, and missing stream kind", async () => {
  const errMissing = Object.assign(new Error("spawn ffprobe ENOENT"), { code: "ENOENT" });
  await assert.rejects(
    () =>
      inspectMediaWithFfprobe("clip.mp4", "video", {
        executor: async () => {
          throw errMissing;
        },
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_FFPROBE_UNAVAILABLE"
  );

  await assert.rejects(
    () =>
      inspectMediaWithFfprobe("clip.mp4", "video", {
        timeoutMs: 100,
        executor: async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true }),
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_FFPROBE_TIMEOUT"
  );

  await assert.rejects(
    () =>
      inspectMediaWithFfprobe("corrupt.mp4", "video", {
        executor: async () => ({
          exitCode: 1,
          stdout: "",
          stderr: "Invalid data found when processing input",
        }),
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_MEDIA_CORRUPT_FFPROBE"
  );

  await assert.rejects(
    () =>
      inspectMediaWithFfprobe("badjson.mp4", "video", {
        executor: async () => ({ exitCode: 0, stdout: "{not-json", stderr: "" }),
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_FFPROBE_FAILED"
  );

  await assert.rejects(
    () =>
      inspectMediaWithFfprobe("audio-only.mp4", "video", {
        executor: async () => ({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            format: { format_name: "mp4", duration: "1.0", size: "1000" },
            streams: [{ codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 }],
          }),
        }),
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_UNSUPPORTED_MEDIA_CODEC"
  );
});

test("3. Filesystem/DB consistency: DB registration failure rolls back new blob, missing/corrupt blobs detected without repair", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-asset-consistency-"));
  const dataDir = join(tempRoot, "engine-data");

  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);
    const wavFixture = resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav");
    const { sha256: wavSha } = await computeFileSha256(wavFixture);
    const expectedBlobPath = join(dataDir, getBlobStorageRelpath(wavSha));

    // A: Simulated DB registration failure after file placement removes the newly placed blob cleanly
    const failingRepoProxy = {
      getAssetBySha256: (s: string) => repos.assets.getAssetBySha256(s),
      registerAsset: () => {
        throw new EngineError({
          code: "ERR_DB_CONSTRAINT_VIOLATION",
          category: "database",
          stage: "db",
          retryable: false,
          message: "Simulated registration failure",
        });
      },
    } as unknown as typeof repos.assets;

    await assert.rejects(
      () => ingestLocalAsset(failingRepoProxy, { dataDir, sourcePath: wavFixture }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_CONSTRAINT_VIOLATION"
    );
    assert.equal(existsSync(expectedBlobPath), false);

    // B: Normal ingest followed by external file corruption -> detected, NOT silently overwritten or repaired
    const ok = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: wavFixture });
    const verifiedOk = await verifyStoredAsset(repos.assets, { assetId: ok.asset.id }, { dataDir, probeMedia: true });
    assert.equal(verifiedOk.status, "ok");

    // Flip 1 byte in stored blob without altering length -> hash_mismatch
    const originalBytes = readFileSync(ok.storageAbsPath);
    const corruptedSameLen = Buffer.from(originalBytes);
    corruptedSameLen[corruptedSameLen.length - 1]! ^= 0xff;
    writeFileSync(ok.storageAbsPath, corruptedSameLen);

    const hashCheck = await verifyStoredAsset(repos.assets, { assetId: ok.asset.id }, { dataDir });
    assert.equal(hashCheck.status, "hash_mismatch");

    // Re-ingesting healthy source refuses to overwrite the corrupted stored blob
    await assert.rejects(
      () => ingestLocalAsset(repos.assets, { dataDir, sourcePath: wavFixture }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_CORRUPT"
    );
    assert.deepEqual(readFileSync(ok.storageAbsPath), corruptedSameLen);

    // C: Missing stored file detected cleanly
    unlinkSync(ok.storageAbsPath);
    const missingCheck = await verifyStoredAsset(repos.assets, { assetId: ok.asset.id }, { dataDir });
    assert.equal(missingCheck.status, "missing_file");
    await assert.rejects(
      () => getVerifiedAssetFilePath(repos.assets, ok.asset.id, { dataDir }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_MISSING"
    );
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("4. Orphaned files, shared project assets, and safe reconciliation cleanup", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-asset-reconcile-"));
  const dataDir = join(tempRoot, "engine-data");
  const { db } = openEngineDatabase({ dataDir });

  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    const p1 = repos.projects.createProject({
      id: "proj-shared-1",
      title: "Shared 1",
      originKind: "standalone_spec",
      runMode: "draft_preview",
    });
    const p2 = repos.projects.createProject({
      id: "proj-shared-2",
      title: "Shared 2",
      originKind: "standalone_spec",
      runMode: "draft_preview",
    });

    const wav1 = resolve(process.cwd(), "fixtures/audio/sfx-1-pop.wav");
    const wav2 = resolve(process.cwd(), "fixtures/audio/vo-1.wav");
    const shared = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: wav1 });
    const missingFileAsset = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: wav2 });
    unlinkSync(missingFileAsset.storageAbsPath);

    repos.assets.bindAssetToProject({
      projectId: p1.id,
      assetId: shared.asset.id,
      sourceAssetKey: "sfx-pop",
      roleKind: "sfx",
    });
    repos.assets.bindAssetToProject({
      projectId: p2.id,
      assetId: shared.asset.id,
      sourceAssetKey: "sfx-pop",
      roleKind: "sfx",
    });

    // Unbinding p1 leaves shared asset referenced by p2 and physical file untouched
    assert.equal(repos.assets.unbindAssetFromProject(p1.id, "sfx-pop"), true);
    assert.equal(repos.assets.countAssetReferences(shared.asset.id).total, 1);

    // Create 1 stale orphan tmp file, 1 fresh active tmp file, and 1 unindexed orphan blob
    const staleTmp = join(dataDir, "assets/tmp/ingest-old.tmp");
    const activeTmp = join(dataDir, "assets/tmp/ingest-active.tmp");
    const orphanSha = "e".repeat(64);
    const orphanBlob = join(dataDir, getBlobStorageRelpath(orphanSha));
    mkdirSync(dirname(orphanBlob), { recursive: true });
    writeFileSync(staleTmp, "stale");
    writeFileSync(activeTmp, "active");
    writeFileSync(orphanBlob, "orphan-blob");

    const nowMs = Date.now();
    const pastSec = (nowMs - 60 * 60_000) / 1000;
    utimesSync(staleTmp, pastSec, pastSec);
    utimesSync(orphanBlob, pastSec, pastSec);

    const report1 = reconcileAssetStorage(repos.assets, {
      dataDir,
      nowMs,
      staleTempMinAgeMs: 15 * 60_000,
      cleanupStaleTempFiles: true,
      deleteOrphanedBlobs: false,
    });

    assert.equal(report1.missingStoredFiles.length, 1);
    assert.equal(report1.missingStoredFiles[0]!.id, missingFileAsset.asset.id);
    assert.equal(report1.deletedTempFiles.length, 1);
    assert.equal(report1.skippedActiveTempFiles.length, 1);
    assert.equal(report1.orphanedStoredFiles.length, 1);
    assert.equal(report1.deletedOrphanedFiles.length, 0);

    // Now opt-in orphan blob deletion preserves shared valid blob and active tmp file
    const report2 = reconcileAssetStorage(repos.assets, {
      dataDir,
      nowMs,
      staleTempMinAgeMs: 15 * 60_000,
      staleOrphanBlobMinAgeMs: 15 * 60_000,
      deleteOrphanedBlobs: true,
    });
    assert.equal(report2.deletedOrphanedFiles.length, 1);
    assert.equal((await verifyStoredAsset(repos.assets, { assetId: shared.asset.id }, { dataDir })).status, "ok");

    // Pre-existing valid unindexed blob can be adopted cleanly into SQLite on ingest
    const validPreexistingBytes = join(tempRoot, "adopt.txt");
    writeFileSync(validPreexistingBytes, "adopt me cleanly", "utf8");
    const { sha256: adoptSha } = await computeFileSha256(validPreexistingBytes);
    const adoptBlob = join(dataDir, getBlobStorageRelpath(adoptSha));
    mkdirSync(dirname(adoptBlob), { recursive: true });
    writeFileSync(adoptBlob, "adopt me cleanly", "utf8");

    const adopted = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: validPreexistingBytes });
    assert.equal(adopted.repairedMissingDbFromValidBlob, true);
    assert.equal(adopted.deduplicated, false);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
