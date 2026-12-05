import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  RecognizedSpeechSegmentSchema,
  RecognizedSpeechWordSchema,
  type RecognizedSpeechSegment,
  type RecognizedSpeechWord,
  type SpeechProviderCapabilities,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import type {
  SpeechRecognitionInput,
  SpeechRecognitionOutput,
  SpeechRecognitionProvider,
} from "./provider.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const WorkerOutputPayloadSchema = z.object({
  engine: z.string().optional(),
  modelName: z.string().nullable().optional(),
  computeType: z.string().nullable().optional(),
  detectedLanguage: z.string().nullable().optional(),
  text: z.string().optional(),
  segments: z.array(
    z.object({
      text: z.string(),
      startSec: z.number().finite().nonnegative(),
      endSec: z.number().finite().positive(),
    })
  ),
  words: z.array(
    z.object({
      text: z.string(),
      startSec: z.number().finite().nonnegative(),
      endSec: z.number().finite().positive(),
      confidence: z.number().finite().min(0).max(1).nullable().optional(),
    })
  ),
});

export interface PythonWorkerRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
}

export type PythonWorkerExecutor = (
  pythonBin: string,
  args: string[],
  timeoutMs: number,
  abortSignal?: AbortSignal
) => Promise<PythonWorkerRunResult>;

export interface FasterWhisperProviderOptions {
  pythonBin?: string;
  workerScriptPath?: string;
  modelName?: string;
  computeType?: string;
  allowNetworkDownload?: boolean;
  defaultTimeoutMs?: number;
  workDir?: string;
  executor?: PythonWorkerExecutor;
}

export const defaultPythonWorkerExecutor: PythonWorkerExecutor = (
  pythonBin,
  args,
  timeoutMs,
  abortSignal
) =>
  new Promise((resolvePromise, rejectPromise) => {
    if (abortSignal?.aborted) {
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: "Aborted before worker spawn",
        aborted: true,
      });
      return;
    }

    const child = spawn(pythonBin, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HF_HUB_DISABLE_XET: "1" },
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

function resolveDefaultPythonBin(): string {
  const localVenvWin = resolve(process.cwd(), "spikes/speech/.venv/Scripts/python.exe");
  if (existsSync(localVenvWin)) return localVenvWin;
  const localVenvPosix = resolve(process.cwd(), "spikes/speech/.venv/bin/python");
  if (existsSync(localVenvPosix)) return localVenvPosix;
  return "python";
}

function resolveDefaultWorkerScript(): string {
  const adjacent = resolve(__dirname, "workers/run_faster_whisper.py");
  if (existsSync(adjacent)) return adjacent;
  return resolve(process.cwd(), "src/speech/workers/run_faster_whisper.py");
}

/**
 * Isolated CPU-capable Faster-Whisper recognition provider (Stage 2).
 *
 * Keeps Python runtime isolated behind subprocess JSON boundaries with explicit
 * timeout, offline-cache default (`allowNetworkDownload: false`), and configurable model/type.
 */
export class FasterWhisperSpeechProvider implements SpeechRecognitionProvider {
  readonly capabilities: SpeechProviderCapabilities;
  private readonly modelName: string;
  private readonly computeType: string;

  constructor(private readonly options: FasterWhisperProviderOptions = {}) {
    this.modelName = options.modelName ?? "small";
    this.computeType = options.computeType ?? "int8";
    this.capabilities = {
      providerId: `faster-whisper:${this.modelName}:${this.computeType}`,
      providerKind: "faster_whisper_worker",
      wordTimestamps: true,
      segmentTimestamps: true,
      confidenceScores: true,
      languageDetection: true,
      supportedLanguages: ["en", "hi", "hinglish"],
    };
  }

  getCacheIdentity(): Record<string, unknown> {
    return {
      providerId: this.capabilities.providerId,
      modelName: this.modelName,
      computeType: this.computeType,
    };
  }

  async recognize(input: SpeechRecognitionInput): Promise<SpeechRecognitionOutput> {
    if (input.abortSignal?.aborted) {
      throw new EngineError({
        code: "ERR_PROCESS_INTERRUPTED",
        category: "speech",
        stage: "speech_alignment",
        retryable: true,
        message: "Faster-Whisper speech recognition aborted before execution.",
      });
    }

    const pythonBin = this.options.pythonBin ?? resolveDefaultPythonBin();
    const workerScript = this.options.workerScriptPath ?? resolveDefaultWorkerScript();
    const timeoutMs = input.timeoutMs ?? this.options.defaultTimeoutMs ?? 120_000;
    const executor = this.options.executor ?? defaultPythonWorkerExecutor;

    const runDir = this.options.workDir ?? join(tmpdir(), `reel-whisper-${randomUUID()}`);
    mkdirSync(runDir, { recursive: true });
    const outJsonPath = join(runDir, "whisper-output.json");

    // Note: Whisper 'hinglish' passes language unset or 'hi'/'en' hints carefully; omit 'hinglish'
    // flag when invoking whisper directly so Whisper performs code-switched detection cleanly.
    const whisperLang = input.language === "hinglish" ? null : input.language;

    const args = [
      workerScript,
      "--audio",
      input.audioPath,
      "--model",
      this.modelName,
      "--compute-type",
      this.computeType,
      "--out",
      outJsonPath,
      ...(whisperLang ? ["--language", whisperLang] : []),
      ...(this.options.allowNetworkDownload ? ["--allow-network-download"] : []),
    ];

    try {
      let runRes: PythonWorkerRunResult;
      try {
        runRes = await executor(pythonBin, args, timeoutMs, input.abortSignal);
      } catch (err) {
        throw new EngineError(
          {
            code: "ERR_SPEECH_WORKER_FAILED",
            category: "speech",
            stage: "speech_alignment",
            retryable: false,
            message: `Failed starting Python speech worker '${pythonBin}': ${
              err instanceof Error ? err.message : String(err)
            }`,
            remediation: "Verify isolated Python .venv and faster-whisper dependencies are installed.",
          },
          { cause: err }
        );
      }

      if (runRes.aborted || input.abortSignal?.aborted) {
        throw new EngineError({
          code: "ERR_PROCESS_INTERRUPTED",
          category: "speech",
          stage: "speech_alignment",
          retryable: true,
          message: "Speech worker execution cancelled by AbortSignal.",
        });
      }

      if (runRes.timedOut) {
        throw new EngineError({
          code: "ERR_SPEECH_TIMEOUT",
          category: "speech",
          stage: "speech_alignment",
          retryable: true,
          message: `Speech worker timed out after ${timeoutMs} ms.`,
          details: { timeoutMs, modelName: this.modelName },
        });
      }

      if (runRes.exitCode !== 0) {
        throw new EngineError({
          code: "ERR_SPEECH_WORKER_FAILED",
          category: "speech",
          stage: "speech_alignment",
          retryable: false,
          message: `Speech worker exited with code ${runRes.exitCode}: ${
            runRes.stderr.trim() || "unknown worker failure"
          }`,
          details: { exitCode: runRes.exitCode, stderr: runRes.stderr },
        });
      }

      if (!existsSync(outJsonPath)) {
        throw new EngineError({
          code: "ERR_SPEECH_WORKER_FAILED",
          category: "speech",
          stage: "speech_alignment",
          retryable: false,
          message: `Speech worker exited 0 but did not write expected output file '${outJsonPath}'.`,
        });
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(readFileSync(outJsonPath, "utf8"));
      } catch (err) {
        throw new EngineError(
          {
            code: "ERR_SPEECH_WORKER_FAILED",
            category: "speech",
            stage: "speech_alignment",
            retryable: false,
            message: "Speech worker produced malformed JSON output.",
          },
          { cause: err }
        );
      }

      const payloadRes = WorkerOutputPayloadSchema.safeParse(rawJson);
      if (!payloadRes.success) {
        throw new EngineError({
          code: "ERR_SPEECH_WORKER_FAILED",
          category: "speech",
          stage: "speech_alignment",
          retryable: false,
          message: `Speech worker output failed schema validation: ${payloadRes.error.message}`,
        });
      }

      const raw = payloadRes.data;
      const maxAllowedSec = input.audioDurationMs > 0 ? input.audioDurationMs / 1000 + 0.05 : Infinity;

      const validateBounds = (
        items: ReadonlyArray<{ text: string; startSec: number; endSec: number }>,
        kind: "word" | "segment"
      ) => {
        let prevStart = -1;
        let prevEnd = -1;
        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx]!;
          if (item.endSec <= item.startSec) {
            throw new EngineError({
              code: "ERR_SPEECH_WORKER_FAILED",
              category: "speech",
              stage: "speech_alignment",
              retryable: false,
              message: `Worker ${kind}[${idx}] ("${item.text}") has endSec (${item.endSec}) <= startSec (${item.startSec}).`,
            });
          }
          if (item.endSec > maxAllowedSec) {
            throw new EngineError({
              code: "ERR_SPEECH_WORKER_FAILED",
              category: "speech",
              stage: "speech_alignment",
              retryable: false,
              message: `Worker ${kind}[${idx}] endSec (${item.endSec}s) exceeds audio duration (${(input.audioDurationMs / 1000).toFixed(3)}s).`,
            });
          }
          if (idx > 0 && (item.startSec < prevStart || item.startSec + 0.001 < prevEnd)) {
            throw new EngineError({
              code: "ERR_SPEECH_WORKER_FAILED",
              category: "speech",
              stage: "speech_alignment",
              retryable: false,
              message: `Worker ${kind}[${idx}] startSec (${item.startSec}s) regresses/overlaps previous ${kind} endSec (${prevEnd}s).`,
            });
          }
          prevStart = item.startSec;
          prevEnd = item.endSec;
        }
      };

      const filteredWords = raw.words
        .filter((w) => w.text.trim().length > 0)
        .map((w) => ({
          text: w.text.trim(),
          startSec: w.startSec,
          endSec: w.endSec,
          confidence: w.confidence ?? null,
        }));

      const filteredSegments = raw.segments
        .filter((s) => s.text.trim().length > 0)
        .map((s) => ({
          text: s.text.trim(),
          startSec: s.startSec,
          endSec: s.endSec,
        }));

      validateBounds(filteredSegments, "segment");
      validateBounds(filteredWords, "word");

      const words: RecognizedSpeechWord[] = filteredWords.map((w, idx) => {
        const res = RecognizedSpeechWordSchema.safeParse(w);
        if (!res.success) {
          throw new EngineError({
            code: "ERR_SPEECH_WORKER_FAILED",
            category: "speech",
            stage: "speech_alignment",
            retryable: false,
            message: `Worker word[${idx}] failed validation: ${res.error.message}`,
          });
        }
        return res.data;
      });

      const segments: RecognizedSpeechSegment[] = filteredSegments.map((s, idx) => {
        const res = RecognizedSpeechSegmentSchema.safeParse(s);
        if (!res.success) {
          throw new EngineError({
            code: "ERR_SPEECH_WORKER_FAILED",
            category: "speech",
            stage: "speech_alignment",
            retryable: false,
            message: `Worker segment[${idx}] failed validation: ${res.error.message}`,
          });
        }
        return res.data;
      });

      return {
        providerId: this.capabilities.providerId,
        providerKind: this.capabilities.providerKind,
        modelId: typeof raw.modelName === "string" ? raw.modelName : this.modelName,
        computeType: typeof raw.computeType === "string" ? raw.computeType : this.computeType,
        capabilities: this.capabilities,
        detectedLanguage:
          typeof raw.detectedLanguage === "string" ? raw.detectedLanguage : null,
        text: typeof raw.text === "string" ? raw.text : segments.map((s) => s.text).join(" "),
        segments,
        words,
      };
    } finally {
      if (!this.options.workDir) {
        try {
          rmSync(runDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    }
  }
}
