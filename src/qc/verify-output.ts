import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import type { QcCheck, QcReport, TimelineIRV1 } from "../contracts/index.js";
import { runFfmpegCommand, type FfmpegExecutor } from "../audio/ffmpeg-exec.js";
import type { RenderPlanV1 } from "../render/planner.js";

export interface RawFfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  initial_padding?: number;
  duration?: string;
  nb_frames?: string;
  nb_read_frames?: string;
  start_pts?: number;
  start_time?: string;
}

export interface RawFfprobeOutput {
  format?: {
    filename?: string;
    format_name?: string;
    duration?: string;
    size?: string;
  };
  streams?: RawFfprobeStream[];
}

export interface AudioAnalysisMetrics {
  integratedLufs: number;
  truePeakDbtp: number;
  meanVolumeDb: number;
  maxVolumeDb: number;
  silenceTotalSec: number;
}

export interface SampledVisualFrameMetric {
  frameIndex: number;
  yMin: number;
  yAvg: number;
  yMax: number;
  satAvg: number;
}

export interface FaststartAtomInspection {
  moovOffset: number | null;
  mdatOffset: number | null;
  isFaststart: boolean;
}

export interface ExtractedOutputTelemetry {
  fileSizeBytes: number;
  formatName: string;
  containerDurationMs: number;
  faststart: FaststartAtomInspection;
  video: {
    codec: string;
    pixFmt: string | null;
    width: number;
    height: number;
    rFps: string;
    avgFps: string;
    actualFrameCount: number;
    actualDurationMs: number;
    startTimeMs: number;
  } | null;
  audio: {
    codec: string;
    sampleRateHz: number;
    channels: number;
    initialPadding: number;
    actualDurationMs: number;
    startTimeMs: number;
    analysis: AudioAnalysisMetrics;
  } | null;
  sampledFrames: SampledVisualFrameMetric[];
  requestedSampleCount?: number;
}

export interface QcEvaluationInput {
  telemetry: ExtractedOutputTelemetry;
  expectedWidth: number;
  expectedHeight: number;
  expectedFps: { numerator: number; denominator: number };
  expectedPixelFormat: string;
  expectedTotalFrames: number;
  expectedDurationMs: number;
  expectAudio: boolean;
  audioTrackTypes?: ReadonlyArray<TimelineIRV1["audioClips"][number]["track"]>;
  loudnormEnabled: boolean;
  targetLufs?: number;
  maxTruePeakDbtp?: number;
}

export interface QcVerificationResult {
  report: QcReport;
  telemetry: ExtractedOutputTelemetry;
  warnings: string[];
  errors: string[];
}

function parseRationalFps(raw: string | undefined): number {
  if (!raw) return 0;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 && Number.isFinite(num) ? num / den : 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function parseDbToken(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "-inf" || trimmed === "inf") {
    return trimmed.startsWith("-") ? -120 : 0;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Computes evenly distributed visual QC sample frame indices across `[0, totalFrames - 1]`.
 * Samples all frames for tiny outputs (`<= 5`), and scales cleanly up to 12 frames for long videos.
 */
export function computeVisualSampleIndices(totalFrames: number): number[] {
  const count = Math.max(1, Math.trunc(totalFrames));
  if (count <= 5) {
    return Array.from({ length: count }, (_, i) => i);
  }
  const targetSamples = Math.min(count, Math.max(5, Math.min(12, Math.ceil(count / 24))));
  const indices = new Set<number>();
  for (let i = 0; i < targetSamples; i++) {
    indices.add(Math.round((i * (count - 1)) / (targetSamples - 1)));
  }
  return Array.from(indices).sort((a, b) => a - b);
}

/**
 * Parses top-level ISO BMFF / MP4 atoms to check `moov` appears before `mdat` (`+faststart`).
 */
export function inspectMp4FaststartAtoms(filePath: string): FaststartAtomInspection {
  const size = statSync(filePath).size;
  const fd = openSync(filePath, "r");
  const header = Buffer.alloc(16);
  let offset = 0;
  let moovOffset: number | null = null;
  let mdatOffset: number | null = null;

  try {
    while (offset + 8 <= size) {
      const bytesRead = readSync(fd, header, 0, 16, offset);
      if (bytesRead < 8) break;
      const size32 = header.readUInt32BE(0);
      const boxType = header.toString("ascii", 4, 8);
      let boxSize = size32;
      if (size32 === 1 && bytesRead >= 16) {
        const hi = header.readUInt32BE(8);
        const lo = header.readUInt32BE(12);
        boxSize = hi * 2 ** 32 + lo;
      } else if (size32 === 0) {
        boxSize = size - offset;
      }
      if (boxType === "moov" && moovOffset === null) moovOffset = offset;
      if (boxType === "mdat" && mdatOffset === null) mdatOffset = offset;
      if (!Number.isFinite(boxSize) || boxSize < 8) break;
      offset += boxSize;
    }
  } finally {
    closeSync(fd);
  }

  return {
    moovOffset,
    mdatOffset,
    isFaststart: moovOffset !== null && mdatOffset !== null && moovOffset < mdatOffset,
  };
}

export function parseAudioAnalysisOutput(stderr: string): AudioAnalysisMetrics {
  const summaryMatch = stderr.match(
    /Integrated loudness:\s*\r?\n\s*I:\s*(-?\d+(?:\.\d+)?|-?inf)\s*LUFS[\s\S]*?True peak:\s*\r?\n\s*Peak:\s*(-?\d+(?:\.\d+)?|-?inf)\s*dBFS/i
  );
  const integratedLufs = summaryMatch ? parseDbToken(summaryMatch[1], -120) : -120;
  const truePeakDbtp = summaryMatch ? parseDbToken(summaryMatch[2], -120) : -120;

  const meanVolMatch = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?|-?inf)\s*dB/i);
  const maxVolMatch = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?|-?inf)\s*dB/i);

  const silenceMatches = [...stderr.matchAll(/silence_duration:\s*(\d+(?:\.\d+)?)/gi)];
  const silenceTotalSec = silenceMatches.reduce((acc, m) => acc + Number(m[1]), 0);

  return {
    integratedLufs,
    truePeakDbtp,
    meanVolumeDb: meanVolMatch ? parseDbToken(meanVolMatch[1], -120) : -120,
    maxVolumeDb: maxVolMatch ? parseDbToken(maxVolMatch[1], -120) : -120,
    silenceTotalSec: Number.isFinite(silenceTotalSec) ? silenceTotalSec : 0,
  };
}

export function parseSignalstatsOutput(stdout: string): SampledVisualFrameMetric[] {
  const blocks = stdout.split(/(?=frame:\d+)/g).filter((b) => b.trim().startsWith("frame:"));
  const results: SampledVisualFrameMetric[] = [];

  for (const block of blocks) {
    const frameMatch = block.match(/^frame:(\d+)/);
    const yMinMatch = block.match(/lavfi\.signalstats\.YMIN=(-?\d+(?:\.\d+)?)/);
    const yAvgMatch = block.match(/lavfi\.signalstats\.YAVG=(-?\d+(?:\.\d+)?)/);
    const yMaxMatch = block.match(/lavfi\.signalstats\.YMAX=(-?\d+(?:\.\d+)?)/);
    const satAvgMatch = block.match(/lavfi\.signalstats\.SATAVG=(-?\d+(?:\.\d+)?)/);
    if (frameMatch && yMinMatch && yAvgMatch && yMaxMatch) {
      results.push({
        frameIndex: Number(frameMatch[1]),
        yMin: Number(yMinMatch[1]),
        yAvg: Number(yAvgMatch[1]),
        yMax: Number(yMaxMatch[1]),
        satAvg: satAvgMatch ? Number(satAvgMatch[1]) : 0,
      });
    }
  }

  return results;
}

function isBlackSampledFrame(f: SampledVisualFrameMetric): boolean {
  return f.yMax <= 22 && f.yAvg <= 20 && f.satAvg <= 2;
}

/**
 * Pure deterministic QC evaluation over independently collected container/stream telemetry.
 */
export function evaluateQcMetrics(input: QcEvaluationInput): QcVerificationResult {
  const {
    telemetry,
    expectedWidth,
    expectedHeight,
    expectedFps,
    expectedPixelFormat,
    expectedTotalFrames,
    expectedDurationMs,
    expectAudio,
    audioTrackTypes,
    loudnormEnabled,
    targetLufs = -14,
    maxTruePeakDbtp = -0.3,
  } = input;

  if (!telemetry.video) {
    throw new Error("Cannot evaluate QC report without a probed video stream.");
  }

  const checks: QcCheck[] = [];
  const expectedFpsNumeric = expectedFps.numerator / expectedFps.denominator;
  const avgFpsNumeric = parseRationalFps(telemetry.video.avgFps);
  const rFpsNumeric = parseRationalFps(telemetry.video.rFps);
  const primaryFpsNumeric = avgFpsNumeric > 0 ? avgFpsNumeric : rFpsNumeric;

  // 1. Stream format, exact rational CFR vs VFR consistency & container faststart
  const isMp4 = telemetry.formatName.toLowerCase().includes("mp4");
  const pixelFormatCompatible =
    expectedPixelFormat === "yuv420p"
      ? telemetry.video.pixFmt === "yuv420p" || telemetry.video.pixFmt === "yuvj420p"
      : telemetry.video.pixFmt === expectedPixelFormat;

  // Tight tolerance (0.005) strictly separates 30/1 from 30000/1001 and 24/1 from 24000/1001
  const fpsMatchesExact =
    primaryFpsNumeric > 0 && Math.abs(primaryFpsNumeric - expectedFpsNumeric) <= 0.005;
  const vfrMismatch =
    avgFpsNumeric > 0 && rFpsNumeric > 0 && Math.abs(avgFpsNumeric - rFpsNumeric) > 0.05;
  const cfrUnconfirmed = avgFpsNumeric <= 0 || rFpsNumeric <= 0;

  const videoStreamOk =
    isMp4 &&
    telemetry.fileSizeBytes > 0 &&
    telemetry.faststart.isFaststart &&
    telemetry.video.codec === "h264" &&
    pixelFormatCompatible &&
    telemetry.video.width === expectedWidth &&
    telemetry.video.height === expectedHeight &&
    fpsMatchesExact &&
    !vfrMismatch;

  const audioFormatOk = expectAudio
    ? telemetry.audio !== null &&
      telemetry.audio.codec === "aac" &&
      telemetry.audio.sampleRateHz === 48_000 &&
      telemetry.audio.channels === 2
    : true;

  checks.push({
    checkType: "stream_format",
    passed: videoStreamOk && audioFormatOk,
    severity: !(videoStreamOk && audioFormatOk) ? "error" : cfrUnconfirmed ? "warning" : "info",
    expected:
      `mp4(faststart=true) h264 ${expectedPixelFormat} ${expectedWidth}x${expectedHeight} ` +
      `cfr=${expectedFps.numerator}/${expectedFps.denominator}(${expectedFpsNumeric.toFixed(4)}fps, tol=0.005)` +
      (expectAudio ? " + aac 48000Hz 2ch" : " (no audio expected)"),
    actual:
      `${telemetry.formatName}(faststart=${telemetry.faststart.isFaststart},bytes=${telemetry.fileSizeBytes}) ` +
      `${telemetry.video.codec} ${telemetry.video.pixFmt ?? "unknown"} ${telemetry.video.width}x${telemetry.video.height} ` +
      `avg=${telemetry.video.avgFps}(${avgFpsNumeric.toFixed(4)}) r=${telemetry.video.rFps}(${rFpsNumeric.toFixed(4)})` +
      (vfrMismatch ? " [VFR_MISMATCH]" : cfrUnconfirmed ? " [CFR_UNCONFIRMED]" : "") +
      (telemetry.audio
        ? ` + ${telemetry.audio.codec} ${telemetry.audio.sampleRateHz}Hz ${telemetry.audio.channels}ch`
        : " + no-audio"),
  });

  // 2. Exact rendered video frame count
  const frameCountMatch = telemetry.video.actualFrameCount === expectedTotalFrames;
  checks.push({
    checkType: "frame_count",
    passed: frameCountMatch,
    severity: frameCountMatch ? "info" : "error",
    expected: `${expectedTotalFrames} frames`,
    actual: `${telemetry.video.actualFrameCount} frames`,
  });

  // 3. Video stream duration tolerance
  const durationDeltaMs = Math.round((telemetry.video.actualDurationMs - expectedDurationMs) * 100) / 100;
  const durationToleranceMs = 55;
  const durationPassed = Math.abs(durationDeltaMs) <= durationToleranceMs;
  checks.push({
    checkType: "output_duration",
    passed: durationPassed,
    severity: durationPassed ? "info" : "error",
    expected: `${expectedDurationMs}ms (+/-${durationToleranceMs}ms)`,
    actual: `${telemetry.video.actualDurationMs.toFixed(2)}ms (delta=${durationDeltaMs >= 0 ? "+" : ""}${durationDeltaMs}ms)`,
  });

  // 4. Visual frame decode completeness & per-frame non-black inspection
  const sampled = telemetry.sampledFrames;
  const expectedSampleCount = telemetry.requestedSampleCount ?? sampled.length;
  const extractionComplete =
    sampled.length > 0 && sampled.length >= expectedSampleCount;
  const blackFrames = sampled.filter(isBlackSampledFrame);
  const visualPassed = extractionComplete && blackFrames.length === 0;

  checks.push({
    checkType: "visual_frames",
    passed: visualPassed,
    severity: visualPassed ? "info" : "error",
    expected: `all ${expectedSampleCount} sampled frames decoded with non-black luma/chroma (not Y<=22/Yavg<=20/SAT<=2)`,
    actual:
      sampled.length === 0
        ? `0/${expectedSampleCount} frames decoded`
        : `${sampled.length}/${expectedSampleCount} decoded` +
          (blackFrames.length > 0
            ? `, blackFrames=[${blackFrames.map((f) => f.frameIndex).join(",")}]`
            : "") +
          ": " +
          sampled
            .map(
              (f) =>
                `f${f.frameIndex}[Y:${f.yMin}/${f.yAvg.toFixed(1)}/${f.yMax},S:${f.satAvg.toFixed(1)}]`
            )
            .join(", "),
  });

  // 5. Presentation timestamp & separate encoder priming telemetry (never conflating priming with elst PTS)
  let avSyncOffsetMs: number | null = null;
  if (telemetry.audio) {
    const paddingMs = (telemetry.audio.initialPadding / telemetry.audio.sampleRateHz) * 1000;
    const ptsOffsetMs =
      Math.round((telemetry.audio.startTimeMs - telemetry.video.startTimeMs) * 100) / 100;
    avSyncOffsetMs = ptsOffsetMs;
    const streamDurDeltaMs = Math.abs(
      telemetry.audio.actualDurationMs - telemetry.video.actualDurationMs
    );
    const excessivePriming = telemetry.audio.initialPadding > 4096;
    const driftExceeded = Math.abs(ptsOffsetMs) > 90 || streamDurDeltaMs > 120;
    const driftWarn =
      !driftExceeded && (Math.abs(ptsOffsetMs) > 45 || streamDurDeltaMs > 80 || excessivePriming);

    checks.push({
      checkType: "av_sync_offset",
      passed: !driftExceeded,
      severity: driftExceeded ? "error" : driftWarn ? "warning" : "info",
      expected:
        "presentation PTS offset within [-45ms,+45ms] (max 90ms), stream duration delta <= 120ms, priming <= 4096 samples [container/encoder telemetry only; does not prove perceptual lip-sync]",
      actual:
        `ptsOffsetMs=${ptsOffsetMs}ms, encoderInitialPadding=${telemetry.audio.initialPadding} samples (${paddingMs.toFixed(2)}ms edit-list separate), ` +
        `streamDurationDelta=${streamDurDeltaMs.toFixed(2)}ms [telemetry_only_not_perceptual_lipsync]`,
    });
  } else {
    checks.push({
      checkType: "av_sync_offset",
      passed: !expectAudio,
      severity: expectAudio ? "error" : "info",
      expected: expectAudio ? "audio stream required for A/V alignment telemetry" : "no audio stream expected",
      actual: "audio stream absent",
    });
  }

  // 6, 7, 8. Audio silence (track-aware), integrated loudness (using targetLufs), and true peak
  if (telemetry.audio) {
    const a = telemetry.audio.analysis;
    const expectedSec = Math.max(0.05, expectedDurationMs / 1000);
    const silenceRatio = Math.min(1, a.silenceTotalSec / expectedSec);
    const isSparseSfxOnly =
      expectAudio &&
      audioTrackTypes !== undefined &&
      audioTrackTypes.length > 0 &&
      audioTrackTypes.every((t) => t === "sfx");

    let audioDead = false;
    let silenceWarn = false;
    if (isSparseSfxOnly) {
      audioDead = a.maxVolumeDb <= -40 || a.meanVolumeDb <= -80;
      silenceWarn = !audioDead && silenceRatio >= 0.99 && a.maxVolumeDb <= -20;
    } else {
      audioDead =
        a.meanVolumeDb <= -70 || a.maxVolumeDb <= -50 || (expectAudio && silenceRatio >= 0.98);
      silenceWarn = !audioDead && expectAudio && silenceRatio > 0.7;
    }

    checks.push({
      checkType: "audio_silence",
      passed: !audioDead,
      severity: audioDead ? "error" : silenceWarn ? "warning" : "info",
      expected: !expectAudio
        ? "optional audio non-dead"
        : isSparseSfxOnly
          ? "sparse SFX track with transient peak > -40dB and mean > -80dB"
          : "continuous programme signal (mean > -70dB, max > -50dB, silenceRatio < 98%)",
      actual: `${isSparseSfxOnly ? "sparse_sfx" : "programme"}: mean=${a.meanVolumeDb.toFixed(1)}dB, max=${a.maxVolumeDb.toFixed(1)}dB, silenceRatio=${(silenceRatio * 100).toFixed(1)}%`,
    });

    const lufsLowWarn = targetLufs - 8;
    const lufsHardMin = Math.min(-35, targetLufs - 16);
    const lufsHardMax = Math.max(-9.0, targetLufs + 4);
    const lufsTooQuiet = expectAudio && loudnormEnabled && a.integratedLufs < lufsHardMin;
    const lufsTooLoud = a.integratedLufs > lufsHardMax;
    const lufsPassed = !lufsTooQuiet && !lufsTooLoud;
    const lufsWarn =
      lufsPassed &&
      loudnormEnabled &&
      expectAudio &&
      (a.integratedLufs < lufsLowWarn || a.integratedLufs > targetLufs + 3);

    checks.push({
      checkType: "integrated_loudness",
      passed: lufsPassed,
      severity: !lufsPassed ? "error" : lufsWarn ? "warning" : "info",
      expected: loudnormEnabled
        ? `target ${targetLufs} LUFS (hard bounds [${lufsHardMin}, ${lufsHardMax}] LUFS)`
        : `loudnorm disabled (must stay <= ${lufsHardMax} LUFS)`,
      actual: `${a.integratedLufs.toFixed(2)} LUFS`,
    });

    const truePeakOk = a.truePeakDbtp <= maxTruePeakDbtp;
    checks.push({
      checkType: "true_peak",
      passed: truePeakOk,
      severity: truePeakOk ? "info" : "error",
      expected: `<= ${maxTruePeakDbtp} dBTP`,
      actual: `${a.truePeakDbtp.toFixed(2)} dBTP`,
    });
  } else {
    const missingExpectedAudio = expectAudio;
    checks.push({
      checkType: "audio_silence",
      passed: !missingExpectedAudio,
      severity: missingExpectedAudio ? "error" : "info",
      expected: missingExpectedAudio ? "expected audio track present" : "silent timeline allowed",
      actual: "no audio track",
    });
    checks.push({
      checkType: "integrated_loudness",
      passed: !missingExpectedAudio,
      severity: missingExpectedAudio ? "error" : "info",
      expected: missingExpectedAudio ? "audio stream for loudness check" : "N/A (no audio stream)",
      actual: "no audio stream",
    });
    checks.push({
      checkType: "true_peak",
      passed: !missingExpectedAudio,
      severity: missingExpectedAudio ? "error" : "info",
      expected: missingExpectedAudio ? "audio stream for true peak check" : "N/A (no audio stream)",
      actual: "no audio stream",
    });
  }

  const passed = checks.every((c) => c.passed);
  const errors = checks
    .filter((c) => !c.passed)
    .map((c) => `${c.checkType}: expected ${c.expected}, got ${c.actual}`);
  const warnings = checks
    .filter((c) => c.passed && c.severity === "warning")
    .map((c) => `${c.checkType}: ${c.actual}`);

  const report: QcReport = {
    passed,
    videoStream: {
      codec: telemetry.video.codec,
      width: telemetry.video.width,
      height: telemetry.video.height,
      avgFps: telemetry.video.avgFps || telemetry.video.rFps,
      actualFrameCount: telemetry.video.actualFrameCount,
      actualDurationMs: Math.round(telemetry.video.actualDurationMs * 100) / 100,
    },
    audioStream: telemetry.audio
      ? {
          codec: telemetry.audio.codec,
          sampleRateHz: telemetry.audio.sampleRateHz,
          channels: telemetry.audio.channels,
          initialPadding: telemetry.audio.initialPadding,
          actualDurationMs: Math.round(telemetry.audio.actualDurationMs * 100) / 100,
          integratedLufs: telemetry.audio.analysis.integratedLufs,
          truePeakDbtp: telemetry.audio.analysis.truePeakDbtp,
        }
      : null,
    durationDeltaMs,
    avSyncOffsetMs,
    checks,
  };

  return { report, telemetry, warnings, errors };
}

/**
 * Runs an independent FFprobe + FFmpeg verification pass against a muxed Stage 3 MP4 file
 * and validates container format, faststart atoms, exact frame count, A/V drift telemetry,
 * loudness/true-peak, track-aware silence, and representative decoded visual frames.
 */
export async function verifyRenderedOutputQc(params: {
  mp4Path: string;
  plan: RenderPlanV1;
  ffmpegBin?: string;
  ffprobeBin?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  executor?: FfmpegExecutor;
}): Promise<QcVerificationResult> {
  const {
    mp4Path,
    plan,
    ffmpegBin = "ffmpeg",
    ffprobeBin = "ffprobe",
    timeoutMs = plan.encoding.ffmpegTimeoutMs,
    abortSignal,
    executor,
  } = params;

  if (!existsSync(mp4Path)) {
    throw new Error(`QC target MP4 does not exist: ${mp4Path}`);
  }

  // 1. Container & stream probe with exact frame counting
  const probeRun = await runFfmpegCommand({
    bin: ffprobeBin,
    args: [
      "-v",
      "error",
      "-count_frames",
      "-show_format",
      "-show_streams",
      "-of",
      "json",
      mp4Path,
    ],
    timeoutMs,
    abortSignal,
    executor,
    stage: "qc_verify",
    errorCode: "ERR_QC_FAILED",
  });

  const parsed = JSON.parse(probeRun.stdout) as RawFfprobeOutput;
  const streams = parsed.streams ?? [];
  const videoRaw = streams.find((s) => s.codec_type === "video");
  const audioRaw = streams.find((s) => s.codec_type === "audio");
  const fileSizeBytes = statSync(mp4Path).size;
  const faststart = inspectMp4FaststartAtoms(mp4Path);

  const videoFps = parseRationalFps(videoRaw?.avg_frame_rate ?? videoRaw?.r_frame_rate);
  const frameCountRaw = Number(videoRaw?.nb_read_frames ?? videoRaw?.nb_frames ?? 0);
  const videoDurationSec =
    videoRaw?.duration !== undefined
      ? Number(videoRaw.duration)
      : videoFps > 0
        ? frameCountRaw / videoFps
        : Number(parsed.format?.duration ?? 0);

  // 2. Independent audio loudness, peak, volume & silence pass
  let audioTelemetry: ExtractedOutputTelemetry["audio"] = null;
  if (audioRaw) {
    const audioPass = await runFfmpegCommand({
      bin: ffmpegBin,
      args: [
        "-hide_banner",
        "-nostats",
        "-i",
        mp4Path,
        "-vn",
        "-sn",
        "-dn",
        "-af",
        "ebur128=peak=true,volumedetect,silencedetect=noise=-55dB:duration=0.4",
        "-f",
        "null",
        "-",
      ],
      timeoutMs,
      abortSignal,
      executor,
      stage: "qc_verify",
      errorCode: "ERR_QC_FAILED",
    });

    const analysis = parseAudioAnalysisOutput(audioPass.stderr);
    const audioDurSec =
      audioRaw.duration !== undefined
        ? Number(audioRaw.duration)
        : Number(parsed.format?.duration ?? 0);

    audioTelemetry = {
      codec: audioRaw.codec_name ?? "unknown",
      sampleRateHz: Number(audioRaw.sample_rate ?? 0),
      channels: Number(audioRaw.channels ?? 0),
      initialPadding: Number(audioRaw.initial_padding ?? 0),
      actualDurationMs: Number.isFinite(audioDurSec) ? audioDurSec * 1000 : 0,
      startTimeMs: audioRaw.start_time !== undefined ? Number(audioRaw.start_time) * 1000 : 0,
      analysis,
    };
  }

  // 3. Representative visual frame decode + signalstats check (evenly spaced >=5 across expected timeline)
  const expectedTotalFrames = plan.ir.video.totalFrames;
  const expectedSampleIndices = computeVisualSampleIndices(expectedTotalFrames);
  const selectExpr = expectedSampleIndices.map((idx) => `eq(n\\,${idx})`).join("+");

  const visualPass = await runFfmpegCommand({
    bin: ffmpegBin,
    args: [
      "-v",
      "error",
      "-i",
      mp4Path,
      "-vf",
      `select='${selectExpr}',signalstats,metadata=mode=print:file=-`,
      "-an",
      "-sn",
      "-dn",
      "-f",
      "null",
      "-",
    ],
    timeoutMs,
    abortSignal,
    executor,
    stage: "qc_verify",
    errorCode: "ERR_QC_FAILED",
  });

  const sampledFrames = parseSignalstatsOutput(visualPass.stdout);

  const telemetry: ExtractedOutputTelemetry = {
    fileSizeBytes,
    formatName: parsed.format?.format_name ?? "unknown",
    containerDurationMs:
      parsed.format?.duration !== undefined ? Number(parsed.format.duration) * 1000 : 0,
    faststart,
    video: videoRaw
      ? {
          codec: videoRaw.codec_name ?? "unknown",
          pixFmt: videoRaw.pix_fmt ?? null,
          width: Number(videoRaw.width ?? 0),
          height: Number(videoRaw.height ?? 0),
          rFps: videoRaw.r_frame_rate ?? "0/1",
          avgFps: videoRaw.avg_frame_rate ?? "0/1",
          actualFrameCount: frameCountRaw,
          actualDurationMs: Number.isFinite(videoDurationSec) ? videoDurationSec * 1000 : 0,
          startTimeMs: videoRaw.start_time !== undefined ? Number(videoRaw.start_time) * 1000 : 0,
        }
      : null,
    audio: audioTelemetry,
    sampledFrames,
    requestedSampleCount: expectedSampleIndices.length,
  };

  const expectAudio = plan.ir.audioClips.length > 0;
  const audioTrackTypes = plan.ir.audioClips.map((c) => c.track);

  return evaluateQcMetrics({
    telemetry,
    expectedWidth: plan.ir.video.width,
    expectedHeight: plan.ir.video.height,
    expectedFps: plan.ir.video.fps,
    expectedPixelFormat: plan.encoding.pixelFormat,
    expectedTotalFrames: plan.ir.video.totalFrames,
    expectedDurationMs:
      (plan.ir.video.totalFrames * 1000 * plan.ir.video.fps.denominator) /
      plan.ir.video.fps.numerator,
    expectAudio,
    audioTrackTypes,
    loudnormEnabled: plan.encoding.loudnormEnabled,
    targetLufs: plan.ir.audio.targetIntegratedLufs,
  });
}
