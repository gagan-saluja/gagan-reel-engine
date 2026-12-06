import { spawn } from "node:child_process";
import { EngineError, type EngineErrorCode } from "../core/errors.js";

export interface FfmpegRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
}

export type FfmpegExecutor = (
  bin: string,
  args: string[],
  timeoutMs: number,
  abortSignal?: AbortSignal
) => Promise<FfmpegRunResult>;

export const defaultFfmpegExecutor: FfmpegExecutor = (bin, args, timeoutMs, abortSignal) =>
  new Promise((resolvePromise, rejectPromise) => {
    if (abortSignal?.aborted) {
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: "Aborted before FFmpeg spawn",
        aborted: true,
      });
      return;
    }

    const child = spawn(bin, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout?.on("data", (c: Buffer) => stdoutChunks.push(c));
    child.stderr?.on("data", (c: Buffer) => stderrChunks.push(c));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
      });
    });
  });

export async function runFfmpegCommand(params: {
  bin?: string;
  args: string[];
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  executor?: FfmpegExecutor;
  stage?: "audio_mix" | "av_mux" | "qc_verify";
  errorCode?: EngineErrorCode;
}): Promise<{ stdout: string; stderr: string; durationMs: number }> {
  const bin = params.bin ?? "ffmpeg";
  const timeoutMs = params.timeoutMs ?? 60_000;
  const executor = params.executor ?? defaultFfmpegExecutor;
  const stage = params.stage ?? "audio_mix";
  const failCode = params.errorCode ?? "ERR_FFMPEG_FAILED";

  if (params.abortSignal?.aborted) {
    throw new EngineError({
      code: "ERR_PROCESS_INTERRUPTED",
      category: "render",
      stage,
      retryable: true,
      message: "FFmpeg execution aborted before start.",
    });
  }

  const t0 = performance.now();
  let res: FfmpegRunResult;
  try {
    res = await executor(bin, params.args, timeoutMs, params.abortSignal);
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code ?? "")
        : "";
    throw new EngineError(
      {
        code: failCode,
        category: "render",
        stage,
        retryable: code !== "ENOENT",
        message:
          code === "ENOENT"
            ? `FFmpeg executable '${bin}' was not found on PATH.`
            : `Failed invoking FFmpeg '${bin}': ${err instanceof Error ? err.message : String(err)}`,
      },
      { cause: err }
    );
  }
  const durationMs = Math.round(performance.now() - t0);

  if (res.aborted || params.abortSignal?.aborted) {
    throw new EngineError({
      code: "ERR_PROCESS_INTERRUPTED",
      category: "render",
      stage,
      retryable: true,
      message: "FFmpeg process aborted cleanly.",
    });
  }

  if (res.timedOut) {
    throw new EngineError({
      code: failCode,
      category: "render",
      stage,
      retryable: true,
      message: `FFmpeg timed out after ${timeoutMs} ms.`,
      details: { timeoutMs },
    });
  }

  if (res.exitCode !== 0) {
    throw new EngineError({
      code: failCode,
      category: "render",
      stage,
      retryable: false,
      message: `FFmpeg failed (exit ${res.exitCode}): ${res.stderr.trim() || "unknown error"}`,
      details: { exitCode: res.exitCode, stderrTail: res.stderr.trim().slice(-1000) },
    });
  }

  return { stdout: res.stdout, stderr: res.stderr, durationMs };
}

export async function getFfmpegVersionString(options?: {
  ffmpegBin?: string;
  executor?: FfmpegExecutor;
}): Promise<string> {
  const res = await runFfmpegCommand({
    bin: options?.ffmpegBin,
    args: ["-version"],
    timeoutMs: 10_000,
    executor: options?.executor,
    stage: "qc_verify",
    errorCode: "ERR_FFMPEG_FAILED",
  });
  const firstLine = res.stdout.split(/\r?\n/)[0] ?? "";
  const match = firstLine.match(/ffmpeg version\s+([^\s]+)/i);
  return match ? match[1]! : firstLine.trim() || "unknown";
}
