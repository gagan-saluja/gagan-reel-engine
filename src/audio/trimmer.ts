import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ingestLocalAsset,
  inspectMediaWithFfprobe,
  type InspectMediaOptions,
} from "../assets/index.js";
import type { SpeechTrimPlanV1 } from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import { sha256Canonical } from "../core/hashing.js";
import {
  AUDIO_SAMPLE_RATE_HZ,
  integerMsToAudioSamples,
} from "../core/rational-clock.js";
import type { AssetRecord, AssetRepository } from "../db/repositories/asset-repo.js";
import { getFfmpegVersionString, runFfmpegCommand, type FfmpegExecutor } from "./ffmpeg-exec.js";

export const AUDIO_TRIMMER_VERSION = "5.1.0" as const;

export interface TrimAudioWithPlanResult {
  transformedAsset: AssetRecord;
  deduplicated: boolean;
  storageAbsPath: string;
  actualDurationMs: number;
  sampleRateHz: number;
  channels: number;
  trimPlanHash: string;
  ffmpegVersion: string;
  filterGraph: string;
}

/**
 * Deterministically builds an FFmpeg `-filter_complex` graph that trims and concatenates
 * `SpeechTrimPlanV1.keepRegions` at exact 48 kHz integer samples into stereo `fltp`.
 */
export function buildAudioTrimConcatFilterGraph(trimPlan: SpeechTrimPlanV1): string {
  if (trimPlan.keepRegions.length === 0 || trimPlan.trimmedDurationMs <= 0) {
    throw new EngineError({
      code: "ERR_AUDIO_GRAPH_FAILED",
      category: "render",
      stage: "audio_mix",
      retryable: false,
      message: "Cannot trim audio with an empty SpeechTrimPlanV1 keepRegions list.",
    });
  }

  const parts: string[] = [];
  const concatInputs: string[] = [];

  for (let i = 0; i < trimPlan.keepRegions.length; i++) {
    const region = trimPlan.keepRegions[i]!;
    const startSample = integerMsToAudioSamples(region.sourceStartMs, AUDIO_SAMPLE_RATE_HZ);
    const endSample = integerMsToAudioSamples(region.sourceEndMs, AUDIO_SAMPLE_RATE_HZ);
    if (endSample <= startSample) {
      throw new EngineError({
        code: "ERR_AUDIO_GRAPH_FAILED",
        category: "render",
        stage: "audio_mix",
        retryable: false,
        message: `Trim keepRegion[${i}] has empty sample range [${startSample}, ${endSample}).`,
      });
    }
    const label = `[kr_${i}]`;
    parts.push(
      `[0:a]aresample=${AUDIO_SAMPLE_RATE_HZ},aformat=sample_fmts=fltp:channel_layouts=stereo,` +
        `atrim=start_sample=${startSample}:end_sample=${endSample},asetpts=PTS-STARTPTS${label}`
    );
    concatInputs.push(label);
  }

  if (concatInputs.length === 1) {
    parts.push(`${concatInputs[0]}anull[outa]`);
  } else {
    parts.push(`${concatInputs.join("")}concat=n=${concatInputs.length}:v=0:a=1[outa]`);
  }

  return parts.join(";");
}

/**
 * Applies a validated `SpeechTrimPlanV1` physically to source narration audio via FFmpeg,
 * verifies output duration/sample rate/channels, persists a brand-new content-addressed
 * WAV asset (leaving the original asset intact), and cleans temporary files on completion/failure.
 */
export async function trimAudioWithPlanAndPersist(params: {
  sourceAudioPath: string;
  trimPlan: SpeechTrimPlanV1;
  assetRepo: AssetRepository;
  dataDir?: string;
  ffmpegBin?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  executor?: FfmpegExecutor;
  ffprobeOptions?: InspectMediaOptions;
  durationToleranceMs?: number;
}): Promise<TrimAudioWithPlanResult> {
  if (!existsSync(params.sourceAudioPath)) {
    throw new EngineError({
      code: "ERR_ASSET_MISSING",
      category: "asset_integrity",
      stage: "audio_mix",
      retryable: false,
      message: `Source audio for silence trimming does not exist: '${params.sourceAudioPath}'.`,
    });
  }

  const filterGraph = buildAudioTrimConcatFilterGraph(params.trimPlan);
  const trimPlanHash = sha256Canonical(params.trimPlan).sha256;
  const scratchDir = join(tmpdir(), `gre-trim-${randomUUID()}`);
  mkdirSync(scratchDir, { recursive: true });
  const trimmedWavPath = join(scratchDir, "trimmed-narration.wav");

  try {
    const ffmpegVersion = await getFfmpegVersionString({
      ffmpegBin: params.ffmpegBin,
      executor: params.executor,
    });

    await runFfmpegCommand({
      bin: params.ffmpegBin,
      args: [
        "-y",
        "-hide_banner",
        "-i",
        params.sourceAudioPath,
        "-filter_complex",
        filterGraph,
        "-map",
        "[outa]",
        "-ar",
        String(AUDIO_SAMPLE_RATE_HZ),
        "-ac",
        "2",
        "-c:a",
        "pcm_s16le",
        trimmedWavPath,
      ],
      timeoutMs: params.timeoutMs ?? 60_000,
      abortSignal: params.abortSignal,
      executor: params.executor,
      stage: "audio_mix",
      errorCode: "ERR_AUDIO_GRAPH_FAILED",
    });

    if (params.abortSignal?.aborted) {
      throw new EngineError({
        code: "ERR_PROCESS_INTERRUPTED",
        category: "render",
        stage: "audio_mix",
        retryable: true,
        message: "Audio trim cancelled before verifying output.",
      });
    }

    const probe = await inspectMediaWithFfprobe(trimmedWavPath, "audio", params.ffprobeOptions);
    if (
      !probe.hasAudio ||
      probe.sampleRateHz !== AUDIO_SAMPLE_RATE_HZ ||
      probe.channels !== 2 ||
      probe.durationMs === null ||
      probe.durationMs <= 0
    ) {
      throw new EngineError({
        code: "ERR_AUDIO_GRAPH_FAILED",
        category: "render",
        stage: "audio_mix",
        retryable: false,
        message: `Trimmed narration WAV failed stream verification (sr=${probe.sampleRateHz}, ch=${probe.channels}, dur=${probe.durationMs}).`,
      });
    }

    const tolMs = params.durationToleranceMs ?? 30;
    const deltaMs = Math.abs(probe.durationMs - params.trimPlan.trimmedDurationMs);
    if (deltaMs > tolMs) {
      throw new EngineError({
        code: "ERR_AUDIO_GRAPH_FAILED",
        category: "render",
        stage: "audio_mix",
        retryable: false,
        message: `Trimmed narration duration (${probe.durationMs}ms) diverges from SpeechTrimPlanV1 (${params.trimPlan.trimmedDurationMs}ms) by ${deltaMs}ms > ${tolMs}ms.`,
      });
    }

    const ingested = await ingestLocalAsset(params.assetRepo, {
      sourcePath: trimmedWavPath,
      expectedMediaKind: "audio",
      dataDir: params.dataDir,
      ffprobeOptions: params.ffprobeOptions,
    });

    return {
      transformedAsset: ingested.asset,
      deduplicated: ingested.deduplicated,
      storageAbsPath: ingested.storageAbsPath,
      actualDurationMs: probe.durationMs,
      sampleRateHz: probe.sampleRateHz,
      channels: probe.channels,
      trimPlanHash,
      ffmpegVersion,
      filterGraph,
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}
