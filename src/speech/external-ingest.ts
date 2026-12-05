import { readFileSync } from "node:fs";
import type {
  EngineLanguage,
  RecognizedSpeechSegment,
  RecognizedSpeechWord,
  SpeechProviderCapabilities,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import { sha256Hex } from "../core/hashing.js";
import { secondsToIntegerMs } from "../core/rational-clock.js";
import type { SpeechRecognitionInput, SpeechRecognitionOutput, SpeechRecognitionProvider } from "./provider.js";

export type ExternalTimingFormat = "srt" | "vtt" | "json";

export interface ExternalTimingEntry {
  index: number;
  startMs: number;
  endMs: number;
  startSec: number;
  endSec: number;
  text: string;
  confidence?: number;
  source: string;
  language: string | null;
}

export interface TimingValidationIssue {
  code:
    | "INVALID_FORMAT"
    | "INVALID_TIMESTAMP"
    | "NEGATIVE_TIMESTAMP"
    | "END_BEFORE_START"
    | "OVERLAPPING_ENTRY"
    | "EMPTY_CAPTION"
    | "EXCEEDS_AUDIO_DURATION";
  entryIndex?: number;
  message: string;
}

export interface ExternalTimingParseResult {
  sourceFormat: ExternalTimingFormat;
  sourceLabel: string;
  sourceSha256: string;
  language: string | null;
  audioDurationSec: number | null;
  hasWordTimestamps: boolean;
  entries: ExternalTimingEntry[];
  errors: TimingValidationIssue[];
  valid: boolean;
}

function parseTimestampToMs(raw: string): number | null {
  const trimmed = raw.trim();
  const fullMatch = trimmed.match(/^(-?\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (fullMatch) {
    const isNeg = fullMatch[1]!.startsWith("-");
    const h = Math.abs(Number(fullMatch[1]));
    const m = Number(fullMatch[2]);
    const s = Number(fullMatch[3]);
    const ms = Number(fullMatch[4]!.padEnd(3, "0"));
    if (m >= 60 || s >= 60) return null;
    const totalMs = (h * 3600 + m * 60 + s) * 1000 + ms;
    return isNeg ? -totalMs : totalMs;
  }

  const shortMatch = trimmed.match(/^(-?\d{1,3}):(\d{2})[,.](\d{1,3})$/);
  if (shortMatch) {
    const isNeg = shortMatch[1]!.startsWith("-");
    const m = Math.abs(Number(shortMatch[1]));
    const s = Number(shortMatch[2]);
    const ms = Number(shortMatch[3]!.padEnd(3, "0"));
    if (s >= 60) return null;
    const totalMs = (m * 60 + s) * 1000 + ms;
    return isNeg ? -totalMs : totalMs;
  }

  return null;
}

function stripBomAndNormalize(raw: string): string {
  return raw.replace(/^\uFEFF/, "").normalize("NFC").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function validateEntries(
  rawEntries: Array<{
    startMs: number | null;
    endMs: number | null;
    text: string;
    confidence?: number;
  }>,
  options: {
    sourceFormat: ExternalTimingFormat;
    sourceLabel: string;
    sourceSha256: string;
    language: string | null;
    audioDurationSec: number | null;
    hasWordTimestamps: boolean;
  }
): ExternalTimingParseResult {
  const entries: ExternalTimingEntry[] = [];
  const errors: TimingValidationIssue[] = [];
  const audioDurationMs =
    options.audioDurationSec !== null ? secondsToIntegerMs(options.audioDurationSec) : null;

  for (let idx = 0; idx < rawEntries.length; idx++) {
    const item = rawEntries[idx]!;
    const text = item.text.normalize("NFC").trim();

    if (
      item.startMs === null ||
      item.endMs === null ||
      !Number.isSafeInteger(item.startMs) ||
      !Number.isSafeInteger(item.endMs)
    ) {
      errors.push({
        code: "INVALID_TIMESTAMP",
        entryIndex: idx,
        message: `Entry #${idx + 1} has an invalid or unparseable timestamp.`,
      });
      continue;
    }

    if (item.startMs < 0 || item.endMs < 0) {
      errors.push({
        code: "NEGATIVE_TIMESTAMP",
        entryIndex: idx,
        message: `Entry #${idx + 1} has negative timestamp (${item.startMs}ms -> ${item.endMs}ms).`,
      });
    }

    if (item.endMs <= item.startMs) {
      errors.push({
        code: "END_BEFORE_START",
        entryIndex: idx,
        message: `Entry #${idx + 1} end (${item.endMs}ms) must exceed start (${item.startMs}ms).`,
      });
    }

    if (!text) {
      errors.push({
        code: "EMPTY_CAPTION",
        entryIndex: idx,
        message: `Entry #${idx + 1} has empty caption text.`,
      });
    }

    if (audioDurationMs !== null && item.endMs > audioDurationMs + 50) {
      errors.push({
        code: "EXCEEDS_AUDIO_DURATION",
        entryIndex: idx,
        message: `Entry #${idx + 1} ends at ${item.endMs}ms, exceeding audio duration ${audioDurationMs}ms.`,
      });
    }

    const prev = entries[entries.length - 1];
    if (prev && item.startMs < prev.endMs) {
      errors.push({
        code: "OVERLAPPING_ENTRY",
        entryIndex: idx,
        message: `Entry #${idx + 1} (${item.startMs}ms) overlaps previous entry ending at ${prev.endMs}ms.`,
      });
    }

    entries.push({
      index: idx,
      startMs: item.startMs,
      endMs: item.endMs,
      startSec: item.startMs / 1000,
      endSec: item.endMs / 1000,
      text,
      ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
      source: options.sourceLabel,
      language: options.language,
    });
  }

  return {
    sourceFormat: options.sourceFormat,
    sourceLabel: options.sourceLabel,
    sourceSha256: options.sourceSha256,
    language: options.language,
    audioDurationSec: options.audioDurationSec,
    hasWordTimestamps: options.hasWordTimestamps,
    entries,
    errors,
    valid: errors.length === 0 && entries.length > 0,
  };
}

export function parseExternalSrt(
  content: string,
  options: { sourceLabel?: string; language?: string | null; audioDurationSec?: number | null } = {}
): ExternalTimingParseResult {
  const normalized = stripBomAndNormalize(content).trim();
  const sourceSha256 = sha256Hex(`srt|${normalized}`);
  const blocks = normalized ? normalized.split(/\n{2,}/) : [];
  const rawEntries: Array<{ startMs: number | null; endMs: number | null; text: string }> = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    const arrowIdx = lines.findIndex((l) => l.includes("-->"));
    if (arrowIdx < 0) {
      rawEntries.push({ startMs: null, endMs: null, text: lines.join(" ") });
      continue;
    }
    const timingLine = lines[arrowIdx]!;
    const [rawStart, rawEndRest] = timingLine.split("-->");
    const rawEnd = rawEndRest?.trim().split(/\s+/)[0] ?? "";
    const text = lines.slice(arrowIdx + 1).join(" ");
    rawEntries.push({
      startMs: rawStart ? parseTimestampToMs(rawStart) : null,
      endMs: rawEnd ? parseTimestampToMs(rawEnd) : null,
      text,
    });
  }

  return validateEntries(rawEntries, {
    sourceFormat: "srt",
    sourceLabel: options.sourceLabel ?? "external-srt",
    sourceSha256,
    language: options.language ?? null,
    audioDurationSec: options.audioDurationSec ?? null,
    hasWordTimestamps: false,
  });
}

export function parseExternalVtt(
  content: string,
  options: { sourceLabel?: string; language?: string | null; audioDurationSec?: number | null } = {}
): ExternalTimingParseResult {
  const normalized = stripBomAndNormalize(content).trim();
  const sourceSha256 = sha256Hex(`vtt|${normalized}`);
  if (!/^WEBVTT(?:\s|$)/i.test(normalized)) {
    return {
      sourceFormat: "vtt",
      sourceLabel: options.sourceLabel ?? "external-vtt",
      sourceSha256,
      language: options.language ?? null,
      audioDurationSec: options.audioDurationSec ?? null,
      hasWordTimestamps: false,
      entries: [],
      errors: [{ code: "INVALID_FORMAT", message: "Missing required WEBVTT header." }],
      valid: false,
    };
  }

  const blocks = normalized.split(/\n{2,}/).slice(1);
  const rawEntries: Array<{ startMs: number | null; endMs: number | null; text: string }> = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    if (/^NOTE(?:\s|$)/i.test(lines[0] ?? "") || /^STYLE(?:\s|$)/i.test(lines[0] ?? "")) {
      continue;
    }
    const arrowIdx = lines.findIndex((l) => l.includes("-->"));
    if (arrowIdx < 0) {
      rawEntries.push({ startMs: null, endMs: null, text: lines.join(" ") });
      continue;
    }
    const timingLine = lines[arrowIdx]!;
    const [rawStart, rawEndRest] = timingLine.split("-->");
    const rawEnd = rawEndRest?.trim().split(/\s+/)[0] ?? "";
    const text = lines
      .slice(arrowIdx + 1)
      .join(" ")
      .replace(/<\/?[^>]+>/g, "");
    rawEntries.push({
      startMs: rawStart ? parseTimestampToMs(rawStart) : null,
      endMs: rawEnd ? parseTimestampToMs(rawEnd) : null,
      text,
    });
  }

  return validateEntries(rawEntries, {
    sourceFormat: "vtt",
    sourceLabel: options.sourceLabel ?? "external-vtt",
    sourceSha256,
    language: options.language ?? null,
    audioDurationSec: options.audioDurationSec ?? null,
    hasWordTimestamps: false,
  });
}

function coerceJsonTimestampToMs(msRaw: unknown, secRaw: unknown): number | null {
  if (typeof msRaw === "number" && Number.isFinite(msRaw)) {
    return Math.round(msRaw);
  }
  if (typeof secRaw === "number" && Number.isFinite(secRaw)) {
    return secRaw < 0 ? -Math.round(Math.abs(secRaw) * 1000) : secondsToIntegerMs(secRaw);
  }
  return null;
}

export function parseExternalTimingJson(
  content: string,
  options: { sourceLabel?: string; language?: string | null; audioDurationSec?: number | null } = {}
): ExternalTimingParseResult {
  const normalized = stripBomAndNormalize(content);
  const sourceSha256 = sha256Hex(`json|${normalized.trim()}`);

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(normalized) as Record<string, unknown>;
  } catch {
    return {
      sourceFormat: "json",
      sourceLabel: options.sourceLabel ?? "external-json",
      sourceSha256,
      language: options.language ?? null,
      audioDurationSec: options.audioDurationSec ?? null,
      hasWordTimestamps: false,
      entries: [],
      errors: [{ code: "INVALID_FORMAT", message: "Malformed JSON timing payload." }],
      valid: false,
    };
  }

  const isWordArray = Array.isArray(parsed.words);
  const listRaw = Array.isArray(parsed.words)
    ? parsed.words
    : Array.isArray(parsed.entries)
      ? parsed.entries
      : Array.isArray(parsed.cues)
        ? parsed.cues
        : null;

  if (!listRaw) {
    return {
      sourceFormat: "json",
      sourceLabel: options.sourceLabel ?? "external-json",
      sourceSha256,
      language: options.language ?? null,
      audioDurationSec: options.audioDurationSec ?? null,
      hasWordTimestamps: false,
      entries: [],
      errors: [
        { code: "INVALID_FORMAT", message: "JSON must include a words, entries, or cues array." },
      ],
      valid: false,
    };
  }

  const language =
    options.language ?? (typeof parsed.language === "string" ? parsed.language : null);
  const sourceLabel =
    options.sourceLabel ?? (typeof parsed.source === "string" ? parsed.source : "external-json");

  const rawEntries = listRaw.map((item) => {
    const rec = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const startMs = coerceJsonTimestampToMs(rec.startMs, rec.startSec ?? rec.start);
    const endMs = coerceJsonTimestampToMs(rec.endMs, rec.endSec ?? rec.end);
    const text =
      typeof rec.text === "string" ? rec.text : typeof rec.word === "string" ? rec.word : "";
    const confidence = typeof rec.confidence === "number" ? rec.confidence : undefined;
    return { startMs, endMs, text, confidence };
  });

  // JSON carries word timestamps when using `words` array (or single-token entries)
  const hasWordTimestamps =
    isWordArray ||
    (rawEntries.length > 0 && rawEntries.every((e) => e.text.trim().split(/\s+/).length === 1));

  return validateEntries(rawEntries, {
    sourceFormat: "json",
    sourceLabel,
    sourceSha256,
    language,
    audioDurationSec: options.audioDurationSec ?? null,
    hasWordTimestamps,
  });
}

/**
 * SpeechRecognitionProvider adapter backed by an external SRT, VTT, or timing JSON file.
 * Sets `capabilities.wordTimestamps` truthfully (false for cue-only SRT/VTT).
 */
export class ExternalTimingSpeechProvider implements SpeechRecognitionProvider {
  readonly capabilities: SpeechProviderCapabilities;

  constructor(
    private readonly options: {
      timingFilePath?: string;
      rawContent?: string;
      format: ExternalTimingFormat;
      sourceLabel?: string;
      supportedLanguages?: EngineLanguage[];
      hasWordTimestampsOverride?: boolean;
    }
  ) {
    const providerKind =
      options.format === "srt"
        ? "external_srt"
        : options.format === "vtt"
          ? "external_vtt"
          : "external_json";

    const supportsWords =
      options.hasWordTimestampsOverride ?? options.format === "json";

    this.capabilities = {
      providerId: options.sourceLabel ?? `external-${options.format}`,
      providerKind,
      wordTimestamps: supportsWords,
      segmentTimestamps: true,
      confidenceScores: options.format === "json",
      languageDetection: false,
      supportedLanguages: options.supportedLanguages ?? ["en", "hi", "hinglish"],
    };
  }

  private loadRawContent(): string {
    return (
      this.options.rawContent ??
      (this.options.timingFilePath ? readFileSync(this.options.timingFilePath, "utf8") : "")
    );
  }

  getCacheIdentity(): Record<string, unknown> {
    const raw = this.loadRawContent();
    const normalized = stripBomAndNormalize(raw).trim();
    return {
      format: this.options.format,
      providerId: this.capabilities.providerId,
      hasWordTimestampsOverride: this.options.hasWordTimestampsOverride ?? null,
      timingSourceHash: sha256Hex(`${this.options.format}|${normalized}`),
    };
  }

  async recognize(input: SpeechRecognitionInput): Promise<SpeechRecognitionOutput> {
    const raw = this.loadRawContent();

    if (!raw.trim()) {
      throw new EngineError({
        code: "ERR_EXTERNAL_TIMING_PARSE_FAILED",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: "External timing input is empty.",
      });
    }

    const audioDurationSec = input.audioDurationMs / 1000;
    const parseOpts = {
      sourceLabel: this.options.sourceLabel,
      language: input.language,
      audioDurationSec,
    };

    const parsed =
      this.options.format === "srt"
        ? parseExternalSrt(raw, parseOpts)
        : this.options.format === "vtt"
          ? parseExternalVtt(raw, parseOpts)
          : parseExternalTimingJson(raw, parseOpts);

    if (!parsed.valid) {
      throw new EngineError({
        code: "ERR_EXTERNAL_TIMING_PARSE_FAILED",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `External ${this.options.format.toUpperCase()} validation failed: ${
          parsed.errors.map((e) => e.message).join("; ") || "empty timing entries"
        }`,
        details: { format: this.options.format, errors: parsed.errors },
      });
    }

    const segments: RecognizedSpeechSegment[] = parsed.entries.map((e) => ({
      text: e.text,
      startSec: e.startSec,
      endSec: e.endSec,
      startMs: e.startMs,
      endMs: e.endMs,
      ...(e.confidence !== undefined ? { confidence: e.confidence } : {}),
    }));

    const words: RecognizedSpeechWord[] = parsed.hasWordTimestamps
      ? parsed.entries.map((e) => ({
          text: e.text,
          startSec: e.startSec,
          endSec: e.endSec,
          startMs: e.startMs,
          endMs: e.endMs,
          confidence: e.confidence ?? null,
        }))
      : [];

    const actualCaps: SpeechProviderCapabilities = {
      ...this.capabilities,
      wordTimestamps: parsed.hasWordTimestamps,
    };

    return {
      providerId: actualCaps.providerId,
      providerKind: actualCaps.providerKind,
      modelId: null,
      computeType: null,
      capabilities: actualCaps,
      detectedLanguage: parsed.language,
      text: parsed.entries.map((e) => e.text).join(" "),
      segments,
      words,
      timingSourceHash: parsed.sourceSha256,
    };
  }
}
