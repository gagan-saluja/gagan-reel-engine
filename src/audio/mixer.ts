import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { TimelineIRV1 } from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import { AUDIO_SAMPLE_RATE_HZ } from "../core/rational-clock.js";
import { computeFileSha256, inspectMediaWithFfprobe, type InspectMediaOptions } from "../assets/index.js";
import { runFfmpegCommand, type FfmpegExecutor } from "./ffmpeg-exec.js";

export interface AudioMasteringOptions {
  loudnormEnabled?: boolean;
  loudnormTwoPass?: boolean;
  targetLra?: number;
  ffmpegBin?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  executor?: FfmpegExecutor;
  ffprobeOptions?: InspectMediaOptions;
}

export interface PlannedAudioClipNode {
  clipId: string;
  track: TimelineIRV1["audioClips"][number]["track"];
  sourcePath: string;
  sourceTrimStartSample: number;
  sourceTrimEndSample: number;
  timelineStartSample: number;
  timelineEndSample: number;
  gainDb: number;
  fadeInSamples: number;
  fadeOutSamples: number;
}

export interface PlannedAudioGraph {
  sampleRateHz: 48000;
  channels: 2;
  totalSamples: number;
  expectedDurationMs: number;
  clipNodes: PlannedAudioClipNode[];
  inputs: string[];
  filterBase: string[];
  targetIntegratedLufs: number;
  targetTruePeakDbtp: number;
  duckingApplied: boolean;
}

export interface RenderedAudioStemResult {
  outputPath: string;
  sha256: string;
  byteSize: number;
  sourceDurationMs: number | null;
  expectedDurationMs: number;
  actualDurationMs: number;
  sampleRateHz: number;
  channels: number;
  filterGraph: string;
  loudnormTwoPassUsed: boolean;
  loudnormPass1Metrics?: Record<string, string>;
  durationMs: number;
}

function clampSidechainThreshold(thresholdDb: number): number {
  const lin = Math.pow(10, thresholdDb / 20);
  // FFmpeg sidechaincompress accepts [0.000976563, 1]
  return Math.min(1, Math.max(0.001, Number(lin.toFixed(6))));
}

function clampMsRange(ms: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, ms));
}

/**
 * Deterministically builds an exact-48kHz FFmpeg filter_complex mix graph
 * from `TimelineIRV1.audioClips`, separating pure graph planning from execution.
 */
export function planAudioMixGraph(params: {
  ir: TimelineIRV1;
  assetPathsById: ReadonlyMap<string, string>;
  verifyPathsOnDisk?: boolean;
}): PlannedAudioGraph {
  const { ir, assetPathsById } = params;
  const totalSamples = ir.audio.totalSamples;
  const totalSecExact = (totalSamples / AUDIO_SAMPLE_RATE_HZ).toFixed(6);
  const expectedDurationMs = Math.round((totalSamples * 1000) / AUDIO_SAMPLE_RATE_HZ);

  const inputs: string[] = [
    "-f",
    "lavfi",
    "-i",
    `anullsrc=channel_layout=stereo:sample_rate=${AUDIO_SAMPLE_RATE_HZ}:d=${totalSecExact}`,
  ];
  const filterParts: string[] = [
    `[0:a]atrim=start_sample=0:end_sample=${totalSamples},asetpts=PTS-STARTPTS[base]`,
  ];

  const clipNodes: PlannedAudioClipNode[] = [];
  const narrationLabels: string[] = [];
  const bgmNodes: Array<{ label: string; clip: TimelineIRV1["audioClips"][number] }> = [];
  const otherLabels: string[] = [];

  for (let idx = 0; idx < ir.audioClips.length; idx++) {
    const clip = ir.audioClips[idx]!;
    const sourcePath = assetPathsById.get(clip.engineAssetId);
    if (!sourcePath) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "audio_mix",
        retryable: false,
        message: `Audio clip '${clip.clipId}' references missing asset '${clip.engineAssetId}'.`,
      });
    }
    if (params.verifyPathsOnDisk !== false && !existsSync(sourcePath)) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "audio_mix",
        retryable: false,
        message: `Audio asset file '${sourcePath}' for clip '${clip.clipId}' is missing on disk.`,
      });
    }

    const trimSpan = clip.sourceTrimEndSample - clip.sourceTrimStartSample;
    const tlSpan = clip.timelineEndSample - clip.timelineStartSample;
    if (trimSpan <= 0 || tlSpan <= 0 || !Number.isFinite(clip.gainDb)) {
      throw new EngineError({
        code: "ERR_AUDIO_GRAPH_FAILED",
        category: "render",
        stage: "audio_mix",
        retryable: false,
        message: `Invalid sample range or gain on audio clip '${clip.clipId}'.`,
      });
    }

    const effectiveTrimEnd = clip.sourceTrimStartSample + Math.min(trimSpan, tlSpan);
    const clipSampleLen = effectiveTrimEnd - clip.sourceTrimStartSample;
    if (clip.fadeInSamples + clip.fadeOutSamples > clipSampleLen) {
      throw new EngineError({
        code: "ERR_AUDIO_GRAPH_FAILED",
        category: "render",
        stage: "audio_mix",
        retryable: false,
        message: `Audio clip '${clip.clipId}' fade durations (${clip.fadeInSamples} + ${clip.fadeOutSamples} samples) exceed clip length (${clipSampleLen} samples).`,
      });
    }

    const inputIdx = idx + 1;
    inputs.push("-i", sourcePath);

    const chain: string[] = [
      `aresample=${AUDIO_SAMPLE_RATE_HZ}`,
      "aformat=sample_fmts=fltp:channel_layouts=stereo",
      `atrim=start_sample=${clip.sourceTrimStartSample}:end_sample=${effectiveTrimEnd}`,
      "asetpts=PTS-STARTPTS",
    ];

    if (clip.fadeInSamples > 0) {
      chain.push(`afade=t=in:ns=${clip.fadeInSamples}`);
    }
    if (clip.fadeOutSamples > 0) {
      const fadeOutStart = Math.max(0, clipSampleLen - clip.fadeOutSamples);
      chain.push(`afade=t=out:ss=${fadeOutStart}:ns=${clip.fadeOutSamples}`);
    }
    if (clip.gainDb !== 0) {
      chain.push(`volume=${clip.gainDb.toFixed(3)}dB`);
    }
    if (clip.timelineStartSample > 0) {
      chain.push(`adelay=${clip.timelineStartSample}S:all=1`);
    }

    const label = `[ac_${idx}]`;
    filterParts.push(`[${inputIdx}:a]${chain.join(",")}${label}`);

    clipNodes.push({
      clipId: clip.clipId,
      track: clip.track,
      sourcePath,
      sourceTrimStartSample: clip.sourceTrimStartSample,
      sourceTrimEndSample: effectiveTrimEnd,
      timelineStartSample: clip.timelineStartSample,
      timelineEndSample: clip.timelineEndSample,
      gainDb: clip.gainDb,
      fadeInSamples: clip.fadeInSamples,
      fadeOutSamples: clip.fadeOutSamples,
    });

    if (clip.track === "narration") {
      narrationLabels.push(label);
    } else if (clip.track === "bgm") {
      bgmNodes.push({ label, clip });
    } else {
      // original_video and sfx
      otherLabels.push(label);
    }
  }

  const mixInputs: string[] = ["[base]"];
  const anyBgmWantsDucking = bgmNodes.some((b) => Boolean(b.clip.duckingTarget));
  const duckingApplied = anyBgmWantsDucking && narrationLabels.length > 0;

  if (narrationLabels.length > 0) {
    if (duckingApplied) {
      if (narrationLabels.length === 1) {
        filterParts.push(
          `${narrationLabels[0]}asplit=2[narr_mix][narr_sc_raw];[narr_sc_raw]apad=whole_len=${totalSamples},atrim=start_sample=0:end_sample=${totalSamples},asetpts=PTS-STARTPTS[narr_sc]`
        );
      } else {
        filterParts.push(
          `${narrationLabels.join("")}amix=inputs=${narrationLabels.length}:duration=longest:normalize=0,asplit=2[narr_mix][narr_sc_raw];[narr_sc_raw]apad=whole_len=${totalSamples},atrim=start_sample=0:end_sample=${totalSamples},asetpts=PTS-STARTPTS[narr_sc]`
        );
      }
      mixInputs.push("[narr_mix]");
    } else {
      mixInputs.push(...narrationLabels);
    }
  }

  if (bgmNodes.length > 0) {
    const rawMusic = bgmNodes.length === 1 ? bgmNodes[0]!.label : "[bgm_raw]";
    if (bgmNodes.length > 1) {
      filterParts.push(
        `${bgmNodes.map((b) => b.label).join("")}amix=inputs=${bgmNodes.length}:duration=longest:normalize=0[bgm_raw]`
      );
    }

    if (duckingApplied) {
      const duckSpec = bgmNodes.find((b) => b.clip.duckingTarget)?.clip.duckingTarget!;
      const threshLin = clampSidechainThreshold(duckSpec.thresholdDb);
      const duckReductionFactor = Math.max(1, Math.min(20, Math.round(Math.abs(duckSpec.duckGainDb) / 2)));
      const attack = clampMsRange(Math.max(1, duckSpec.attackMs), 0.01, 2000);
      const release = clampMsRange(Math.max(10, duckSpec.releaseMs), 0.01, 9000);
      filterParts.push(
        `${rawMusic}[narr_sc]sidechaincompress=threshold=${threshLin}:ratio=${duckReductionFactor}:attack=${attack}:release=${release}:makeup=1[bgm_ducked]`
      );
      mixInputs.push("[bgm_ducked]");
    } else {
      mixInputs.push(rawMusic);
    }
  }

  mixInputs.push(...otherLabels);

  filterParts.push(
    `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:normalize=0,atrim=start_sample=0:end_sample=${totalSamples},asetpts=PTS-STARTPTS[pre_norm]`
  );

  return {
    sampleRateHz: AUDIO_SAMPLE_RATE_HZ,
    channels: 2,
    totalSamples,
    expectedDurationMs,
    clipNodes,
    inputs,
    filterBase: filterParts,
    targetIntegratedLufs: ir.audio.targetIntegratedLufs,
    targetTruePeakDbtp: ir.audio.targetTruePeakDbtp,
    duckingApplied,
  };
}

/**
 * Renders the mastered 48 kHz stereo PCM WAV audio stem using FFmpeg 2-pass loudnorm
 * (when clips exist) and verifies exact stream metadata via FFprobe.
 */
export async function renderMasteredAudioStem(params: {
  ir: TimelineIRV1;
  assetPathsById: ReadonlyMap<string, string>;
  outputPath: string;
  options?: AudioMasteringOptions;
}): Promise<RenderedAudioStemResult> {
  const opts = params.options ?? {};
  const graph = planAudioMixGraph({
    ir: params.ir,
    assetPathsById: params.assetPathsById,
    verifyPathsOnDisk: true,
  });

  mkdirSync(dirname(params.outputPath), { recursive: true });
  const t0 = performance.now();

  let usedGraph = "";
  let loudnormTwoPassUsed = false;
  let loudnormPass1Metrics: Record<string, string> | undefined;

  const codecArgs = [
    "-c:a",
    "pcm_s16le",
    "-ar",
    String(AUDIO_SAMPLE_RATE_HZ),
    "-ac",
    "2",
  ];

  const enableLoudnorm = opts.loudnormEnabled !== false && graph.clipNodes.length > 0;
  const targetI = graph.targetIntegratedLufs;
  const targetTp = graph.targetTruePeakDbtp;
  const targetLra = opts.targetLra ?? 7;

  try {
    if (enableLoudnorm && opts.loudnormTwoPass !== false) {
      const pass1Graph = `${graph.filterBase.join(";")};[pre_norm]loudnorm=I=${targetI}:TP=${targetTp}:LRA=${targetLra}:print_format=json[outa]`;
      const pass1 = await runFfmpegCommand({
        bin: opts.ffmpegBin,
        args: ["-y", ...graph.inputs, "-filter_complex", pass1Graph, "-map", "[outa]", "-f", "null", "-"],
        timeoutMs: opts.timeoutMs,
        abortSignal: opts.abortSignal,
        executor: opts.executor,
        stage: "audio_mix",
        errorCode: "ERR_AUDIO_GRAPH_FAILED",
      });

      const jsonMatch = pass1.stderr.match(/\{[\s\S]*"input_i"[\s\S]*?\}/);
      const parsedPass1 = jsonMatch ? (JSON.parse(jsonMatch[0]) as Record<string, string>) : null;

      // Linear 2-pass loudnorm requires finite non--inf measured loudness values
      const measuredI = parsedPass1 ? Number(parsedPass1.input_i) : NaN;
      const measuredTp = parsedPass1 ? Number(parsedPass1.input_tp) : NaN;
      const measuredLra = parsedPass1 ? Number(parsedPass1.input_lra) : NaN;
      const measuredThresh = parsedPass1 ? Number(parsedPass1.input_thresh) : NaN;
      const targetOffset = parsedPass1 ? Number(parsedPass1.target_offset) : NaN;

      if (
        parsedPass1 &&
        Number.isFinite(measuredI) &&
        Number.isFinite(measuredTp) &&
        Number.isFinite(measuredLra) &&
        Number.isFinite(measuredThresh) &&
        Number.isFinite(targetOffset)
      ) {
        loudnormPass1Metrics = parsedPass1;
        loudnormTwoPassUsed = true;
        const lnArgs = [
          `I=${targetI}`,
          `TP=${targetTp}`,
          `LRA=${targetLra}`,
          `measured_I=${parsedPass1.input_i}`,
          `measured_TP=${parsedPass1.input_tp}`,
          `measured_LRA=${parsedPass1.input_lra}`,
          `measured_thresh=${parsedPass1.input_thresh}`,
          `offset=${parsedPass1.target_offset}`,
          "linear=true",
        ].join(":");
        // Downsample loudnorm's 192kHz internal rate back to 48kHz BEFORE sample-exact atrim
        usedGraph = `${graph.filterBase.join(";")};[pre_norm]loudnorm=${lnArgs},aresample=${AUDIO_SAMPLE_RATE_HZ},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=0:end_sample=${graph.totalSamples},asetpts=PTS-STARTPTS[outa]`;
      } else {
        usedGraph = `${graph.filterBase.join(";")};[pre_norm]loudnorm=I=${targetI}:TP=${targetTp}:LRA=${targetLra},aresample=${AUDIO_SAMPLE_RATE_HZ},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=0:end_sample=${graph.totalSamples},asetpts=PTS-STARTPTS[outa]`;
      }

      await runFfmpegCommand({
        bin: opts.ffmpegBin,
        args: ["-y", ...graph.inputs, "-filter_complex", usedGraph, "-map", "[outa]", ...codecArgs, params.outputPath],
        timeoutMs: opts.timeoutMs,
        abortSignal: opts.abortSignal,
        executor: opts.executor,
        stage: "audio_mix",
        errorCode: "ERR_AUDIO_GRAPH_FAILED",
      });
    } else if (enableLoudnorm) {
      usedGraph = `${graph.filterBase.join(";")};[pre_norm]loudnorm=I=${targetI}:TP=${targetTp}:LRA=${targetLra},aresample=${AUDIO_SAMPLE_RATE_HZ},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=0:end_sample=${graph.totalSamples},asetpts=PTS-STARTPTS[outa]`;
      await runFfmpegCommand({
        bin: opts.ffmpegBin,
        args: ["-y", ...graph.inputs, "-filter_complex", usedGraph, "-map", "[outa]", ...codecArgs, params.outputPath],
        timeoutMs: opts.timeoutMs,
        abortSignal: opts.abortSignal,
        executor: opts.executor,
        stage: "audio_mix",
        errorCode: "ERR_AUDIO_GRAPH_FAILED",
      });
    } else {
      // Preserve explicit loudnormEnabled=false user gain levels while applying a transparent -1.0 dBFS peak limiter so PCM 16-bit sums cannot hard-clip
      const baseWithoutOut = graph.filterBase.join(";");
      usedGraph =
        graph.clipNodes.length > 0
          ? `${baseWithoutOut};[pre_norm]alimiter=limit=0.89125:level=disabled:attack=5:release=50,aresample=${AUDIO_SAMPLE_RATE_HZ},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=0:end_sample=${graph.totalSamples},asetpts=PTS-STARTPTS[outa]`
          : baseWithoutOut.replace("[pre_norm]", "[outa]");
      await runFfmpegCommand({
        bin: opts.ffmpegBin,
        args: ["-y", ...graph.inputs, "-filter_complex", usedGraph, "-map", "[outa]", ...codecArgs, params.outputPath],
        timeoutMs: opts.timeoutMs,
        abortSignal: opts.abortSignal,
        executor: opts.executor,
        stage: "audio_mix",
        errorCode: "ERR_AUDIO_GRAPH_FAILED",
      });
    }

    const probed = await inspectMediaWithFfprobe(params.outputPath, "audio", opts.ffprobeOptions);
    if (!probed.hasAudio || probed.sampleRateHz !== AUDIO_SAMPLE_RATE_HZ || probed.channels !== 2) {
      throw new EngineError({
        code: "ERR_AUDIO_GRAPH_FAILED",
        category: "render",
        stage: "audio_mix",
        retryable: false,
        message: `Mixed audio stem '${params.outputPath}' has unexpected format (${probed.sampleRateHz}Hz, ${probed.channels}ch).`,
      });
    }

    const { sha256, byteSize } = await computeFileSha256(params.outputPath);
    return {
      outputPath: params.outputPath,
      sha256,
      byteSize,
      sourceDurationMs: probed.audioDurationMs ?? probed.durationMs,
      expectedDurationMs: graph.expectedDurationMs,
      actualDurationMs: probed.audioDurationMs ?? probed.durationMs ?? 0,
      sampleRateHz: probed.sampleRateHz,
      channels: probed.channels,
      filterGraph: usedGraph,
      loudnormTwoPassUsed,
      loudnormPass1Metrics,
      durationMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    if (existsSync(params.outputPath)) {
      try {
        rmSync(params.outputPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
    throw err;
  }
}
