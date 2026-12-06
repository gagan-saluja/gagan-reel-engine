import {
  getFfprobeVersionString,
  getVerifiedAssetFilePath,
  inspectMediaWithFfprobe,
  type InspectMediaOptions,
} from "../assets/index.js";
import { getFfmpegVersionString, runFfmpegCommand, type FfmpegExecutor } from "../audio/ffmpeg-exec.js";
import {
  MediaAnalysisV1Schema,
  type IntervalMs,
  type MediaAnalysisV1,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import { sha256Canonical } from "../core/hashing.js";
import type { AssetRepository } from "../db/repositories/asset-repo.js";
import type {
  IntelligenceRepository,
  PersistedMediaAnalysisRecord,
} from "../db/repositories/intelligence-repo.js";
import type { AnalyzeMediaInput, MediaAnalysisProvider } from "./providers.js";

export const MEDIA_ANALYZER_VERSION = "5.1.0" as const;

const FFMPEG_VERSION_CACHE = new Map<string, string>();

async function resolveAnalyzerBinaryVersions(options: {
  ffmpegBin?: string;
  ffmpegExecutor?: FfmpegExecutor;
  ffprobeOptions?: InspectMediaOptions;
  ffmpegVersionOverride?: string;
  ffprobeVersionOverride?: string;
}): Promise<{ ffmpegVersion: string; ffprobeVersion: string }> {
  let ffmpegVersion = options.ffmpegVersionOverride;
  if (!ffmpegVersion) {
    const bin = options.ffmpegBin ?? "ffmpeg";
    if (!options.ffmpegExecutor && FFMPEG_VERSION_CACHE.has(bin)) {
      ffmpegVersion = FFMPEG_VERSION_CACHE.get(bin)!;
    } else {
      try {
        ffmpegVersion = await getFfmpegVersionString({
          ffmpegBin: options.ffmpegBin,
          executor: options.ffmpegExecutor,
        });
        if (!options.ffmpegExecutor) {
          FFMPEG_VERSION_CACHE.set(bin, ffmpegVersion);
        }
      } catch {
        ffmpegVersion = "unknown";
      }
    }
  }

  const ffprobeVersion =
    options.ffprobeVersionOverride ?? (await getFfprobeVersionString(options.ffprobeOptions));

  return { ffmpegVersion, ffprobeVersion };
}

export interface MediaAnalysisConfig {
  sceneDetectThreshold: number;
  silenceThresholdDb: number;
  minSilenceDurationSec: number;
  minFreezeDurationSec: number;
  blackPixelThreshold: number;
}

export const DEFAULT_MEDIA_ANALYSIS_CONFIG: MediaAnalysisConfig = {
  sceneDetectThreshold: 12.0,
  silenceThresholdDb: -38,
  minSilenceDurationSec: 0.35,
  minFreezeDurationSec: 1.0,
  blackPixelThreshold: 0.1,
};

function clampMs(sec: number, durationMs: number | null): number {
  const ms = Math.max(0, Math.round(sec * 1000));
  return durationMs !== null && durationMs > 0 ? Math.min(durationMs, ms) : ms;
}

function parseNumberMatch(text: string, regex: RegExp): number[] {
  const out: number[] = [];
  let m: RegExpExecArray | null;
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  while ((m = re.exec(text)) !== null) {
    const val = Number(m[1]);
    if (Number.isFinite(val)) out.push(val);
  }
  return out;
}

export function parseBlackDetectIntervals(
  stderr: string,
  durationMs: number | null
): IntervalMs[] {
  const intervals: IntervalMs[] = [];
  const regex = /black_start:([\d.]+)\s+black_end:([\d.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(stderr)) !== null) {
    const startMs = clampMs(Number(m[1]), durationMs);
    const endMs = clampMs(Number(m[2]), durationMs);
    if (endMs > startMs) {
      intervals.push({ startMs, endMs });
    }
  }
  return intervals;
}

export function parseFreezeDetectIntervals(
  stderr: string,
  durationMs: number | null
): IntervalMs[] {
  const intervals: IntervalMs[] = [];
  const lines = stderr.split(/\r?\n/);
  let currentStartMs: number | null = null;

  for (const line of lines) {
    const sMatch = line.match(/lavfi\.freezedetect\.freeze_start:\s*([\d.]+)/);
    if (sMatch) {
      currentStartMs = clampMs(Number(sMatch[1]), durationMs);
      continue;
    }
    const eMatch = line.match(/lavfi\.freezedetect\.freeze_end:\s*([\d.]+)/);
    if (eMatch && currentStartMs !== null) {
      const endMs = clampMs(Number(eMatch[1]), durationMs);
      if (endMs > currentStartMs) {
        intervals.push({ startMs: currentStartMs, endMs });
      }
      currentStartMs = null;
    }
  }

  if (currentStartMs !== null && durationMs !== null && durationMs > currentStartMs) {
    intervals.push({ startMs: currentStartMs, endMs: durationMs });
  }
  return intervals;
}

export function parseSceneBoundariesMs(
  stderr: string,
  durationMs: number | null
): { shotBoundariesMs: number[]; shotDurationsMs: number[] } {
  const rawTimes = parseNumberMatch(stderr, /lavfi\.scd\.time:\s*([\d.]+)/g)
    .map((sec) => clampMs(sec, durationMs))
    .filter((ms) => ms > 0 && (durationMs === null || ms < durationMs));
  const uniqueSorted = [...new Set(rawTimes)].sort((a, b) => a - b);

  const shotDurationsMs: number[] = [];
  if (durationMs !== null && durationMs > 0) {
    let prev = 0;
    for (const boundary of uniqueSorted) {
      if (boundary > prev) {
        shotDurationsMs.push(boundary - prev);
        prev = boundary;
      }
    }
    if (durationMs > prev) {
      shotDurationsMs.push(durationMs - prev);
    }
  }

  return { shotBoundariesMs: uniqueSorted, shotDurationsMs };
}

export function parseCropDetectSuggestion(
  stderr: string,
  frameWidth: number,
  frameHeight: number
): NonNullable<MediaAnalysisV1["visual"]>["cropBoxSuggestion"] {
  const regex = /crop=(\d+):(\d+):(\d+):(\d+)/g;
  const boxes: Array<{ w: number; h: number; x: number; y: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(stderr)) !== null) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    const x = Number(m[3]);
    const y = Number(m[4]);
    if (w > 0 && h > 0 && w <= frameWidth && h <= frameHeight) {
      boxes.push({ w, h, x, y });
    }
  }
  if (boxes.length === 0) return null;

  // Use middle-to-last steady reading after warmup
  const chosen = boxes[Math.floor(boxes.length / 2)]!;
  const hasLetterboxing =
    chosen.w < frameWidth - Math.max(8, Math.round(frameWidth * 0.04)) ||
    chosen.h < frameHeight - Math.max(8, Math.round(frameHeight * 0.04));

  return {
    x: chosen.x,
    y: chosen.y,
    width: chosen.w,
    height: chosen.h,
    hasLetterboxing,
  };
}

export function parseSilenceDetectIntervals(
  stderr: string,
  durationMs: number
): { silenceIntervalsMs: IntervalMs[]; speechActivityIntervalsMs: IntervalMs[]; silenceRatio: number } {
  const lines = stderr.split(/\r?\n/);
  const silenceIntervalsMs: IntervalMs[] = [];
  let openStartMs: number | null = null;

  for (const line of lines) {
    const startMatch = line.match(/silence_start:\s*(-?[\d.]+)/);
    if (startMatch) {
      openStartMs = clampMs(Math.max(0, Number(startMatch[1])), durationMs);
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([\d.]+)/);
    if (endMatch) {
      const sMs = openStartMs ?? 0;
      const eMs = clampMs(Number(endMatch[1]), durationMs);
      if (eMs > sMs) {
        silenceIntervalsMs.push({ startMs: sMs, endMs: eMs });
      }
      openStartMs = null;
    }
  }

  if (openStartMs !== null && durationMs > openStartMs) {
    silenceIntervalsMs.push({ startMs: openStartMs, endMs: durationMs });
  }

  // Merge adjacent/overlapping silence spans cleanly
  silenceIntervalsMs.sort((a, b) => a.startMs - b.startMs);
  const mergedSilence: IntervalMs[] = [];
  for (const iv of silenceIntervalsMs) {
    const prev = mergedSilence[mergedSilence.length - 1];
    if (prev && iv.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, iv.endMs);
    } else {
      mergedSilence.push({ ...iv });
    }
  }

  const speechActivityIntervalsMs: IntervalMs[] = [];
  let cursor = 0;
  for (const sil of mergedSilence) {
    if (sil.startMs > cursor) {
      speechActivityIntervalsMs.push({ startMs: cursor, endMs: sil.startMs });
    }
    cursor = Math.max(cursor, sil.endMs);
  }
  if (durationMs > cursor) {
    speechActivityIntervalsMs.push({ startMs: cursor, endMs: durationMs });
  }

  const totalSilentMs = mergedSilence.reduce((sum, iv) => sum + (iv.endMs - iv.startMs), 0);
  const silenceRatio =
    durationMs > 0 ? Math.min(1, Math.max(0, Number((totalSilentMs / durationMs).toFixed(4)))) : 0;

  return {
    silenceIntervalsMs: mergedSilence,
    speechActivityIntervalsMs,
    silenceRatio,
  };
}

function parseAudioTelemetry(stderr: string): {
  integratedLufs: number;
  truePeakDbtp: number;
  peakLevelDb: number;
  rmsLevelDb: number;
  noiseFloorDb: number | null;
} {
  const eburMatches = [...stderr.matchAll(/Summary:\s*[\s\S]*?I:\s*([-+\d.inf-]+)\s*LUFS[\s\S]*?Threshold:[\s\S]*?Peak:\s*([-+\d.inf-]+)\s*dBFS/gi)];
  const parseDb = (raw: string | undefined, fallback: number): number => {
    if (!raw) return fallback;
    const t = raw.trim().toLowerCase();
    if (t.includes("-inf") || t === "inf") return t.includes("-") ? -120 : 0;
    const n = Number(t);
    return Number.isFinite(n) ? n : fallback;
  };

  let integratedLufs = -120;
  let truePeakDbtp = -120;
  if (eburMatches.length > 0) {
    const m = eburMatches[eburMatches.length - 1]!;
    integratedLufs = parseDb(m[1], -120);
    truePeakDbtp = parseDb(m[2], -120);
  }

  const peakMatch = stderr.match(/Overall[\s\S]*?Peak level dB:\s*([-+\d.inf-]+)/i)
    ?? stderr.match(/Peak level dB:\s*([-+\d.inf-]+)/i);
  const rmsMatch = stderr.match(/Overall[\s\S]*?RMS level dB:\s*([-+\d.inf-]+)/i)
    ?? stderr.match(/RMS level dB:\s*([-+\d.inf-]+)/i);
  const floorMatch = stderr.match(/Noise floor dB:\s*([-+\d.inf-]+)/i);

  const peakLevelDb = parseDb(peakMatch?.[1], truePeakDbtp);
  const rmsLevelDb = parseDb(rmsMatch?.[1], integratedLufs);
  const noiseFloorDb = floorMatch ? parseDb(floorMatch[1], -90) : null;

  return {
    integratedLufs,
    truePeakDbtp,
    peakLevelDb,
    rmsLevelDb,
    noiseFloorDb,
  };
}

function extractRotationFromRawJson(rawJson: string): number {
  try {
    const parsed = JSON.parse(rawJson) as {
      streams?: Array<{
        codec_type?: string;
        tags?: { rotate?: string | number };
        side_data_list?: Array<{ rotation?: number }>;
      }>;
    };
    const vStream = parsed.streams?.find((s) => s.codec_type === "video");
    if (!vStream) return 0;
    const sdRot = vStream.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation;
    if (typeof sdRot === "number" && Number.isFinite(sdRot)) {
      return sdRot;
    }
    if (vStream.tags?.rotate !== undefined) {
      const n = Number(vStream.tags.rotate);
      if (Number.isFinite(n)) return n;
    }
  } catch {
    // Ignore malformed rawJson gracefully
  }
  return 0;
}

export class FfmpegLocalMediaAnalyzer implements MediaAnalysisProvider {
  readonly providerId = "ffmpeg-local-media-analyzer";
  readonly version = MEDIA_ANALYZER_VERSION;
  readonly implementationKind = "deterministic_local" as const;
  readonly deterministic = true;

  constructor(
    private readonly options: {
      ffmpegBin?: string;
      ffprobeOptions?: InspectMediaOptions;
      ffmpegExecutor?: FfmpegExecutor;
      ffmpegVersionOverride?: string;
      ffprobeVersionOverride?: string;
    } = {}
  ) {}

  async getBinaryVersions(): Promise<{ ffmpegVersion: string; ffprobeVersion: string }> {
    return resolveAnalyzerBinaryVersions(this.options);
  }

  getAvailability() {
    return {
      status: "fully_available_local" as const,
      notes:
        "Uses local FFmpeg/FFprobe filters (scdet, blackdetect, freezedetect, cropdetect, signalstats, silencedetect, ebur128, astats).",
    };
  }

  async analyze(input: AnalyzeMediaInput): Promise<MediaAnalysisV1> {
    const { asset, filePath, config, abortSignal } = input;
    if (asset.mediaKind !== "video" && asset.mediaKind !== "audio" && asset.mediaKind !== "image") {
      throw new EngineError({
        code: "ERR_UNSUPPORTED_MEDIA_TYPE",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Media analysis only supports video, audio, or image assets (got '${asset.mediaKind}').`,
      });
    }

    const probe = await inspectMediaWithFfprobe(
      filePath,
      asset.mediaKind,
      this.options.ffprobeOptions
    );
    const binaryVersions = await this.getBinaryVersions();
    const configHash = sha256Canonical({
      providerId: this.providerId,
      version: this.version,
      config,
      ffmpegVersion: binaryVersions.ffmpegVersion,
      ffprobeVersion: binaryVersions.ffprobeVersion,
    }).sha256;

    const warnings: MediaAnalysisV1["suitability"]["warnings"] = [];
    const durationMs = probe.durationMs ?? asset.durationMs ?? null;

    let visual: MediaAnalysisV1["visual"] = null;
    let audio: MediaAnalysisV1["audio"] = null;

    if (asset.mediaKind === "video" || asset.mediaKind === "image") {
      const rawW = probe.width ?? asset.width ?? 1080;
      const rawH = probe.height ?? asset.height ?? 1920;
      const rotationDeg = extractRotationFromRawJson(probe.rawJson);
      const swapped = Math.abs(rotationDeg % 180) === 90;
      const displayWidth = swapped ? rawH : rawW;
      const displayHeight = swapped ? rawW : rawH;
      const aspectRatio = Number((displayWidth / displayHeight).toFixed(4));
      const fpsNum =
        probe.avgFrameRate && probe.avgFrameRate.denominator > 0
          ? Number((probe.avgFrameRate.numerator / probe.avgFrameRate.denominator).toFixed(3))
          : null;

      let shotBoundariesMs: number[] = [];
      let shotDurationsMs: number[] = durationMs !== null ? [durationMs] : [];
      let blackIntervalsMs: IntervalMs[] = [];
      let freezeIntervalsMs: IntervalMs[] = [];
      let cropBoxSuggestion: NonNullable<MediaAnalysisV1["visual"]>["cropBoxSuggestion"] = null;
      let meanLuma: number | null = null;

      if (asset.mediaKind === "video") {
        const res = await runFfmpegCommand({
          bin: this.options.ffmpegBin,
          args: [
            "-hide_banner",
            "-i",
            filePath,
            "-vf",
            `scdet=t=${config.sceneDetectThreshold},blackdetect=d=0.1:pix_th=${config.blackPixelThreshold},freezedetect=n=0.003:d=${config.minFreezeDurationSec},cropdetect=24:16:0,signalstats`,
            "-an",
            "-f",
            "null",
            "-",
          ],
          abortSignal,
          executor: this.options.ffmpegExecutor,
        });

        const scenes = parseSceneBoundariesMs(res.stderr, durationMs);
        shotBoundariesMs = scenes.shotBoundariesMs;
        shotDurationsMs = scenes.shotDurationsMs;
        blackIntervalsMs = parseBlackDetectIntervals(res.stderr, durationMs);
        freezeIntervalsMs = parseFreezeDetectIntervals(res.stderr, durationMs);
        cropBoxSuggestion = parseCropDetectSuggestion(res.stderr, displayWidth, displayHeight);

        const lumaVals = parseNumberMatch(res.stderr, /lavfi\.signalstats\.YAVG[=:]\s*([\d.]+)/g);
        if (lumaVals.length > 0) {
          meanLuma = Number(
            (lumaVals.reduce((a, b) => a + b, 0) / lumaVals.length).toFixed(2)
          );
        }
      } else {
        const res = await runFfmpegCommand({
          bin: this.options.ffmpegBin,
          args: ["-hide_banner", "-i", filePath, "-vf", "cropdetect=24:16:0,signalstats", "-f", "null", "-"],
          abortSignal,
          executor: this.options.ffmpegExecutor,
        });
        cropBoxSuggestion = parseCropDetectSuggestion(res.stderr, displayWidth, displayHeight);
        const lumaVals = parseNumberMatch(res.stderr, /lavfi\.signalstats\.YAVG[=:]\s*([\d.]+)/g);
        if (lumaVals.length > 0) {
          meanLuma = Number((lumaVals.reduce((a, b) => a + b, 0) / lumaVals.length).toFixed(2));
        }
      }

      if (Math.min(displayWidth, displayHeight) < 720) {
        warnings.push({
          code: "LOW_RESOLUTION_MEDIA",
          severity: "warning",
          message: `Visual dimensions ${displayWidth}x${displayHeight} fall below 720p crispness threshold.`,
        });
      }
      if (cropBoxSuggestion?.hasLetterboxing) {
        warnings.push({
          code: "LETTERBOX_BARS_DETECTED",
          severity: "info",
          message: `Detected dark matte/letterboxing around active content box (${cropBoxSuggestion.width}x${cropBoxSuggestion.height} at +${cropBoxSuggestion.x},${cropBoxSuggestion.y}).`,
        });
      }
      if (blackIntervalsMs.length > 0) {
        warnings.push({
          code: "SOURCE_BLACK_INTERVALS",
          severity: "warning",
          message: `Source video contains ${blackIntervalsMs.length} black-frame interval(s).`,
        });
      }
      if (freezeIntervalsMs.length > 0) {
        warnings.push({
          code: "SOURCE_FREEZE_INTERVALS",
          severity: "info",
          message: `Source video contains ${freezeIntervalsMs.length} static/freeze interval(s).`,
        });
      }

      const focalZonePct = cropBoxSuggestion?.hasLetterboxing
        ? {
            xPct: Number(
              (((cropBoxSuggestion.x + cropBoxSuggestion.width / 2) / displayWidth) * 100).toFixed(2)
            ),
            yPct: Number(
              (((cropBoxSuggestion.y + cropBoxSuggestion.height / 2) / displayHeight) * 100).toFixed(2)
            ),
            method: "ffmpeg_crop_saliency" as const,
          }
        : { xPct: 50, yPct: 50, method: "center_fallback" as const };

      visual = {
        width: rawW,
        height: rawH,
        displayWidth,
        displayHeight,
        rotationDeg,
        aspectRatio,
        fps: fpsNum,
        shotBoundariesMs,
        shotDurationsMs,
        blackIntervalsMs,
        freezeIntervalsMs,
        cropBoxSuggestion,
        meanLuma,
        focalZonePct,
      };
      void fpsNum;
      visual.fps = fpsNum;
    }

    const hasAudio =
      asset.mediaKind === "audio" || (asset.mediaKind === "video" && probe.hasAudio);

    if (hasAudio && durationMs !== null && durationMs > 0) {
      const audioRes = await runFfmpegCommand({
        bin: this.options.ffmpegBin,
        args: [
          "-hide_banner",
          "-i",
          filePath,
          "-af",
          `silencedetect=n=${config.silenceThresholdDb}dB:d=${config.minSilenceDurationSec},ebur128=peak=true,astats=metadata=1:reset=0`,
          "-vn",
          "-f",
          "null",
          "-",
        ],
        abortSignal,
        executor: this.options.ffmpegExecutor,
      });

      const silenceInfo = parseSilenceDetectIntervals(audioRes.stderr, durationMs);
      const telemetry = parseAudioTelemetry(audioRes.stderr);
      const clippingDetected = telemetry.truePeakDbtp >= -0.3 || telemetry.peakLevelDb >= -0.1;
      const unexpectedlySilent =
        telemetry.integratedLufs <= -65 || silenceInfo.silenceRatio >= 0.98;

      if (clippingDetected) {
        warnings.push({
          code: "SOURCE_AUDIO_CLIPPING",
          severity: "error",
          message: `Audio peaks near/above 0 dBFS (truePeak=${telemetry.truePeakDbtp} dBTP, peak=${telemetry.peakLevelDb} dBFS).`,
        });
      }
      if (unexpectedlySilent) {
        warnings.push({
          code: "SOURCE_AUDIO_SILENT",
          severity: "warning",
          message: `Audio appears nearly silent (LUFS=${telemetry.integratedLufs}, silenceRatio=${silenceInfo.silenceRatio}).`,
        });
      } else if (silenceInfo.silenceRatio > 0.4) {
        warnings.push({
          code: "HIGH_SILENCE_RATIO",
          severity: "info",
          message: `Audio contains ${Math.round(silenceInfo.silenceRatio * 100)}% dead-air silence above ${config.minSilenceDurationSec}s pauses.`,
        });
      }

      audio = {
        sampleRateHz: probe.sampleRateHz ?? asset.sampleRateHz ?? 48000,
        channels: probe.channels ?? asset.channels ?? 2,
        integratedLufs: telemetry.integratedLufs,
        truePeakDbtp: telemetry.truePeakDbtp,
        peakLevelDb: telemetry.peakLevelDb,
        rmsLevelDb: telemetry.rmsLevelDb,
        noiseFloorDb: telemetry.noiseFloorDb,
        clippingDetected,
        unexpectedlySilent,
        silenceIntervalsMs: silenceInfo.silenceIntervalsMs,
        speechActivityIntervalsMs: silenceInfo.speechActivityIntervalsMs,
        silenceRatio: silenceInfo.silenceRatio,
      };
    }

    const suitableForProduction = !warnings.some((w) => w.severity === "error");

    return MediaAnalysisV1Schema.parse({
      schemaVersion: "media-analysis.v1",
      analyzerVersion: this.version,
      providerId: this.providerId,
      assetId: asset.id,
      assetSha256: asset.sha256,
      mediaKind: asset.mediaKind,
      analyzedAt: new Date().toISOString(),
      configHash,
      durationMs,
      visual,
      audio,
      suitability: {
        suitableForProduction,
        warnings,
      },
    });
  }
}

export async function analyzeAndCacheMediaAsset(params: {
  assetRepo: AssetRepository;
  intelligenceRepo: IntelligenceRepository;
  assetId: string;
  dataDir?: string;
  config?: Partial<MediaAnalysisConfig>;
  provider?: MediaAnalysisProvider;
  analysisKind?: string;
  ffmpegBin?: string;
  ffprobeOptions?: InspectMediaOptions;
  ffmpegExecutor?: FfmpegExecutor;
  ffmpegVersionOverride?: string;
  ffprobeVersionOverride?: string;
  forceReanalyze?: boolean;
  abortSignal?: AbortSignal;
}): Promise<{
  record: PersistedMediaAnalysisRecord;
  analysis: MediaAnalysisV1;
  cacheHit: boolean;
}> {
  const { asset, filePath } = await getVerifiedAssetFilePath(
    params.assetRepo,
    params.assetId,
    { dataDir: params.dataDir }
  );
  const provider =
    params.provider ??
    new FfmpegLocalMediaAnalyzer({
      ffmpegBin: params.ffmpegBin,
      ffprobeOptions: params.ffprobeOptions,
      ffmpegExecutor: params.ffmpegExecutor,
      ffmpegVersionOverride: params.ffmpegVersionOverride,
      ffprobeVersionOverride: params.ffprobeVersionOverride,
    });
  const mergedConfig: MediaAnalysisConfig = {
    ...DEFAULT_MEDIA_ANALYSIS_CONFIG,
    ...params.config,
  };
  const binaryVersions =
    provider instanceof FfmpegLocalMediaAnalyzer
      ? await provider.getBinaryVersions()
      : await resolveAnalyzerBinaryVersions({
          ffmpegBin: params.ffmpegBin,
          ffprobeOptions: params.ffprobeOptions,
          ffmpegExecutor: params.ffmpegExecutor,
          ffmpegVersionOverride: params.ffmpegVersionOverride,
          ffprobeVersionOverride: params.ffprobeVersionOverride,
        });
  const analysisKind = params.analysisKind ?? "full";
  const configHash = sha256Canonical({
    providerId: provider.providerId,
    version: provider.version,
    config: mergedConfig,
    ffmpegVersion: binaryVersions.ffmpegVersion,
    ffprobeVersion: binaryVersions.ffprobeVersion,
  }).sha256;

  if (!params.forceReanalyze) {
    const cached = params.intelligenceRepo.getCachedMediaAnalysis({
      assetSha256: asset.sha256,
      analyzerVersion: provider.version,
      analysisKind,
      configHash,
    });
    if (cached) {
      return { record: cached, analysis: cached.analysis, cacheHit: true };
    }
  }

  const analysis = await provider.analyze({
    asset,
    filePath,
    config: mergedConfig,
    abortSignal: params.abortSignal,
  });

  const saved = params.intelligenceRepo.saveOrGetMediaAnalysis({
    analysis,
    analysisKind,
  });
  return {
    record: saved.record,
    analysis: saved.record.analysis,
    cacheHit: false,
  };
}
