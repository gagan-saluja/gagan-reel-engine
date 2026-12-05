import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { bundle } from "@remotion/bundler";
import { renderMedia, renderStill, selectComposition } from "@remotion/renderer";

const ROOT = process.cwd();
const ENTRY_POINT = resolve(ROOT, "spikes/remotion/src/index.ts");
const PUBLIC_DIR = resolve(ROOT, "spikes/remotion/public");
const OUT_DIR = resolve(ROOT, "out/spike-remotion");
const CONCURRENCY = 2;
const TARGET_FRAME = 150;

mkdirSync(OUT_DIR, { recursive: true });

function memorySnapshotMb() {
  const mem = process.memoryUsage();
  return {
    rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
    heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    externalMb: Math.round((mem.external / 1024 / 1024) * 10) / 10,
  };
}

function runProcess(bin: string, args: string[]) {
  const res = spawnSync(bin, args, { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`${bin} ${args.join(" ")} failed (exit ${res.status}):\n${res.stderr}`);
  }
  return res;
}

async function main() {
  console.log("=== Stage 0 Spike A: Remotion Programmatic Render & Parity Check ===");
  const memStart = memorySnapshotMb();

  const tBundle0 = performance.now();
  const serveUrl = await bundle({
    entryPoint: ENTRY_POINT,
    publicDir: PUBLIC_DIR,
  });
  const bundleMs = Math.round(performance.now() - tBundle0);
  console.log(`Bundled in ${bundleMs}ms -> ${serveUrl}`);

  const composition = await selectComposition({
    serveUrl,
    id: "InfographicSpike",
  });

  const videoPath = resolve(OUT_DIR, "infographic-spike.mp4");
  const tRender0 = performance.now();
  await renderMedia({
    composition,
    serveUrl,
    codec: "h264",
    crf: 18,
    pixelFormat: "yuv420p",
    imageFormat: "jpeg",
    concurrency: CONCURRENCY,
    timeoutInMilliseconds: 120000,
    overwrite: true,
    outputLocation: videoPath,
    onProgress: ({ progress }) => {
      const pct = Math.round(progress * 100);
      if (pct % 25 === 0) process.stdout.write(`  render progress: ${pct}%\r`);
    },
  });
  const renderMs = Math.round(performance.now() - tRender0);
  console.log(`\nRendered MP4 in ${renderMs}ms -> ${videoPath}`);

  const stillPath = resolve(OUT_DIR, `frame-${TARGET_FRAME}-still.png`);
  const tStill0 = performance.now();
  await renderStill({
    composition,
    serveUrl,
    output: stillPath,
    frame: TARGET_FRAME,
    imageFormat: "png",
    overwrite: true,
    timeoutInMilliseconds: 120000,
  });
  const stillMs = Math.round(performance.now() - tStill0);
  console.log(`Rendered PNG still (frame ${TARGET_FRAME}) in ${stillMs}ms -> ${stillPath}`);

  const extractedFramePath = resolve(OUT_DIR, `frame-${TARGET_FRAME}-mp4.png`);
  runProcess("ffmpeg", [
    "-y",
    "-i", videoPath,
    "-vf", `select=eq(n\\,${TARGET_FRAME})`,
    "-frames:v", "1",
    extractedFramePath,
  ]);

  const probeRes = runProcess("ffprobe", [
    "-v", "error",
    "-show_format",
    "-show_streams",
    "-of", "json",
    videoPath,
  ]);
  const probeData = JSON.parse(probeRes.stdout);

  // Compare PNG still vs MP4-extracted frame using FFmpeg PSNR & SSIM
  const cmpRes = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-i", extractedFramePath,
      "-i", stillPath,
      "-filter_complex", "[0:v][1:v]ssim;[0:v][1:v]psnr",
      "-f", "null",
      "-",
    ],
    { encoding: "utf8" }
  );
  const ssimMatch = cmpRes.stderr.match(/All:(\d+(?:\.\d+)?)/);
  const psnrMatch = cmpRes.stderr.match(/average:(\d+(?:\.\d+)?|inf)/i);
  const byteExact = readFileSync(stillPath).equals(readFileSync(extractedFramePath));

  const memEnd = memorySnapshotMb();

  const report = {
    executedAt: new Date().toISOString(),
    composition: {
      id: composition.id,
      width: composition.width,
      height: composition.height,
      fps: composition.fps,
      durationInFrames: composition.durationInFrames,
    },
    renderSettings: {
      concurrency: CONCURRENCY,
      codec: "h264",
      crf: 18,
      pixelFormat: "yuv420p",
      imageFormat: "jpeg",
    },
    timingsMs: {
      bundleMs,
      renderMediaMs: renderMs,
      renderStillMs: stillMs,
    },
    memoryMb: {
      start: memStart,
      end: memEnd,
    },
    ffprobe: probeData,
    parityComparison: {
      targetFrame: TARGET_FRAME,
      stillPath,
      extractedFramePath,
      byteExact,
      ssimAll: ssimMatch ? Number(ssimMatch[1]) : null,
      psnrAverageDb: psnrMatch ? psnrMatch[1] : null,
      rawStderrTail: cmpRes.stderr.trim().split(/\r?\n/).slice(-6),
    },
  };

  const reportPath = resolve(OUT_DIR, "report.json");
  writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
  console.log("Parity comparison:", report.parityComparison);
  console.log(`Report saved: ${reportPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
