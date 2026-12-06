import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { EngineError } from "../core/errors.js";
import { AUDIO_SAMPLE_RATE_HZ } from "../core/rational-clock.js";
import { computeFileSha256, inspectMediaWithFfprobe, type InspectMediaOptions } from "../assets/index.js";
import { runFfmpegCommand, type FfmpegExecutor } from "./ffmpeg-exec.js";

export interface MuxHybridOptions {
  silentVideoPath: string;
  mixedAudioPath: string | null;
  outputMp4Path: string;
  audioBitrate?: string;
  ffmpegBin?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  executor?: FfmpegExecutor;
  ffprobeOptions?: InspectMediaOptions;
}

export interface MuxHybridResult {
  outputMp4Path: string;
  sha256: string;
  byteSize: number;
  actualVideoDurationMs: number;
  actualAudioDurationMs: number | null;
  actualContainerDurationMs: number;
  actualAudioInitialPaddingSamples: number | null;
  durationMs: number;
}

/**
 * Stage 3 Hybrid Approach C Muxer:
 * Combines Remotion-rendered CFR H.264 silent visuals (`-c:v copy -fps_mode cfr`) with
 * FFmpeg-mastered 48 kHz audio encoded to AAC (`+faststart`), without hardcoding
 * encoder priming delay. Cleans partial output on failure.
 */
export async function muxVideoAndAudioHybridC(params: MuxHybridOptions): Promise<MuxHybridResult> {
  if (!existsSync(params.silentVideoPath)) {
    throw new EngineError({
      code: "ERR_MUX_FAILED",
      category: "render",
      stage: "av_mux",
      retryable: false,
      message: `Silent video input '${params.silentVideoPath}' does not exist.`,
    });
  }
  if (params.mixedAudioPath && !existsSync(params.mixedAudioPath)) {
    throw new EngineError({
      code: "ERR_MUX_FAILED",
      category: "render",
      stage: "av_mux",
      retryable: false,
      message: `Mixed audio input '${params.mixedAudioPath}' does not exist.`,
    });
  }

  mkdirSync(dirname(params.outputMp4Path), { recursive: true });
  const audioBitrate = params.audioBitrate ?? "192k";
  const t0 = performance.now();

  const args = params.mixedAudioPath
    ? [
        "-y",
        "-i",
        params.silentVideoPath,
        "-i",
        params.mixedAudioPath,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-fps_mode",
        "cfr",
        "-c:a",
        "aac",
        "-b:a",
        audioBitrate,
        "-ar",
        String(AUDIO_SAMPLE_RATE_HZ),
        "-ac",
        "2",
        "-movflags",
        "+faststart",
        params.outputMp4Path,
      ]
    : [
        "-y",
        "-i",
        params.silentVideoPath,
        "-map",
        "0:v:0",
        "-c:v",
        "copy",
        "-fps_mode",
        "cfr",
        "-an",
        "-movflags",
        "+faststart",
        params.outputMp4Path,
      ];

  try {
    await runFfmpegCommand({
      bin: params.ffmpegBin,
      args,
      timeoutMs: params.timeoutMs ?? 60_000,
      abortSignal: params.abortSignal,
      executor: params.executor,
      stage: "av_mux",
      errorCode: "ERR_MUX_FAILED",
    });

    const probed = await inspectMediaWithFfprobe(
      params.outputMp4Path,
      "video",
      params.ffprobeOptions
    );
    const rawParsed = JSON.parse(probed.rawJson) as {
      streams?: Array<{ codec_type?: string; initial_padding?: unknown }>;
    };
    const audioRaw = (rawParsed.streams ?? []).find((s) => s.codec_type === "audio");
    const rawInitPad = audioRaw ? Number(audioRaw.initial_padding ?? 0) : null;
    const actualAudioInitialPaddingSamples =
      rawInitPad !== null && Number.isFinite(rawInitPad) && rawInitPad >= 0 ? rawInitPad : null;

    const { sha256, byteSize } = await computeFileSha256(params.outputMp4Path);

    return {
      outputMp4Path: params.outputMp4Path,
      sha256,
      byteSize,
      actualVideoDurationMs: probed.videoDurationMs ?? probed.durationMs ?? 0,
      actualAudioDurationMs: probed.hasAudio ? (probed.audioDurationMs ?? probed.durationMs ?? 0) : null,
      actualContainerDurationMs: probed.durationMs ?? 0,
      actualAudioInitialPaddingSamples,
      durationMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    if (existsSync(params.outputMp4Path)) {
      try {
        rmSync(params.outputMp4Path, { force: true });
      } catch {
        // Ignore partial cleanup failure
      }
    }
    throw err;
  }
}
