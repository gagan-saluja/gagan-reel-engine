export type ExternalTimingFormat = "srt" | "vtt" | "json";

export interface NormalizedTimingEntry {
  index: number;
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

export interface ExternalTimingResult {
  sourceFormat: ExternalTimingFormat;
  sourceLabel: string;
  language: string | null;
  audioDurationSec: number | null;
  bypassedAsr: true;
  entries: NormalizedTimingEntry[];
  errors: TimingValidationIssue[];
  warnings: TimingValidationIssue[];
  valid: boolean;
}

function parseTimestampToSec(raw: string): number | null {
  const trimmed = raw.trim();
  // Accepts HH:MM:SS,mmm | HH:MM:SS.mmm | MM:SS.mmm
  const fullMatch = trimmed.match(/^(-?\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (fullMatch) {
    const isNeg = fullMatch[1]!.startsWith("-");
    const h = Math.abs(Number(fullMatch[1]));
    const m = Number(fullMatch[2]);
    const s = Number(fullMatch[3]);
    const ms = Number(fullMatch[4]!.padEnd(3, "0"));
    if (m >= 60 || s >= 60) return null;
    const total = Number((h * 3600 + m * 60 + s + ms / 1000).toFixed(3));
    return isNeg ? -total : total;
  }

  const shortMatch = trimmed.match(/^(-?\d{1,3}):(\d{2})[,.](\d{1,3})$/);
  if (shortMatch) {
    const isNeg = shortMatch[1]!.startsWith("-");
    const m = Math.abs(Number(shortMatch[1]));
    const s = Number(shortMatch[2]);
    const ms = Number(shortMatch[3]!.padEnd(3, "0"));
    if (s >= 60) return null;
    const total = Number((m * 60 + s + ms / 1000).toFixed(3));
    return isNeg ? -total : total;
  }

  return null;
}

function stripBomAndNormalize(raw: string): string {
  return raw.replace(/^\uFEFF/, "").normalize("NFC").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function validateEntries(
  rawEntries: Array<{
    startSec: number | null;
    endSec: number | null;
    text: string;
    confidence?: number;
  }>,
  options: {
    sourceFormat: ExternalTimingFormat;
    sourceLabel: string;
    language: string | null;
    audioDurationSec: number | null;
  }
): ExternalTimingResult {
  const entries: NormalizedTimingEntry[] = [];
  const errors: TimingValidationIssue[] = [];
  const warnings: TimingValidationIssue[] = [];

  for (let idx = 0; idx < rawEntries.length; idx++) {
    const item = rawEntries[idx]!;
    const text = item.text.normalize("NFC").trim();

    if (
      item.startSec === null ||
      item.endSec === null ||
      !Number.isFinite(item.startSec) ||
      !Number.isFinite(item.endSec)
    ) {
      errors.push({
        code: "INVALID_TIMESTAMP",
        entryIndex: idx,
        message: `Entry #${idx + 1} has an invalid or unparseable timestamp.`,
      });
      continue;
    }

    if (item.startSec < 0 || item.endSec < 0) {
      errors.push({
        code: "NEGATIVE_TIMESTAMP",
        entryIndex: idx,
        message: `Entry #${idx + 1} has negative timestamp (${item.startSec} -> ${item.endSec}).`,
      });
    }

    if (item.endSec <= item.startSec) {
      errors.push({
        code: "END_BEFORE_START",
        entryIndex: idx,
        message: `Entry #${idx + 1} end (${item.endSec}s) must be greater than start (${item.startSec}s).`,
      });
    }

    if (!text) {
      errors.push({
        code: "EMPTY_CAPTION",
        entryIndex: idx,
        message: `Entry #${idx + 1} has empty caption text.`,
      });
    }

    if (options.audioDurationSec !== null && item.endSec > options.audioDurationSec) {
      errors.push({
        code: "EXCEEDS_AUDIO_DURATION",
        entryIndex: idx,
        message: `Entry #${idx + 1} ends at ${item.endSec}s, exceeding audio duration ${options.audioDurationSec}s.`,
      });
    }

    const prev = entries[entries.length - 1];
    if (prev && item.startSec < prev.endSec) {
      errors.push({
        code: "OVERLAPPING_ENTRY",
        entryIndex: idx,
        message: `Entry #${idx + 1} (${item.startSec}s) overlaps previous entry ending at ${prev.endSec}s.`,
      });
    }

    entries.push({
      index: idx,
      startSec: Number(item.startSec.toFixed(3)),
      endSec: Number(item.endSec.toFixed(3)),
      text,
      ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
      source: options.sourceLabel,
      language: options.language,
    });
  }

  return {
    sourceFormat: options.sourceFormat,
    sourceLabel: options.sourceLabel,
    language: options.language,
    audioDurationSec: options.audioDurationSec,
    bypassedAsr: true,
    entries,
    errors,
    warnings,
    valid: errors.length === 0 && entries.length > 0,
  };
}

export function ingestExternalSrt(
  content: string,
  options: { sourceLabel?: string; language?: string | null; audioDurationSec?: number | null } = {}
): ExternalTimingResult {
  const normalized = stripBomAndNormalize(content).trim();
  const blocks = normalized ? normalized.split(/\n{2,}/) : [];
  const rawEntries: Array<{ startSec: number | null; endSec: number | null; text: string }> = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    const arrowIdx = lines.findIndex((l) => l.includes("-->"));
    if (arrowIdx < 0) {
      rawEntries.push({ startSec: null, endSec: null, text: lines.join(" ") });
      continue;
    }
    const timingLine = lines[arrowIdx]!;
    const [rawStart, rawEndRest] = timingLine.split("-->");
    const rawEnd = rawEndRest?.trim().split(/\s+/)[0] ?? "";
    const text = lines.slice(arrowIdx + 1).join(" ");
    rawEntries.push({
      startSec: rawStart ? parseTimestampToSec(rawStart) : null,
      endSec: rawEnd ? parseTimestampToSec(rawEnd) : null,
      text,
    });
  }

  return validateEntries(rawEntries, {
    sourceFormat: "srt",
    sourceLabel: options.sourceLabel ?? "external-srt",
    language: options.language ?? null,
    audioDurationSec: options.audioDurationSec ?? null,
  });
}

export function ingestExternalVtt(
  content: string,
  options: { sourceLabel?: string; language?: string | null; audioDurationSec?: number | null } = {}
): ExternalTimingResult {
  const normalized = stripBomAndNormalize(content).trim();
  if (!/^WEBVTT(?:\s|$)/i.test(normalized)) {
    return {
      sourceFormat: "vtt",
      sourceLabel: options.sourceLabel ?? "external-vtt",
      language: options.language ?? null,
      audioDurationSec: options.audioDurationSec ?? null,
      bypassedAsr: true,
      entries: [],
      errors: [{ code: "INVALID_FORMAT", message: "Missing required WEBVTT header." }],
      warnings: [],
      valid: false,
    };
  }

  const blocks = normalized.split(/\n{2,}/).slice(1);
  const rawEntries: Array<{ startSec: number | null; endSec: number | null; text: string }> = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    if (/^NOTE(?:\s|$)/i.test(lines[0] ?? "") || /^STYLE(?:\s|$)/i.test(lines[0] ?? "")) {
      continue;
    }
    const arrowIdx = lines.findIndex((l) => l.includes("-->"));
    if (arrowIdx < 0) {
      rawEntries.push({ startSec: null, endSec: null, text: lines.join(" ") });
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
      startSec: rawStart ? parseTimestampToSec(rawStart) : null,
      endSec: rawEnd ? parseTimestampToSec(rawEnd) : null,
      text,
    });
  }

  return validateEntries(rawEntries, {
    sourceFormat: "vtt",
    sourceLabel: options.sourceLabel ?? "external-vtt",
    language: options.language ?? null,
    audioDurationSec: options.audioDurationSec ?? null,
  });
}

export function ingestExternalJson(
  content: string,
  options: { sourceLabel?: string; language?: string | null; audioDurationSec?: number | null } = {}
): ExternalTimingResult {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stripBomAndNormalize(content)) as Record<string, unknown>;
  } catch {
    return {
      sourceFormat: "json",
      sourceLabel: options.sourceLabel ?? "external-json",
      language: options.language ?? null,
      audioDurationSec: options.audioDurationSec ?? null,
      bypassedAsr: true,
      entries: [],
      errors: [{ code: "INVALID_FORMAT", message: "Malformed JSON timing payload." }],
      warnings: [],
      valid: false,
    };
  }

  const listRaw = Array.isArray(parsed.entries)
    ? parsed.entries
    : Array.isArray(parsed.words)
      ? parsed.words
      : Array.isArray(parsed.cues)
        ? parsed.cues
        : null;

  if (!listRaw) {
    return {
      sourceFormat: "json",
      sourceLabel: options.sourceLabel ?? "external-json",
      language: options.language ?? null,
      audioDurationSec: options.audioDurationSec ?? null,
      bypassedAsr: true,
      entries: [],
      errors: [{ code: "INVALID_FORMAT", message: "JSON must include an entries, words, or cues array." }],
      warnings: [],
      valid: false,
    };
  }

  const language =
    options.language ?? (typeof parsed.language === "string" ? parsed.language : null);
  const sourceLabel =
    options.sourceLabel ?? (typeof parsed.source === "string" ? parsed.source : "external-json");

  const rawEntries = listRaw.map((item) => {
    const rec = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const startSec = typeof rec.startSec === "number" ? rec.startSec : typeof rec.start === "number" ? rec.start : null;
    const endSec = typeof rec.endSec === "number" ? rec.endSec : typeof rec.end === "number" ? rec.end : null;
    const text =
      typeof rec.text === "string" ? rec.text : typeof rec.word === "string" ? rec.word : "";
    const confidence = typeof rec.confidence === "number" ? rec.confidence : undefined;
    return { startSec, endSec, text, confidence };
  });

  return validateEntries(rawEntries, {
    sourceFormat: "json",
    sourceLabel,
    language,
    audioDurationSec: options.audioDurationSec ?? null,
  });
}
