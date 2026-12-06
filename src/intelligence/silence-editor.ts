import {
  SpeechAlignmentV1Schema,
  SpeechTrimPlanV1Schema,
  type IntervalMs,
  type SpeechAlignmentV1,
  type SpeechTrimPlanV1,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import { sha256Canonical } from "../core/hashing.js";

/**
 * Policy controlling silence intervals strictly inside an aligned phrase:
 * - `"cap_intra_phrase"` (default): preserves intra-phrase pauses up to `maxIntraPhrasePauseMs`
 *   (default 1500ms) so rhetorical pauses inside a phrase are not compressed merely because words
 *   are padded, while still tightening longer dead-air (>1500ms) inside multi-clause phrases.
 * - `"preserve_intra_phrase"`: keeps all phrases unbroken.
 * - `"allow_all"`: tightens any silence >= `minRemovableSilenceMs` between protected words.
 */
export type PhrasePausePolicy =
  | "cap_intra_phrase"
  | "preserve_intra_phrase"
  | "allow_all";

export interface BuildSilenceTrimPlanInput {
  durationMs: number;
  silenceIntervalsMs: readonly IntervalMs[];
  speechAlignment?: SpeechAlignmentV1 | null;
  /** Minimum contiguous silence length eligible for tightening (default 650ms). */
  minRemovableSilenceMs?: number;
  /** Natural cadence pause left inside compressed gaps (default 240ms). */
  targetCompressedGapMs?: number;
  /** Safety padding preserved around every spoken word edge (default 60ms). */
  wordEdgePaddingMs?: number;
  /** Policy for silences contained strictly inside valid phrase intervals (default 'cap_intra_phrase'). */
  phrasePausePolicy?: PhrasePausePolicy;
  /** Max intra-phrase pause kept intact under 'cap_intra_phrase' (default 1500ms). */
  maxIntraPhrasePauseMs?: number;
  /** Explicit time ranges (e.g., dramatic beats / pause-beat scenes) that must NOT be cut. */
  protectedIntervalsMs?: readonly IntervalMs[];
}

export function normalizeAndMergeIntervals(
  intervals: ReadonlyArray<{ startMs: number; endMs: number }>,
  durationMs: number
): IntervalMs[] {
  const valid: IntervalMs[] = [];
  for (const raw of intervals) {
    if (!Number.isFinite(raw.startMs) || !Number.isFinite(raw.endMs)) continue;
    const startMs = Math.max(0, Math.min(durationMs, Math.round(raw.startMs)));
    const endMs = Math.max(0, Math.min(durationMs, Math.round(raw.endMs)));
    if (endMs > startMs) {
      valid.push({ startMs, endMs });
    }
  }
  valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const merged: IntervalMs[] = [];
  for (const iv of valid) {
    const prev = merged[merged.length - 1];
    if (prev && iv.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, iv.endMs);
    } else {
      merged.push({ ...iv });
    }
  }
  return merged;
}

function subtractMergedProtectedFromInterval(
  target: IntervalMs,
  protectedMerged: readonly IntervalMs[]
): IntervalMs[] {
  let cursor = target.startMs;
  const out: IntervalMs[] = [];
  for (const pr of protectedMerged) {
    if (pr.endMs <= cursor) continue;
    if (pr.startMs >= target.endMs) break;
    if (pr.startMs > cursor) {
      out.push({ startMs: cursor, endMs: Math.min(target.endMs, pr.startMs) });
    }
    cursor = Math.max(cursor, pr.endMs);
    if (cursor >= target.endMs) break;
  }
  if (cursor < target.endMs) {
    out.push({ startMs: cursor, endMs: target.endMs });
  }
  return out.filter((iv) => iv.endMs > iv.startMs);
}

/**
 * Computes a non-destructive speech-aware silence compression plan using
 * half-open `[startMs, endMs)` intervals without ever slicing inside spoken
 * word bounds, caller-protected dramatic pauses, or policy-protected intra-phrase pauses.
 */
export function buildSilenceCompressionPlan(
  input: BuildSilenceTrimPlanInput
): SpeechTrimPlanV1 {
  const durationMs = Math.max(0, Math.round(input.durationMs));
  const minRemovable = Math.max(100, input.minRemovableSilenceMs ?? 650);
  const targetGap = Math.max(0, input.targetCompressedGapMs ?? 240);
  const wordPad = Math.max(0, input.wordEdgePaddingMs ?? 60);
  const phrasePolicy: PhrasePausePolicy = input.phrasePausePolicy ?? "cap_intra_phrase";
  const maxIntraPhrasePauseMs = Math.max(minRemovable, input.maxIntraPhrasePauseMs ?? 1500);

  if (durationMs === 0) {
    return SpeechTrimPlanV1Schema.parse({
      schemaVersion: "speech-trim-plan.v1",
      originalDurationMs: 0,
      trimmedDurationMs: 0,
      removedSilenceMs: 0,
      keepRegions: [],
      removedIntervals: [],
      preservedPauseCount: 0,
    });
  }

  // 1. Normalize and merge input silences first so overlapping/adjacent spans cannot duplicate cuts
  const normalizedSilences = normalizeAndMergeIntervals(input.silenceIntervalsMs, durationMs);

  // 2. Collect valid words, valid phrases (tolerating missing/malformed bounds), and explicit beats
  const protectedRaw: Array<{ startMs: number; endMs: number }> = [];
  const validPhrases: IntervalMs[] = [];
  const hasAlignedWords = Boolean(
    input.speechAlignment?.words.some(
      (w) =>
        w.startMs !== null &&
        w.endMs !== null &&
        Number.isFinite(w.startMs) &&
        Number.isFinite(w.endMs) &&
        w.endMs > w.startMs
    )
  );

  if (input.speechAlignment) {
    for (const w of input.speechAlignment.words) {
      if (
        w.startMs !== null &&
        w.endMs !== null &&
        Number.isFinite(w.startMs) &&
        Number.isFinite(w.endMs) &&
        w.endMs > w.startMs
      ) {
        protectedRaw.push({
          startMs: w.startMs - wordPad,
          endMs: w.endMs + wordPad,
        });
      }
    }

    for (const p of input.speechAlignment.phrases) {
      if (
        p.startMs !== null &&
        p.endMs !== null &&
        Number.isFinite(p.startMs) &&
        Number.isFinite(p.endMs) &&
        p.endMs > p.startMs &&
        p.startMs >= 0
      ) {
        const clampedStart = Math.max(0, Math.min(durationMs, Math.round(p.startMs)));
        const clampedEnd = Math.max(0, Math.min(durationMs, Math.round(p.endMs)));
        if (clampedEnd > clampedStart) {
          validPhrases.push({ startMs: clampedStart, endMs: clampedEnd });
          // Cue-only alignment (no word timestamps) or explicit preserve_intra_phrase keeps whole phrase unbroken
          if (!hasAlignedWords || phrasePolicy === "preserve_intra_phrase") {
            protectedRaw.push({
              startMs: clampedStart - wordPad,
              endMs: clampedEnd + wordPad,
            });
          } else {
            // Protect outer edges of phrases so silences touching a phrase boundary retain edge padding
            protectedRaw.push({
              startMs: clampedStart - wordPad,
              endMs: Math.min(clampedEnd, clampedStart + wordPad),
            });
            protectedRaw.push({
              startMs: Math.max(clampedStart, clampedEnd - wordPad),
              endMs: clampedEnd + wordPad,
            });
          }
        }
      }
    }
  }

  for (const p of input.protectedIntervalsMs ?? []) {
    protectedRaw.push({ startMs: p.startMs, endMs: p.endMs });
  }

  const protectedMerged = normalizeAndMergeIntervals(protectedRaw, durationMs);

  // 3. Subtract protected windows cleanly and evaluate intra-phrase pause protection
  const cutIntervals: Array<{
    cutStartMs: number;
    cutEndMs: number;
    gapLeftMs: number;
  }> = [];
  let preservedPauseCount = 0;

  for (const sil of normalizedSilences) {
    const rawLen = sil.endMs - sil.startMs;
    if (rawLen < minRemovable) {
      preservedPauseCount += 1;
      continue;
    }

    const unprotectedSubs = subtractMergedProtectedFromInterval(sil, protectedMerged);
    let cutsFromThisSilence = 0;

    for (const sub of unprotectedSubs) {
      const subLen = sub.endMs - sub.startMs;
      if (subLen < minRemovable) {
        continue;
      }

      // If strict sub-silence sits completely inside a single phrase, apply phrasePausePolicy
      const strictlyInsidePhrase = validPhrases.some(
        (ph) => sub.startMs >= ph.startMs && sub.endMs <= ph.endMs
      );
      if (
        strictlyInsidePhrase &&
        phrasePolicy === "cap_intra_phrase" &&
        subLen <= maxIntraPhrasePauseMs
      ) {
        continue;
      }

      const halfGapStart = Math.floor(targetGap / 2);
      const halfGapEnd = targetGap - halfGapStart;
      const cutStart = sub.startMs + halfGapStart;
      const cutEnd = sub.endMs - halfGapEnd;

      if (cutEnd > cutStart + 50) {
        cutIntervals.push({
          cutStartMs: cutStart,
          cutEndMs: cutEnd,
          gapLeftMs: targetGap,
        });
        cutsFromThisSilence += 1;
      }
    }

    if (cutsFromThisSilence === 0) {
      preservedPauseCount += 1;
    }
  }

  // Merge any cut intervals if needed (guaranteed sorted/disjoint, extra defense)
  cutIntervals.sort((a, b) => a.cutStartMs - b.cutStartMs || a.cutEndMs - b.cutEndMs);

  // 4. Convert disjoint cuts into strictly contiguous keepRegions & removedIntervals partitioning [0, durationMs)
  const keepRegions: SpeechTrimPlanV1["keepRegions"] = [];
  const removedIntervals: SpeechTrimPlanV1["removedIntervals"] = [];
  let srcCursor = 0;
  let outCursor = 0;

  for (const cut of cutIntervals) {
    if (cut.cutStartMs < srcCursor) {
      // Defensive guard against unexpected overlap
      continue;
    }
    if (cut.cutStartMs > srcCursor) {
      const segLen = cut.cutStartMs - srcCursor;
      keepRegions.push({
        sourceStartMs: srcCursor,
        sourceEndMs: cut.cutStartMs,
        outputStartMs: outCursor,
        outputEndMs: outCursor + segLen,
        preservedReason: "speech",
      });
      outCursor += segLen;
    }
    removedIntervals.push({
      sourceStartMs: cut.cutStartMs,
      sourceEndMs: cut.cutEndMs,
      compressedToGapMs: cut.gapLeftMs,
    });
    srcCursor = cut.cutEndMs;
  }

  if (durationMs > srcCursor) {
    const tailLen = durationMs - srcCursor;
    keepRegions.push({
      sourceStartMs: srcCursor,
      sourceEndMs: durationMs,
      outputStartMs: outCursor,
      outputEndMs: outCursor + tailLen,
      preservedReason: "speech",
    });
    outCursor += tailLen;
  }

  const keptSumMs = keepRegions.reduce((acc, r) => acc + (r.sourceEndMs - r.sourceStartMs), 0);
  const removedSumMs = removedIntervals.reduce((acc, r) => acc + (r.sourceEndMs - r.sourceStartMs), 0);
  if (keptSumMs !== outCursor || keptSumMs + removedSumMs !== durationMs) {
    throw new EngineError({
      code: "ERR_SPEECH_ALIGNMENT_INVALID",
      category: "speech",
      stage: "speech_alignment",
      retryable: false,
      message: `Silence trim plan accounting mismatch: kept=${keptSumMs}, removed=${removedSumMs}, out=${outCursor}, orig=${durationMs}.`,
    });
  }

  return SpeechTrimPlanV1Schema.parse({
    schemaVersion: "speech-trim-plan.v1",
    originalDurationMs: durationMs,
    trimmedDurationMs: outCursor,
    removedSilenceMs: removedSumMs,
    keepRegions,
    removedIntervals,
    preservedPauseCount,
  });
}

function mapSourceTimeToTrimmedMs(
  sourceMs: number,
  keepRegions: SpeechTrimPlanV1["keepRegions"]
): number {
  for (const region of keepRegions) {
    if (sourceMs >= region.sourceStartMs && sourceMs <= region.sourceEndMs) {
      return region.outputStartMs + (sourceMs - region.sourceStartMs);
    }
    if (sourceMs < region.sourceStartMs) {
      return region.outputStartMs;
    }
  }
  const last = keepRegions[keepRegions.length - 1];
  return last ? last.outputEndMs : 0;
}

export interface RemapSpeechAlignmentOptions {
  transformedAudio?: {
    sourceAudioAssetId?: string;
    transformedAudioAssetId?: string;
    transformedAudioSha256: string;
    actualDurationMs?: number;
    trimPlanHash?: string;
    audioProcessorVersion?: string;
  };
}

/**
 * Remaps word, phrase, and pause timestamps deterministically onto the compressed output
 * timeline. When `transformedAudio` is provided, updates `audioAssetSha256`,
 * `audioDurationMs`, and `alignmentInputHash` to the transformed asset while recording
 * the original source identity in `transformProvenance`.
 */
export function remapSpeechAlignmentWithTrimPlan(
  alignment: SpeechAlignmentV1,
  trimPlan: SpeechTrimPlanV1,
  options?: RemapSpeechAlignmentOptions
): SpeechAlignmentV1 {
  const maxDurMs = Math.max(1, options?.transformedAudio?.actualDurationMs ?? trimPlan.trimmedDurationMs);

  const clampSpan = (rawStartMs: number, rawEndMs: number): { startMs: number; endMs: number } => {
    const mappedStartRaw = mapSourceTimeToTrimmedMs(rawStartMs, trimPlan.keepRegions);
    const mappedEndRaw = mapSourceTimeToTrimmedMs(rawEndMs, trimPlan.keepRegions);
    const startMs = Math.max(0, Math.min(maxDurMs - 1, mappedStartRaw));
    const endMs = Math.max(startMs + 1, Math.min(maxDurMs, mappedEndRaw));
    return { startMs, endMs };
  };

  const words = alignment.words.map((w) => {
    if (w.startMs === null || w.endMs === null) return w;
    const { startMs, endMs } = clampSpan(w.startMs, w.endMs);
    return {
      ...w,
      startMs,
      endMs,
      startSec: Number((startMs / 1000).toFixed(3)),
      endSec: Number((endMs / 1000).toFixed(3)),
    };
  });

  const phrases = alignment.phrases.map((p) => {
    if (p.startMs === null || p.endMs === null) return p;
    const { startMs, endMs } = clampSpan(p.startMs, p.endMs);
    return {
      ...p,
      startMs,
      endMs,
      startSec: Number((startMs / 1000).toFixed(3)),
      endSec: Number((endMs / 1000).toFixed(3)),
    };
  });

  const pauses = alignment.pauses.flatMap((p) => {
    const mappedStart = Math.max(0, Math.min(maxDurMs, mapSourceTimeToTrimmedMs(p.startMs, trimPlan.keepRegions)));
    const mappedEnd = Math.max(0, Math.min(maxDurMs, mapSourceTimeToTrimmedMs(p.endMs, trimPlan.keepRegions)));
    if (mappedEnd <= mappedStart) return [];
    const durationMs = mappedEnd - mappedStart;
    return [
      {
        ...p,
        startMs: mappedStart,
        endMs: mappedEnd,
        durationMs,
        startSec: Number((mappedStart / 1000).toFixed(3)),
        endSec: Number((mappedEnd / 1000).toFixed(3)),
        durationSec: Number((durationMs / 1000).toFixed(3)),
      },
    ];
  });

  const trimPlanHash =
    options?.transformedAudio?.trimPlanHash ?? sha256Canonical(trimPlan).sha256;
  const transformedAudioSha = options?.transformedAudio?.transformedAudioSha256;
  const nextSha = transformedAudioSha ?? alignment.audioAssetSha256;
  const nextInputHash = transformedAudioSha
    ? sha256Canonical({
        baseAlignmentInputHash: alignment.alignmentInputHash ?? null,
        sourceAudioSha256: alignment.audioAssetSha256,
        transformedAudioSha256: transformedAudioSha,
        trimPlanHash,
      }).sha256
    : alignment.alignmentInputHash;

  return SpeechAlignmentV1Schema.parse({
    ...alignment,
    audioAssetSha256: nextSha,
    audioDurationMs: maxDurMs,
    ...(nextInputHash ? { alignmentInputHash: nextInputHash } : {}),
    words,
    phrases,
    pauses,
    ...(options?.transformedAudio
      ? {
          transformProvenance: {
            kind: "silence_compressed" as const,
            ...(options.transformedAudio.sourceAudioAssetId
              ? { sourceAudioAssetId: options.transformedAudio.sourceAudioAssetId }
              : {}),
            sourceAudioAssetSha256: alignment.audioAssetSha256,
            ...(alignment.alignmentInputHash
              ? { sourceAlignmentInputHash: alignment.alignmentInputHash }
              : {}),
            sourceDurationMs: alignment.audioDurationMs,
            ...(options.transformedAudio.transformedAudioAssetId
              ? { transformedAudioAssetId: options.transformedAudio.transformedAudioAssetId }
              : {}),
            transformedAudioAssetSha256: transformedAudioSha,
            trimPlanHash,
            trimmedDurationMs: maxDurMs,
            removedSilenceMs: trimPlan.removedSilenceMs,
            audioProcessorVersion: options.transformedAudio.audioProcessorVersion ?? "5.1.0",
          },
        }
      : {}),
  });
}
