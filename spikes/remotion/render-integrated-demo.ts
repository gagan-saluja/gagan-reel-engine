import { spawnSync } from "node:child_process";
import { mkdirSync, openSync, readSync, statSync, closeSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";

const ROOT = process.cwd();
const ENTRY_POINT = resolve(ROOT, "spikes/remotion/src/index.ts");
const PUBLIC_DIR = resolve(ROOT, "spikes/remotion/public");
const AUDIO_REL = "audio/demo-bed.wav";
const AUDIO_PATH = resolve(PUBLIC_DIR, AUDIO_REL);
const OUT_DIR = resolve(ROOT, "out/integrated-demo");
const FRAMES_DIR = resolve(OUT_DIR, "frames");
const CONCURRENCY = 2;

mkdirSync(resolve(PUBLIC_DIR, "audio"), { recursive: true });
mkdirSync(FRAMES_DIR, { recursive: true });

function runProcess(bin: string, args: string[]) {
  const res = spawnSync(bin, args, { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`${bin} ${args.join(" ")} failed (exit ${res.status}):\n${res.stderr}`);
  }
  return res;
}

function checkFaststart(filePath: string) {
  const size = statSync(filePath).size;
  const fd = openSync(filePath, "r");
  const buf = Buffer.alloc(8);
  let offset = 0;
  let moovOffset: number | null = null;
  let mdatOffset: number | null = null;
  try {
    while (offset + 8 <= size) {
      readSync(fd, buf, 0, 8, offset);
      const boxSize = buf.readUInt32BE(0);
      const boxType = buf.toString("ascii", 4, 8);
      if (boxType === "moov" && moovOffset === null) moovOffset = offset;
      if (boxType === "mdat" && mdatOffset === null) mdatOffset = offset;
      if (boxSize < 8) break;
      offset += boxSize;
    }
  } finally {
    closeSync(fd);
  }
  return {
    moovOffset,
    mdatOffset,
    faststart: moovOffset !== null && mdatOffset !== null && moovOffset < mdatOffset,
  };
}

async function main() {
  console.log("=== Stage 0 Integrated Vertical Infographic Demo ===");

  // 1. Generate a 13s warm harmonic audio bed with smooth fade-in and fade-out
  runProcess("ffmpeg", [
    "-y",
    "-f", "lavfi",
    "-i",
    "aevalsrc='0.18*sin(2*PI*220*t)+0.12*sin(2*PI*277.18*t)+0.10*sin(2*PI*329.63*t)+0.06*sin(2*PI*440*t)*(0.5+0.5*sin(2*PI*2*t))':s=48000:d=13",
    "-af", "afade=t=in:st=0:d=0.5,afade=t=out:st=12.1:d=0.9",
    "-c:a", "pcm_s16le",
    AUDIO_PATH,
  ]);
  console.log(`Generated audio bed -> ${AUDIO_PATH}`);

  // 2. Bundle and render Remotion composition with audio bed
  const tBundle0 = performance.now();
  const serveUrl = await bundle({
    entryPoint: ENTRY_POINT,
    publicDir: PUBLIC_DIR,
  });
  const bundleMs = Math.round(performance.now() - tBundle0);

  const inputProps = { audioSrc: AUDIO_REL };
  const composition = await selectComposition({
    serveUrl,
    id: "IntegratedReelDemo",
    inputProps,
  });

  const rawMp4 = resolve(OUT_DIR, "demo-raw.mp4");
  const tRender0 = performance.now();
  await renderMedia({
    composition,
    serveUrl,
    inputProps,
    codec: "h264",
    crf: 18,
    pixelFormat: "yuv420p",
    imageFormat: "jpeg",
    concurrency: CONCURRENCY,
    timeoutInMilliseconds: 120000,
    overwrite: true,
    outputLocation: rawMp4,
  });
  const renderMs = Math.round(performance.now() - tRender0);
  console.log(`Rendered raw MP4 in ${renderMs}ms -> ${rawMp4}`);

  // 3. Master audio to -14 LUFS + AAC 192k + faststart via FFmpeg
  const finalMp4 = resolve(OUT_DIR, "demo-final.mp4");
  const tMaster0 = performance.now();
  runProcess("ffmpeg", [
    "-y",
    "-i", rawMp4,
    "-c:v", "copy",
    "-af", "loudnorm=I=-14:TP=-1.2:LRA=7",
    "-c:a", "aac",
    "-b:a", "192k",
    "-ar", "48000",
    "-movflags", "+faststart",
    finalMp4,
  ]);
  const masterMs = Math.round(performance.now() - tMaster0);
  console.log(`Mastered final MP4 in ${masterMs}ms -> ${finalMp4}`);

  // 4. Verify with ffprobe, ebur128, faststart check, and sample verification frames
  const probeRes = runProcess("ffprobe", [
    "-v", "error",
    "-show_format",
    "-show_streams",
    "-of", "json",
    finalMp4,
  ]);
  const probeData = JSON.parse(probeRes.stdout);

  const eburRes = runProcess("ffmpeg", [
    "-hide_banner",
    "-i", finalMp4,
    "-af", "ebur128=peak=true",
    "-f", "null", "-",
  ]);
  const iMatch = eburRes.stderr.match(/Integrated loudness:\s+I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/i);
  const lraMatch = eburRes.stderr.match(/Loudness range:\s+LRA:\s+(-?\d+(?:\.\d+)?)\s+LU/i);
  const tpMatch = eburRes.stderr.match(/True peak:\s+Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/i);
  const faststart = checkFaststart(finalMp4);

  for (const frameNum of [45, 105, 195, 340]) {
    runProcess("ffmpeg", [
      "-y",
      "-i", finalMp4,
      "-vf", `select=eq(n\\,${frameNum}),scale=540:-1`,
      "-frames:v", "1",
      resolve(FRAMES_DIR, `frame-${String(frameNum).padStart(3, "0")}.png`),
    ]);
  }

  const report = {
    executedAt: new Date().toISOString(),
    timingsMs: { bundleMs, renderMs, masterMs },
    finalOutput: finalMp4,
    faststart,
    ebur128: {
      integratedLufs: iMatch ? Number(iMatch[1]) : null,
      lra: lraMatch ? Number(lraMatch[1]) : null,
      truePeakDbtp: tpMatch ? Number(tpMatch[1]) : null,
    },
    ffprobe: probeData,
  };
  writeFileSync(resolve(OUT_DIR, "report.json"), JSON.stringify(report, null, 2), "utf8");
  console.log("Integrated demo report:", {
    timingsMs: report.timingsMs,
    ebur128: report.ebur128,
    faststart: report.faststart,
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
