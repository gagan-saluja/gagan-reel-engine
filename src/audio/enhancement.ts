import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  computeFileSha256,
  ingestLocalAsset,
  inspectMediaWithFfprobe,
  type InspectMediaOptions,
} from "../assets/index.js";
import { EngineError } from "../core/errors.js";
import type { AssetRecord, AssetRepository } from "../db/repositories/asset-repo.js";
import type {
  AudioEnhancementProvider,
  EnhanceAudioInput,
  EnhanceAudioResult,
} from "../intelligence/providers.js";
import { runFfmpegCommand, type FfmpegExecutor } from "./ffmpeg-exec.js";

export const AUDIO_ENHANCER_VERSION = "5.1.0" as const;

export function parseEburAndNoiseMetrics(stderr: string): {
  integratedLufs: number;
  truePeakDbtp: number;
  noiseFloorDb: number | null;
} {
  const parseDb = (raw: string | undefined, fallback: number): number => {
    if (!raw) return fallback;
    const t = raw.trim().toLowerCase();
    if (t.includes("-inf") || t === "inf") return t.includes("-") ? -120 : 0;
    const n = Number(t);
    return Number.isFinite(n) ? n : fallback;
  };

  const eburMatches = [
    ...stderr.matchAll(
      /Summary:\s*[\s\S]*?I:\s*([-+\d.inf-]+)\s*LUFS[\s\S]*?Threshold:[\s\S]*?Peak:\s*([-+\d.inf-]+)\s*dBFS/gi
    ),
  ];
  const last = eburMatches.length > 0 ? eburMatches[eburMatches.length - 1] : null;
  const integratedLufs = parseDb(last?.[1], -120);
  const truePeakDbtp = parseDb(last?.[2], -120);

  // Extract Overall astats metrics cleanly (not channel 1 arbitrarily)
  const overallIdx = stderr.lastIndexOf("Overall");
  const overallSlice = overallIdx >= 0 ? stderr.slice(overallIdx) : stderr;
  const rmsMatch = overallSlice.match(/RMS level dB:\s*([-+\d.inf-]+)/i);
  const floorMatch = overallSlice.match(/Noise floor dB:\s*([-+\d.inf-]+)/i);
  const hasQuietGap = /silence_duration:/i.test(stderr);

  const rmsDb = rmsMatch ? parseDb(rmsMatch[1], integratedLufs) : integratedLufs;
  const candidateFloor = floorMatch ? parseDb(floorMatch[1], -120) : null;

  // FFmpeg `astats` Noise floor dB equals peak level on continuous tones/signals when no quiet pause
  // frames establish a noise floor. Report unavailable (null) rather than mislabeling signal peak.
  let noiseFloorDb: number | null = null;
  if (
    candidateFloor !== null &&
    hasQuietGap &&
    candidateFloor < Math.min(truePeakDbtp - 4, rmsDb - 2) &&
    candidateFloor > -115
  ) {
    noiseFloorDb = candidateFloor;
  }

  return {
    integratedLufs,
    truePeakDbtp,
    noiseFloorDb,
  };
}

export function buildVoiceEnhancementFilterChain(
  preset: EnhanceAudioInput["preset"]
): string {
  switch (preset) {
    case "light_denoise":
      return "highpass=f=75,afftdn=nf=-28:tn=1,alimiter=limit=-1.2dB:level=false";
    case "broadcast_warm":
      return "highpass=f=85,afftdn=nf=-25:tn=1,equalizer=f=220:t=q:w=1.2:g=2,equalizer=f=3200:t=q:w=1.1:g=2.5,alimiter=limit=-1.2dB:level=false";
    case "clean_voice":
    default:
      return "highpass=f=80,afftdn=nf=-25:tn=1,equalizer=f=2800:t=q:w=1.0:g=1.8,alimiter=limit=-1.2dB:level=false";
  }
}

export class FfmpegLocalAudioEnhancer implements AudioEnhancementProvider {
  readonly providerId = "ffmpeg-local-audio-enhancer";
  readonly version = AUDIO_ENHANCER_VERSION;
  readonly implementationKind = "deterministic_local" as const;

  constructor(
    private readonly options: {
      ffmpegBin?: string;
      ffmpegExecutor?: FfmpegExecutor;
      ffprobeOptions?: InspectMediaOptions;
    } = {}
  ) {}

  getAvailability() {
    return {
      status: "fully_available_local" as const,
      notes: "Local FFmpeg voice highpass, FFT noise reduction (afftdn), clarity EQ, and true-peak limiter.",
    };
  }

  async enhance(input: EnhanceAudioInput): Promise<EnhanceAudioResult> {
    if (!existsSync(input.inputPath)) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "audio_mix",
        retryable: false,
        message: `Input audio missing at '${input.inputPath}'.`,
      });
    }
    if (resolve(input.inputPath) === resolve(input.outputPath)) {
      throw new EngineError({
        code: "ERR_AUDIO_GRAPH_FAILED",
        category: "validation",
        stage: "audio_mix",
        retryable: false,
        message: "Audio enhancement outputPath must not overwrite inputPath.",
      });
    }

    const beforeRes = await runFfmpegCommand({
      bin: this.options.ffmpegBin,
      args: [
        "-hide_banner",
        "-i",
        input.inputPath,
        "-af",
        "silencedetect=n=-32dB:d=0.2,ebur128=peak=true,astats=metadata=1:reset=0",
        "-f",
        "null",
        "-",
      ],
      abortSignal: input.abortSignal,
      executor: this.options.ffmpegExecutor,
    });
    const beforeMetrics = parseEburAndNoiseMetrics(beforeRes.stderr);

    if (beforeMetrics.integratedLufs <= -65) {
      throw new EngineError({
        code: "ERR_QC_AUDIO_CLIPPING",
        category: "qc",
        stage: "audio_mix",
        retryable: false,
        message: `Cannot enhance unexpectedly silent input audio (LUFS=${beforeMetrics.integratedLufs}); verify recording before mastering.`,
      });
    }

    const beforeProbe = await inspectMediaWithFfprobe(
      input.inputPath,
      "audio",
      this.options.ffprobeOptions
    );

    const filterChain = buildVoiceEnhancementFilterChain(input.preset);
    mkdirSync(dirname(input.outputPath), { recursive: true });

    try {
      const enhRes = await runFfmpegCommand({
        bin: this.options.ffmpegBin,
        args: [
          "-y",
          "-hide_banner",
          "-i",
          input.inputPath,
          "-af",
          `${filterChain},silencedetect=n=-32dB:d=0.2,ebur128=peak=true,astats=metadata=1:reset=0`,
          "-ar",
          String(input.sampleRateHz),
          "-ac",
          String(input.channels),
          "-c:a",
          "pcm_s16le",
          input.outputPath,
        ],
        abortSignal: input.abortSignal,
        executor: this.options.ffmpegExecutor,
      });

      const afterMetrics = parseEburAndNoiseMetrics(enhRes.stderr);
      if (afterMetrics.truePeakDbtp > -0.5) {
        throw new EngineError({
          code: "ERR_QC_AUDIO_CLIPPING",
          category: "qc",
          stage: "audio_mix",
          retryable: false,
          message: `Enhanced audio exceeded peak limit (truePeak=${afterMetrics.truePeakDbtp} dBTP).`,
        });
      }

      const afterProbe = await inspectMediaWithFfprobe(
        input.outputPath,
        "audio",
        this.options.ffprobeOptions
      );
      if (
        !afterProbe.hasAudio ||
        afterProbe.sampleRateHz !== input.sampleRateHz ||
        afterProbe.channels !== input.channels ||
        afterProbe.durationMs === null ||
        afterProbe.durationMs <= 0
      ) {
        throw new EngineError({
          code: "ERR_AUDIO_GRAPH_FAILED",
          category: "qc",
          stage: "audio_mix",
          retryable: false,
          message: `Enhanced WAV stream integrity check failed (sr=${afterProbe.sampleRateHz}, ch=${afterProbe.channels}, dur=${afterProbe.durationMs}).`,
        });
      }
      if (
        beforeProbe.durationMs !== null &&
        Math.abs(afterProbe.durationMs - beforeProbe.durationMs) > 60
      ) {
        throw new EngineError({
          code: "ERR_AUDIO_GRAPH_FAILED",
          category: "qc",
          stage: "audio_mix",
          retryable: false,
          message: `Enhanced WAV duration (${afterProbe.durationMs}ms) drifted from source (${beforeProbe.durationMs}ms).`,
        });
      }

      const { sha256, byteSize } = await computeFileSha256(input.outputPath);

      return {
        outputPath: input.outputPath,
        sha256,
        byteSize,
        providerId: this.providerId,
        filterChain,
        beforeMetrics,
        afterMetrics,
      };
    } catch (err) {
      try {
        rmSync(input.outputPath, { force: true });
      } catch {
        // ignore partial cleanup failure
      }
      throw err;
    }
  }
}

export interface EnhancedAudioAssetResult {
  transformedAsset: AssetRecord;
  deduplicated: boolean;
  storageAbsPath: string;
  enhancement: EnhanceAudioResult;
}

/**
 * Enhances an audio file into a brand-new content-addressed WAV asset via
 * `FfmpegLocalAudioEnhancer`, preserving original files and cleaning temp artifacts cleanly.
 */
export async function enhanceAudioAssetAndPersist(params: {
  inputPath: string;
  preset: EnhanceAudioInput["preset"];
  assetRepo: AssetRepository;
  dataDir?: string;
  sampleRateHz?: number;
  abortSignal?: AbortSignal;
  provider?: AudioEnhancementProvider;
  ffprobeOptions?: InspectMediaOptions;
}): Promise<EnhancedAudioAssetResult> {
  const scratchDir = join(tmpdir(), `gre-enh-${randomUUID()}`);
  mkdirSync(scratchDir, { recursive: true });
  const enhancedWavPath = join(scratchDir, "enhanced-narration.wav");

  try {
    const provider = params.provider ?? new FfmpegLocalAudioEnhancer();
    const enhancement = await provider.enhance({
      inputPath: params.inputPath,
      outputPath: enhancedWavPath,
      sampleRateHz: params.sampleRateHz ?? 48000,
      channels: 2,
      preset: params.preset,
      abortSignal: params.abortSignal,
    });

    const ingested = await ingestLocalAsset(params.assetRepo, {
      sourcePath: enhancedWavPath,
      expectedMediaKind: "audio",
      dataDir: params.dataDir,
      ffprobeOptions: params.ffprobeOptions,
    });

    return {
      transformedAsset: ingested.asset,
      deduplicated: ingested.deduplicated,
      storageAbsPath: ingested.storageAbsPath,
      enhancement,
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}
