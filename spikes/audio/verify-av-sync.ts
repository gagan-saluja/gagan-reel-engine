import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";
import { frameToMs, DEFAULT_FPS, DEFAULT_SAMPLE_RATE } from "./clock.js";
import { measureAudioMetrics, renderMixedAudioStem, type AudioClipSpec } from "./ffmpeg-mixer.js";
import { MARKER_FRAMES } from "./src/SyncMarkerReel.js";

const ROOT = process.cwd();
const ENTRY = resolve(ROOT, "spikes/audio/src/index.ts");
const PUBLIC_DIR = resolve(ROOT, "fixtures/audio");
const OUT_DIR = resolve(ROOT, "out/spike-audio/av-sync");
mkdirSync(OUT_DIR, { recursive: true });

function runCmd(bin: string, args: string[]) {
  const t0 = performance.now();
  const res = spawnSync(bin, args, { encoding: "utf8" });
  const durationMs = Math.round(performance.now() - t0);
  if (res.status !== 0) {
    throw new Error(`${bin} ${args.join(" ")} failed:\n${res.stderr}`);
  }
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", durationMs };
}

function ffprobeStreams(mp4Path: string) {
  const res = runCmd("ffprobe", [
    "-v", "error",
    "-show_format",
    "-show_streams",
    "-of", "json",
    mp4Path,
  ]);
  const data = JSON.parse(res.stdout);
  const video = (data.streams ?? []).find((s: { codec_type: string }) => s.codec_type === "video");
  const audio = (data.streams ?? []).find((s: { codec_type: string }) => s.codec_type === "audio");
  return {
    formatDurationSec: Number(data.format?.duration ?? 0),
    video: video
      ? {
          codec: video.codec_name,
          width: Number(video.width),
          height: Number(video.height),
          rFrameRate: video.r_frame_rate,
          avgFrameRate: video.avg_frame_rate,
          nbFrames: Number(video.nb_frames),
          durationSec: Number(video.duration),
        }
      : null,
    audio: audio
      ? {
          codec: audio.codec_name,
          sampleRate: Number(audio.sample_rate),
          channels: Number(audio.channels),
          channelLayout: audio.channel_layout,
          nbFrames: Number(audio.nb_frames),
          initialPadding: Number(audio.initial_padding ?? 0),
          durationSec: Number(audio.duration),
        }
      : null,
  };
}

/** Extracts per-frame YAVG luma from an MP4 via FFmpeg signalstats to pinpoint exact white flash frames. */
function detectVisualFlashFrames(mp4Path: string): Array<{ frame: number; yavg: number }> {
  const res = runCmd("ffmpeg", [
    "-hide_banner",
    "-i", mp4Path,
    "-vf", "signalstats,metadata=print:file=-",
    "-f", "null", "-",
  ]);
  const flashes: Array<{ frame: number; yavg: number }> = [];
  let currentFrame = -1;
  for (const line of res.stdout.split(/\r?\n/)) {
    const fMatch = line.match(/frame:(\d+)/);
    if (fMatch) {
      currentFrame = Number(fMatch[1]);
      continue;
    }
    const yMatch = line.match(/lavfi\.signalstats\.YAVG=([\d.]+)/);
    if (yMatch && currentFrame >= 0) {
      const yavg = Number(yMatch[1]);
      if (yavg > 170) {
        flashes.push({ frame: currentFrame, yavg });
      }
    }
  }
  return flashes;
}

/** Reads mono 16-bit PCM WAV data starting after the 'data' chunk. */
function readWavMonoSamples(wavPath: string): Int16Array {
  const buf = readFileSync(wavPath);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === "data") {
      const dataStart = offset + 8;
      const sampleCount = Math.floor(Math.min(chunkSize, buf.length - dataStart) / 2);
      const out = new Int16Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        out[i] = buf.readInt16LE(dataStart + i * 2);
      }
      return out;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  throw new Error(`No PCM data chunk found in ${wavPath}`);
}

/** Goertzel 1kHz magnitude in a 5ms window (240 samples @ 48kHz -> exact integer bin k=5). */
function goertzel1kHz(samples: Int16Array, startIdx: number, winLen = 240, sampleRate = 48000): number {
  const k = Math.round((winLen * 1000) / sampleRate);
  const omega = (2 * Math.PI * k) / winLen;
  const coeff = 2 * Math.cos(omega);
  let q0 = 0;
  let q1 = 0;
  let q2 = 0;
  const end = Math.min(samples.length, startIdx + winLen);
  for (let i = startIdx; i < end; i++) {
    q0 = coeff * q1 - q2 + samples[i]! / 32768;
    q2 = q1;
    q1 = q0;
  }
  return Math.sqrt(Math.max(0, q1 * q1 + q2 * q2 - q1 * q2 * coeff));
}

function measureSyncForMp4(mp4Path: string, label: string) {
  const probe = ffprobeStreams(mp4Path);
  const metrics = measureAudioMetrics(mp4Path);
  const visualFlashes = detectVisualFlashFrames(mp4Path);

  const decodedWav = resolve(OUT_DIR, `${label}-decoded-48k.wav`);
  runCmd("ffmpeg", [
    "-y",
    "-i", mp4Path,
    "-vn", "-ac", "1", "-ar", String(DEFAULT_SAMPLE_RATE), "-c:a", "pcm_s16le",
    decodedWav,
  ]);
  const samples = readWavMonoSamples(decodedWav);

  const hopSamples = 48; // 1 ms step @ 48kHz
  const winLen = 240; // 5 ms window

  const markers = MARKER_FRAMES.map((targetFrame) => {
    const scheduledMs = frameToMs(targetFrame, DEFAULT_FPS);
    const visualMatch = visualFlashes.find((vf) => Math.abs(vf.frame - targetFrame) <= 2) ?? null;
    const visualMs = visualMatch ? frameToMs(visualMatch.frame, DEFAULT_FPS) : null;

    const searchStart = Math.max(0, Math.round(((scheduledMs - 120) * DEFAULT_SAMPLE_RATE) / 1000));
    const searchEnd = Math.min(
      samples.length - winLen,
      Math.round(((scheduledMs + 120) * DEFAULT_SAMPLE_RATE) / 1000)
    );

    const envelope: Array<{ sampleIdx: number; mag: number }> = [];
    let peakMag = 0;
    for (let s = searchStart; s <= searchEnd; s += hopSamples) {
      const mag = goertzel1kHz(samples, s, winLen, DEFAULT_SAMPLE_RATE);
      if (mag > peakMag) peakMag = mag;
      envelope.push({ sampleIdx: s, mag });
    }

    const threshold = peakMag * 0.3;
    let onsetSample: number | null = null;
    for (let idx = 0; idx < envelope.length - 2; idx++) {
      if (
        envelope[idx]!.mag >= threshold &&
        envelope[idx + 1]!.mag >= threshold &&
        envelope[idx + 2]!.mag >= threshold
      ) {
        onsetSample = envelope[idx]!.sampleIdx;
        break;
      }
    }

    const measuredAudioMs =
      onsetSample !== null ? Number(((onsetSample * 1000) / DEFAULT_SAMPLE_RATE).toFixed(2)) : null;
    const deltaMs =
      measuredAudioMs !== null && visualMs !== null
        ? Number((measuredAudioMs - visualMs).toFixed(2))
        : null;
    const deltaFrames = deltaMs !== null ? Number((deltaMs / (1000 / DEFAULT_FPS)).toFixed(3)) : null;

    return {
      targetFrame,
      scheduledMs: Number(scheduledMs.toFixed(2)),
      measuredVisualFrame: visualMatch?.frame ?? null,
      measuredVisualYavg: visualMatch?.yavg ?? null,
      measuredVisualMs: visualMs !== null ? Number(visualMs.toFixed(2)) : null,
      measuredAudioSample: onsetSample,
      measuredAudioMs,
      peak1kHzMag: Number(peakMag.toFixed(2)),
      audioMinusVisualMs: deltaMs,
      audioMinusVisualFrames: deltaFrames,
      withinPlusMinusOneFrame: deltaFrames !== null && Math.abs(deltaFrames) <= 1.0,
    };
  });

  return { probe, metrics, visualFlashes, markers };
}

async function main() {
  console.log("=== Stage 0.5 A/V Sync Comparison: Remotion Audio vs Hybrid (Remotion Video + FFmpeg Audio) ===");

  const tBundle0 = performance.now();
  const serveUrl = await bundle({
    entryPoint: ENTRY,
    publicDir: PUBLIC_DIR,
  });
  const bundleMs = Math.round(performance.now() - tBundle0);

  // --- Approach A: Remotion-only Audio Mixing ---
  const remotionOut = resolve(OUT_DIR, "approach-a-remotion-audio.mp4");
  const compA = await selectComposition({
    serveUrl,
    id: "SyncMarkerReel",
    inputProps: { enableRemotionAudio: true },
  });
  const memA0 = process.memoryUsage().rss;
  const tRenderA0 = performance.now();
  await renderMedia({
    composition: compA,
    serveUrl,
    inputProps: { enableRemotionAudio: true },
    codec: "h264",
    crf: 18,
    pixelFormat: "yuv420p",
    imageFormat: "jpeg",
    concurrency: 2,
    timeoutInMilliseconds: 120000,
    overwrite: true,
    outputLocation: remotionOut,
  });
  const renderAMs = Math.round(performance.now() - tRenderA0);
  const memA1 = process.memoryUsage().rss;

  // --- Approach C: Hybrid (Remotion Visuals Only + FFmpeg Mastered Audio Stem + Mux) ---
  const hybridVisual = resolve(OUT_DIR, "approach-c-visual-only.mp4");
  const compC = await selectComposition({
    serveUrl,
    id: "SyncMarkerReel",
    inputProps: { enableRemotionAudio: false },
  });
  const tRenderC0 = performance.now();
  await renderMedia({
    composition: compC,
    serveUrl,
    inputProps: { enableRemotionAudio: false },
    codec: "h264",
    crf: 18,
    pixelFormat: "yuv420p",
    imageFormat: "jpeg",
    muted: true,
    concurrency: 2,
    timeoutInMilliseconds: 120000,
    overwrite: true,
    outputLocation: hybridVisual,
  });
  const renderCMs = Math.round(performance.now() - tRenderC0);

  const hybridStemWav = resolve(OUT_DIR, "approach-c-master-stem.wav");
  const clips: AudioClipSpec[] = [
    { id: "vo-1", path: resolve(PUBLIC_DIR, "vo-1.wav"), role: "vo", startMs: 500, trimStartMs: 250, durationMs: 3500, volume: 0.95, fadeInMs: 20, fadeOutMs: 30 },
    { id: "vo-2", path: resolve(PUBLIC_DIR, "vo-2.wav"), role: "vo", startMs: 6000, durationMs: 3000, volume: 0.95, fadeInMs: 20, fadeOutMs: 30 },
    { id: "music", path: resolve(PUBLIC_DIR, "music-bed.mp3"), role: "music", startMs: 0, durationMs: 12000, volume: 0.18, fadeInMs: 400, fadeOutMs: 900 },
    { id: "sfx-1", path: resolve(PUBLIC_DIR, "sfx-1-pop.wav"), role: "sfx", startMs: 500, volume: 0.35 },
    { id: "sfx-2", path: resolve(PUBLIC_DIR, "sfx-2-riser.wav"), role: "sfx", startMs: 5550, volume: 0.35 },
    { id: "sfx-3", path: resolve(PUBLIC_DIR, "sfx-3-impact.wav"), role: "sfx", startMs: 6000, volume: 0.4 },
    ...MARKER_FRAMES.map((mf) => ({
      id: `marker-${mf}`,
      path: resolve(PUBLIC_DIR, "sync-beep-1khz.wav"),
      role: "marker" as const,
      startMs: frameToMs(mf, DEFAULT_FPS),
      volume: 0.95,
    })),
  ];

  const stemRes = renderMixedAudioStem({
    clips,
    outputPath: hybridStemWav,
    options: {
      totalDurationMs: 12000,
      sampleRate: DEFAULT_SAMPLE_RATE,
      ducking: { enabled: true, mode: "sidechain", attackMs: 35, releaseMs: 250 },
      loudnorm: { enabled: true, twoPass: true, targetI: -14, targetTp: -1.2, targetLra: 7 },
    },
  });

  const hybridFinal = resolve(OUT_DIR, "approach-c-hybrid-final.mp4");
  const muxRes = runCmd("ffmpeg", [
    "-y",
    "-i", hybridVisual,
    "-i", hybridStemWav,
    "-map", "0:v:0",
    "-map", "1:a:0",
    "-c:v", "copy",
    "-c:a", "aac",
    "-b:a", "192k",
    "-ar", String(DEFAULT_SAMPLE_RATE),
    "-movflags", "+faststart",
    hybridFinal,
  ]);

  const evalA = measureSyncForMp4(remotionOut, "approach-a");
  const evalC = measureSyncForMp4(hybridFinal, "approach-c");

  const report = {
    executedAt: new Date().toISOString(),
    timingsMs: {
      bundleMs,
      approachA_remotionRenderMs: renderAMs,
      approachC_remotionVisualMs: renderCMs,
      approachC_ffmpegAudioMixAndLoudnormMs: stemRes.durationMs,
      approachC_muxMs: muxRes.durationMs,
      approachC_totalMs: renderCMs + stemRes.durationMs + muxRes.durationMs,
    },
    nodeMemoryRssMb: {
      beforeRenderA: Math.round((memA0 / 1024 / 1024) * 10) / 10,
      afterRenderA: Math.round((memA1 / 1024 / 1024) * 10) / 10,
      afterHybrid: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
    },
    approachA_remotionOnly: evalA,
    approachC_hybrid: evalC,
  };

  const reportPath = resolve(OUT_DIR, "av-sync-report.json");
  writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");

  console.log("\n=== Approach A (Remotion-Only Audio) Markers ===");
  console.table(evalA.markers.map((m) => ({
    frame: m.targetFrame,
    visFrame: m.measuredVisualFrame,
    audioMs: m.measuredAudioMs,
    visMs: m.measuredVisualMs,
    deltaMs: m.audioMinusVisualMs,
    deltaFrames: m.audioMinusVisualFrames,
    pass: m.withinPlusMinusOneFrame,
  })));
  console.log("Approach A metrics:", evalA.metrics);

  console.log("\n=== Approach C (Hybrid Remotion Video + FFmpeg Audio) Markers ===");
  console.table(evalC.markers.map((m) => ({
    frame: m.targetFrame,
    visFrame: m.measuredVisualFrame,
    audioMs: m.measuredAudioMs,
    visMs: m.measuredVisualMs,
    deltaMs: m.audioMinusVisualMs,
    deltaFrames: m.audioMinusVisualFrames,
    pass: m.withinPlusMinusOneFrame,
  })));
  console.log("Approach C metrics:", evalC.metrics);
  console.log(`\nReport saved: ${reportPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
