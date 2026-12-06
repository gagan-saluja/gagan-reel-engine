import { spawn } from "node:child_process";
import { EngineError } from "../core/errors.js";
import type { RationalFrameRate } from "../core/rational-clock.js";
import type { MediaKind } from "../db/repositories/asset-repo.js";

export interface FfprobeRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type FfprobeExecutor = (
  bin: string,
  args: string[],
  timeoutMs: number
) => Promise<FfprobeRunResult>;

export interface ProbedMediaMetadata {
  containerFormat: string | null;
  containerLongName: string | null;
  durationMs: number | null;
  byteSize: number | null;
  hasVideo: boolean;
  videoCodec: string | null;
  width: number | null;
  height: number | null;
  pixelFormat: string | null;
  avgFrameRate: RationalFrameRate | null;
  rFrameRate: RationalFrameRate | null;
  isVariableFrameRate: boolean;
  videoDurationMs: number | null;
  videoBitRateBps: number | null;
  hasAudio: boolean;
  audioCodec: string | null;
  sampleRateHz: number | null;
  channels: number | null;
  channelLayout: string | null;
  audioDurationMs: number | null;
  audioBitRateBps: number | null;
  rawJson: string;
}

export interface InspectMediaOptions {
  ffprobeBin?: string;
  timeoutMs?: number;
  executor?: FfprobeExecutor;
}

interface RawFfprobeStream {
  codec_type?: unknown;
  codec_name?: unknown;
  width?: unknown;
  height?: unknown;
  pix_fmt?: unknown;
  avg_frame_rate?: unknown;
  r_frame_rate?: unknown;
  sample_rate?: unknown;
  channels?: unknown;
  channel_layout?: unknown;
  duration?: unknown;
  bit_rate?: unknown;
}

interface RawFfprobeOutput {
  format?: {
    format_name?: unknown;
    format_long_name?: unknown;
    duration?: unknown;
    size?: unknown;
  };
  streams?: RawFfprobeStream[];
}

export const defaultFfprobeExecutor: FfprobeExecutor = (bin, args, timeoutMs) =>
  new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });
  });

export function parseFfprobeRational(value: unknown): RationalFrameRate | null {
  if (typeof value !== "string" || !value.includes("/")) {
    return null;
  }
  const [rawNum, rawDen] = value.split("/");
  const num = Number(rawNum);
  const den = Number(rawDen);
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) {
    return null;
  }
  return { numerator: num, denominator: den };
}

function parseOptionalPositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function parseOptionalDurationMs(value: unknown): number | null {
  if (value === undefined || value === null || value === "N/A") {
    return null;
  }
  const sec = Number(value);
  if (!Number.isFinite(sec) || sec < 0) {
    return null;
  }
  return Math.round(sec * 1000);
}

function areRationalsClose(a: RationalFrameRate | null, b: RationalFrameRate | null): boolean {
  if (!a || !b) return true;
  const valA = a.numerator / a.denominator;
  const valB = b.numerator / b.denominator;
  return Math.abs(valA - valB) / Math.max(valA, valB) < 0.02;
}

/**
 * Runs FFprobe safely without shell interpolation and validates structured
 * stream metadata according to the asset's expected `mediaKind`.
 */
export async function inspectMediaWithFfprobe(
  filePath: string,
  expectedKind: Extract<MediaKind, "audio" | "video" | "image">,
  options: InspectMediaOptions = {}
): Promise<ProbedMediaMetadata> {
  const bin = options.ffprobeBin ?? "ffprobe";
  const timeoutMs = options.timeoutMs ?? 10_000;
  const executor = options.executor ?? defaultFfprobeExecutor;

  const args = ["-v", "error", "-show_format", "-show_streams", "-of", "json", filePath];

  let execResult: FfprobeRunResult;
  try {
    execResult = await executor(bin, args, timeoutMs);
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code ?? "")
        : "";
    if (code === "ENOENT") {
      throw new EngineError(
        {
          code: "ERR_FFPROBE_UNAVAILABLE",
          category: "asset_integrity",
          stage: "asset_ingest",
          retryable: false,
          message: `FFprobe executable '${bin}' was not found on PATH.`,
          remediation: "Install FFmpeg/FFprobe or configure the ffprobe executable path.",
        },
        { cause: err }
      );
    }
    throw new EngineError(
      {
        code: "ERR_FFPROBE_FAILED",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Failed executing FFprobe for '${filePath}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
      { cause: err }
    );
  }

  if (execResult.timedOut) {
    throw new EngineError({
      code: "ERR_FFPROBE_TIMEOUT",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: true,
      message: `FFprobe timed out after ${timeoutMs} ms inspecting '${filePath}'.`,
      details: { timeoutMs },
    });
  }

  if (execResult.exitCode !== 0) {
    const stderr = execResult.stderr.trim();
    throw new EngineError({
      code: "ERR_MEDIA_CORRUPT_FFPROBE",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `FFprobe failed (exit ${execResult.exitCode}) inspecting '${filePath}': ${
        stderr || "unreadable or corrupt media"
      }`,
      details: { exitCode: execResult.exitCode, stderr },
    });
  }

  let parsed: RawFfprobeOutput;
  try {
    parsed = JSON.parse(execResult.stdout) as RawFfprobeOutput;
  } catch (err) {
    throw new EngineError(
      {
        code: "ERR_FFPROBE_FAILED",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `FFprobe returned malformed JSON for '${filePath}'.`,
      },
      { cause: err }
    );
  }

  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.streams)) {
    throw new EngineError({
      code: "ERR_FFPROBE_FAILED",
      category: "asset_integrity",
      stage: "asset_ingest",
      retryable: false,
      message: `FFprobe JSON output missing 'streams' array for '${filePath}'.`,
    });
  }

  const videoStream = parsed.streams.find((s) => s.codec_type === "video") ?? null;
  const audioStream = parsed.streams.find((s) => s.codec_type === "audio") ?? null;

  const avgFrameRate = videoStream ? parseFfprobeRational(videoStream.avg_frame_rate) : null;
  const rFrameRate = videoStream ? parseFfprobeRational(videoStream.r_frame_rate) : null;

  const width = videoStream ? parseOptionalPositiveInt(videoStream.width) : null;
  const height = videoStream ? parseOptionalPositiveInt(videoStream.height) : null;
  const videoCodec =
    videoStream && typeof videoStream.codec_name === "string" ? videoStream.codec_name : null;

  const sampleRateHz = audioStream ? parseOptionalPositiveInt(audioStream.sample_rate) : null;
  const channels = audioStream ? parseOptionalPositiveInt(audioStream.channels) : null;
  const audioCodec =
    audioStream && typeof audioStream.codec_name === "string" ? audioStream.codec_name : null;

  const containerDurationMs = parseOptionalDurationMs(parsed.format?.duration);
  const videoDurationMs = videoStream ? parseOptionalDurationMs(videoStream.duration) : null;
  const audioDurationMs = audioStream ? parseOptionalDurationMs(audioStream.duration) : null;
  const effectiveDurationMs = containerDurationMs ?? videoDurationMs ?? audioDurationMs;

  if (expectedKind === "video") {
    if (!videoStream || !videoCodec || !width || !height) {
      throw new EngineError({
        code: "ERR_UNSUPPORTED_MEDIA_CODEC",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Video asset '${filePath}' lacks a valid video stream with dimensions and codec.`,
      });
    }
  } else if (expectedKind === "audio") {
    if (!audioStream || !audioCodec || !sampleRateHz || !channels) {
      throw new EngineError({
        code: "ERR_UNSUPPORTED_MEDIA_CODEC",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Audio asset '${filePath}' lacks a valid audio stream with sample rate, channels, and codec.`,
      });
    }
  } else if (expectedKind === "image") {
    if (!videoStream || !videoCodec || !width || !height) {
      throw new EngineError({
        code: "ERR_UNSUPPORTED_MEDIA_CODEC",
        category: "asset_integrity",
        stage: "asset_ingest",
        retryable: false,
        message: `Image asset '${filePath}' lacks valid decoded image dimensions and codec.`,
      });
    }
  }

  return {
    containerFormat:
      typeof parsed.format?.format_name === "string" ? parsed.format.format_name : null,
    containerLongName:
      typeof parsed.format?.format_long_name === "string" ? parsed.format.format_long_name : null,
    durationMs: effectiveDurationMs,
    byteSize: parseOptionalPositiveInt(parsed.format?.size),
    hasVideo: Boolean(videoStream),
    videoCodec,
    width,
    height,
    pixelFormat:
      videoStream && typeof videoStream.pix_fmt === "string" ? videoStream.pix_fmt : null,
    avgFrameRate,
    rFrameRate,
    isVariableFrameRate: !areRationalsClose(avgFrameRate, rFrameRate),
    videoDurationMs,
    videoBitRateBps: videoStream ? parseOptionalPositiveInt(videoStream.bit_rate) : null,
    hasAudio: Boolean(audioStream),
    audioCodec,
    sampleRateHz,
    channels,
    channelLayout:
      audioStream && typeof audioStream.channel_layout === "string"
        ? audioStream.channel_layout
        : null,
    audioDurationMs,
    audioBitRateBps: audioStream ? parseOptionalPositiveInt(audioStream.bit_rate) : null,
    rawJson: JSON.stringify(parsed),
  };
}

const FFPROBE_VERSION_CACHE = new Map<string, string>();

export async function getFfprobeVersionString(
  options?: InspectMediaOptions
): Promise<string> {
  const bin = options?.ffprobeBin ?? "ffprobe";
  const timeoutMs = options?.timeoutMs ?? 10_000;
  const executor = options?.executor ?? defaultFfprobeExecutor;

  if (!options?.executor && FFPROBE_VERSION_CACHE.has(bin)) {
    return FFPROBE_VERSION_CACHE.get(bin)!;
  }

  try {
    const res = await executor(bin, ["-version"], timeoutMs);
    if (res.exitCode !== 0) {
      return "unknown";
    }
    const firstLine = res.stdout.split(/\r?\n/)[0] ?? "";
    const match = firstLine.match(/ffprobe version\s+([^\s]+)/i);
    const ver = match ? match[1]! : firstLine.trim() || "unknown";
    if (!options?.executor) {
      FFPROBE_VERSION_CACHE.set(bin, ver);
    }
    return ver;
  } catch {
    return "unknown";
  }
}
