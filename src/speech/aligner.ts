import {
  SpeechAlignmentV1Schema,
  type AlignedSpeechPhrase,
  type AlignedSpeechWord,
  type AlignmentWarning,
  type EngineLanguage,
  type RecognizedSpeechWord,
  type SpeechAlignmentV1,
  type SpeechGenerationRequest,
  type SpeechPause,
} from "../contracts/index.js";
import { getVerifiedAssetFilePath } from "../assets/index.js";
import { EngineError } from "../core/errors.js";
import { sha256Canonical } from "../core/hashing.js";
import { secondsToIntegerMs } from "../core/rational-clock.js";
import type { AssetRepository } from "../db/repositories/asset-repo.js";
import type { SpeechAlignmentRecord, TimelineRepository } from "../db/repositories/timeline-repo.js";
import type { SpeechRecognitionOutput, SpeechRecognitionProvider } from "./provider.js";

export const SPEECH_ALIGNER_VERSION = "2.1.0" as const;

export interface ScriptSectionInput {
  sectionKey: string;
  text: string;
}

export interface ComputeAlignmentInputHashParams {
  audioAssetSha256: string;
  scriptSections: readonly ScriptSectionInput[];
  language: EngineLanguage;
  providerId: string;
  providerKind: SpeechAlignmentV1["provider"]["providerKind"];
  providerCacheIdentity?: Record<string, unknown> | null;
  glossary?: readonly string[];
  pauseThresholdMs?: number;
  lowConfidenceThreshold?: number;
  lowMeanConfidenceThreshold?: number;
}

export function computeSpeechAlignmentInputHash(params: ComputeAlignmentInputHashParams): {
  scriptHash: string;
  alignmentInputHash: string;
} {
  const scriptHash = sha256Canonical(params.scriptSections).sha256;
  const normalizedGlossary = [...new Set(
    (params.glossary ?? []).map((g) => g.normalize("NFC").trim()).filter(Boolean)
  )].sort();

  const alignmentInputHash = sha256Canonical({
    alignerVersion: SPEECH_ALIGNER_VERSION,
    audioAssetSha256: params.audioAssetSha256,
    scriptHash,
    language: params.language,
    provider: {
      providerId: params.providerId,
      providerKind: params.providerKind,
      cacheIdentity: params.providerCacheIdentity ?? null,
    },
    options: {
      glossary: normalizedGlossary,
      pauseThresholdMs: params.pauseThresholdMs ?? 300,
      lowConfidenceThreshold: params.lowConfidenceThreshold ?? 0.45,
      lowMeanConfidenceThreshold: params.lowMeanConfidenceThreshold ?? 0.55,
    },
  }).sha256;

  return { scriptHash, alignmentInputHash };
}

interface IndexedScriptToken {
  raw: string;
  norm: string;
  phraseIndex: number;
  sectionKey: string;
}

/** Unicode-aware token normalizer preserving Latin letters, digits, and Devanagari. */
export function normalizeSpeechToken(raw: string): string {
  return raw
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  const curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

function tokenSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

function splitSectionSentences(text: string): string[] {
  return text
    .normalize("NFC")
    .split(/(?<=[.!?।?!\n])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function tokenizeScriptSections(sections: readonly ScriptSectionInput[]): {
  phrases: Array<{ sectionKey: string; text: string }>;
  tokens: IndexedScriptToken[];
} {
  const phrases: Array<{ sectionKey: string; text: string }> = [];
  const tokens: IndexedScriptToken[] = [];

  for (const sec of sections) {
    const sentences = splitSectionSentences(sec.text);
    for (const sentence of sentences) {
      const phraseIndex = phrases.length;
      phrases.push({ sectionKey: sec.sectionKey, text: sentence });
      for (const raw of sentence.split(/\s+/u).filter(Boolean)) {
        const norm = normalizeSpeechToken(raw);
        if (!norm) continue;
        tokens.push({ raw, norm, phraseIndex, sectionKey: sec.sectionKey });
      }
    }
  }

  return { phrases, tokens };
}

function resolveItemStartMs(item: { startSec: number; startMs?: number }): number {
  return item.startMs !== undefined ? item.startMs : secondsToIntegerMs(item.startSec);
}

function resolveItemEndMs(item: { endSec: number; endMs?: number; startSec: number; startMs?: number }): number {
  const startMs = resolveItemStartMs(item);
  const endMs = item.endMs !== undefined ? item.endMs : secondsToIntegerMs(item.endSec);
  return Math.max(startMs + 1, endMs);
}

function validateMonotonicTimingItems(
  items: ReadonlyArray<{
    startSec: number;
    endSec: number;
    startMs?: number;
    endMs?: number;
    text: string;
    confidence?: number | null;
  }>,
  audioDurationMs: number,
  label: string
): void {
  const maxAllowedMs = audioDurationMs + 50;
  let prevStartMs = -1;
  let prevEndMs = -1;

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (!Number.isFinite(item.startSec) || !Number.isFinite(item.endSec)) {
      throw new EngineError({
        code: "ERR_SPEECH_ALIGNMENT_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `${label}[${i}] contains non-finite timestamps.`,
      });
    }
    if (item.startSec < 0 || item.endSec <= item.startSec) {
      throw new EngineError({
        code: "ERR_SPEECH_ALIGNMENT_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `${label}[${i}] ("${item.text}") has invalid bounds [${item.startSec}, ${item.endSec}].`,
      });
    }
    const startMs = item.startMs ?? Math.round(item.startSec * 1000);
    const endMs = item.endMs ?? Math.round(item.endSec * 1000);
    if (startMs < 0 || endMs <= startMs) {
      throw new EngineError({
        code: "ERR_SPEECH_ALIGNMENT_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `${label}[${i}] ("${item.text}") has invalid integer bounds [${startMs}ms, ${endMs}ms].`,
      });
    }
    if (endMs > maxAllowedMs) {
      throw new EngineError({
        code: "ERR_SPEECH_ALIGNMENT_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `${label}[${i}] end (${endMs}ms) exceeds audio duration (${audioDurationMs}ms).`,
      });
    }
    if (i > 0 && (startMs < prevStartMs || startMs + 1 < prevEndMs)) {
      throw new EngineError({
        code: "ERR_SPEECH_ALIGNMENT_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `${label}[${i}] start (${startMs}ms) overlaps or precedes previous item ending at ${prevEndMs}ms.`,
      });
    }
    if (
      item.confidence !== undefined &&
      item.confidence !== null &&
      (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1)
    ) {
      throw new EngineError({
        code: "ERR_SPEECH_ALIGNMENT_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `${label}[${i}] confidence (${item.confidence}) must be within [0, 1].`,
      });
    }
    prevStartMs = startMs;
    prevEndMs = endMs;
  }
}

export interface AlignNarrationParams {
  audioAssetSha256: string;
  audioDurationMs: number;
  language: EngineLanguage;
  scriptSections: readonly ScriptSectionInput[];
  recognition: SpeechRecognitionOutput;
  glossary?: readonly string[];
  pauseThresholdMs?: number;
  lowConfidenceThreshold?: number;
  lowMeanConfidenceThreshold?: number;
  alignmentInputHash?: string;
}

function normalizedWordSet(text: string): Set<string> {
  return new Set(
    text
      .normalize("NFC")
      .split(/\s+/u)
      .map((t) => normalizeSpeechToken(t))
      .filter(Boolean)
  );
}

function tokenOverlapScore(cueText: string, phraseText: string): number {
  const cueSet = normalizedWordSet(cueText);
  const phraseSet = normalizedWordSet(phraseText);
  if (cueSet.size === 0 || phraseSet.size === 0) return 0;
  let hits = 0;
  for (const tok of cueSet) {
    if (phraseSet.has(tok)) {
      hits += 1;
      continue;
    }
    for (const pTok of phraseSet) {
      if (tokenSimilarity(tok, pTok) >= 0.75) {
        hits += 0.8;
        break;
      }
    }
  }
  return hits / cueSet.size;
}

/**
 * Aligns narration script sections to recognized speech timings deterministically.
 * Respects provider capabilities: cue-only timing sources (SRT/VTT) never fabricate
 * synthetic word timestamps.
 */
export function alignNarrationToSpeech(params: AlignNarrationParams): SpeechAlignmentV1 {
  const pauseThresholdSec = (params.pauseThresholdMs ?? 300) / 1000;
  const lowConfThreshold = params.lowConfidenceThreshold ?? 0.45;
  const lowMeanConfThreshold = params.lowMeanConfidenceThreshold ?? 0.55;

  const { phrases: phraseDefs, tokens: scriptTokens } = tokenizeScriptSections(params.scriptSections);
  const scriptHash = sha256Canonical(params.scriptSections).sha256;

  if (params.recognition.segments.length === 0 && params.recognition.words.length === 0) {
    throw new EngineError({
      code: "ERR_EMPTY_NARRATION_FOR_REQUIRED_MODE",
      category: "speech",
      stage: "speech_alignment",
      retryable: false,
      message: "Speech recognition produced neither word timings nor phrase segments.",
    });
  }

  validateMonotonicTimingItems(
    params.recognition.segments,
    params.audioDurationMs,
    "recognizedSegment"
  );
  validateMonotonicTimingItems(
    params.recognition.words,
    params.audioDurationMs,
    "recognizedWord"
  );

  // Branch A: Provider lacks word-level timestamps (e.g. external SRT/VTT cue file)
  if (!params.recognition.capabilities.wordTimestamps || params.recognition.words.length === 0) {
    const cues = params.recognition.segments;
    if (cues.length === 0) {
      throw new EngineError({
        code: "ERR_SPEECH_ALIGNMENT_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: "Provider returned neither word timestamps nor segment cues.",
      });
    }

    const warnings: AlignmentWarning[] = [
      {
        code: "CUE_ONLY_TIMING_NO_WORD_TIMESTAMPS",
        message: `Provider '${params.recognition.providerId}' does not provide word-level timestamps; words are marked unaligned rather than fabricated.`,
      },
    ];

    if (phraseDefs.length > 0 && cues.length !== phraseDefs.length) {
      warnings.push({
        code: "CUE_SCRIPT_COUNT_MISMATCH",
        message: `External timing supplied ${cues.length} cue(s) for ${phraseDefs.length} script sentence(s); matching monotonically by content overlap without dropping cues.`,
      });
    }

    const words: AlignedSpeechWord[] = scriptTokens.map((tok, idx) => ({
      scriptIndex: idx,
      recognizedIndex: null,
      sectionKey: tok.sectionKey,
      displayWord: tok.raw,
      normalizedWord: tok.norm,
      recognizedWord: null,
      startSec: null,
      endSec: null,
      startMs: null,
      endMs: null,
      confidence: null,
      matchKind: "omitted_script",
      timingProvenance: "unaligned",
    }));

    // Match external cues monotonically onto script phrases by normalized token overlap without dropping cues
    const matchedPhraseIndices = new Set<number>();
    const phrases: AlignedSpeechPhrase[] = [];
    let phraseCursor = 0;

    for (let cIdx = 0; cIdx < cues.length; cIdx++) {
      const cue = cues[cIdx]!;
      const startMs = resolveItemStartMs(cue);
      const endMs = resolveItemEndMs(cue);
      const cueWords = cue.text.normalize("NFC").split(/\s+/u).filter(Boolean).length;

      let matchedPhraseIdx: number | null = null;
      let matchScore = 0;

      if (phraseDefs.length > 0) {
        if (cues.length === phraseDefs.length) {
          const directScore = tokenOverlapScore(cue.text, phraseDefs[cIdx]!.text);
          if (directScore > 0) {
            matchedPhraseIdx = cIdx;
            matchScore = directScore;
          } else {
            for (let pIdx = phraseCursor; pIdx < phraseDefs.length; pIdx++) {
              const s = tokenOverlapScore(cue.text, phraseDefs[pIdx]!.text);
              if (s > matchScore) {
                matchScore = s;
                matchedPhraseIdx = pIdx;
              }
            }
          }
        } else {
          // Allow N cues per phrase or monotonic advance when next phrase overlaps better
          for (let pIdx = phraseCursor; pIdx < phraseDefs.length; pIdx++) {
            const s = tokenOverlapScore(cue.text, phraseDefs[pIdx]!.text);
            if (s > matchScore) {
              matchScore = s;
              matchedPhraseIdx = pIdx;
            }
            // Stop looking ahead once we have a strong match on the current/next phrase
            if (pIdx > phraseCursor && matchScore >= 0.4) break;
          }
        }
      }

      const cueWarnings: string[] = [];
      let matchedSectionKey: string | null = null;
      if (matchedPhraseIdx !== null && matchScore > 0) {
        matchedSectionKey = phraseDefs[matchedPhraseIdx]!.sectionKey;
        matchedPhraseIndices.add(matchedPhraseIdx);
        phraseCursor = matchedPhraseIdx;
      } else if (phraseDefs.length > 0) {
        warnings.push({
          code: "CUE_CONTENT_MISMATCH",
          message: `External cue #${cIdx + 1} ("${cue.text}") did not match script content; left sectionKey unassigned.`,
          recognizedIndex: cIdx,
        });
        cueWarnings.push("External cue text did not match any remaining script phrase.");
      }

      phrases.push({
        phraseIndex: phrases.length,
        sectionKey: matchedSectionKey,
        text: cue.text,
        startSec: cue.startSec,
        endSec: cue.endSec,
        startMs,
        endMs,
        anchoredWordCount: 0,
        totalScriptWordCount:
          matchedPhraseIdx !== null
            ? scriptTokens.filter((t) => t.phraseIndex === matchedPhraseIdx).length
            : cueWords,
        coverageRatio: 0,
        timingProvenance: "external_cue",
        warnings: cueWarnings,
      });
    }

    for (let pIdx = 0; pIdx < phraseDefs.length; pIdx++) {
      if (!matchedPhraseIndices.has(pIdx)) {
        const p = phraseDefs[pIdx]!;
        const totalWordsInPhrase = scriptTokens.filter((t) => t.phraseIndex === pIdx).length;
        warnings.push({
          code: "UNANCHORED_PHRASE",
          message: `Phrase #${pIdx + 1} (${p.sectionKey}) has no matching external timing cue.`,
        });
        phrases.push({
          phraseIndex: phrases.length,
          sectionKey: p.sectionKey,
          text: p.text,
          startSec: null,
          endSec: null,
          startMs: null,
          endMs: null,
          anchoredWordCount: 0,
          totalScriptWordCount: totalWordsInPhrase,
          coverageRatio: 0,
          timingProvenance: "unaligned",
          warnings: ["No external cue matched this script phrase."],
        });
      }
    }

    const pauses: SpeechPause[] = [];
    const pauseThresholdMs = params.pauseThresholdMs ?? 300;
    for (let i = 0; i < cues.length - 1; i++) {
      const cur = cues[i]!;
      const nxt = cues[i + 1]!;
      const startMs = resolveItemEndMs(cur);
      const endMs = resolveItemStartMs(nxt);
      const gapMs = endMs - startMs;
      if (gapMs > pauseThresholdMs && endMs > startMs) {
        pauses.push({
          afterWordIndex: i,
          startSec: Number((startMs / 1000).toFixed(3)),
          endSec: Number((endMs / 1000).toFixed(3)),
          durationSec: Number((gapMs / 1000).toFixed(3)),
          startMs,
          endMs,
          durationMs: gapMs,
        });
      }
    }

    return SpeechAlignmentV1Schema.parse({
      schemaVersion: "speech-alignment.v1",
      alignerVersion: SPEECH_ALIGNER_VERSION,
      ...(params.alignmentInputHash ? { alignmentInputHash: params.alignmentInputHash } : {}),
      audioAssetSha256: params.audioAssetSha256,
      scriptHash,
      language: params.language,
      detectedLanguage: params.recognition.detectedLanguage,
      audioDurationMs: params.audioDurationMs,
      provider: {
        providerId: params.recognition.providerId,
        providerKind: params.recognition.providerKind,
        modelId: params.recognition.modelId,
        computeType: params.recognition.computeType,
        capabilities: params.recognition.capabilities,
        ...(params.recognition.generationSource
          ? { generationSource: params.recognition.generationSource }
          : {}),
      },
      originalRecognizedText: params.recognition.text,
      alignedText: scriptTokens.map((t) => t.raw).join(" "),
      normalizedText: scriptTokens.map((t) => t.norm).join(" "),
      words,
      phrases,
      pauses,
      warnings,
      quality: {
        scriptWordCount: scriptTokens.length,
        recognizedWordCount: 0,
        exactMatches: 0,
        fuzzyOrGlossaryMatches: 0,
        omittedScriptWords: scriptTokens.length,
        extraSpokenWords: 0,
        lowConfidenceWords: 0,
        scriptCoverageRatio: 0,
        meanConfidence: null,
        method: "external_cue_alignment",
      },
    });
  }

  // Branch B: Word-level Needleman-Wunsch script-guided DP alignment
  const recTokens = params.recognition.words.map((w: RecognizedSpeechWord) => ({
    ...w,
    raw: w.text.trim(),
    norm: normalizeSpeechToken(w.text),
  }));

  const glossaryNormSet = new Set(
    (params.glossary ?? []).flatMap((g) => {
      const parts = g.split(/\s+/u).map((t) => normalizeSpeechToken(t)).filter(Boolean);
      const whole = normalizeSpeechToken(g);
      return whole ? [...parts, whole] : parts;
    })
  );

  const pauses: SpeechPause[] = [];
  const pauseThresholdMs = params.pauseThresholdMs ?? 300;
  for (let i = 0; i < recTokens.length - 1; i++) {
    const cur = recTokens[i]!;
    const nxt = recTokens[i + 1]!;
    const startMs = resolveItemEndMs(cur);
    const endMs = resolveItemStartMs(nxt);
    const gapMs = endMs - startMs;
    if (gapMs > pauseThresholdMs && endMs > startMs) {
      pauses.push({
        afterWordIndex: i,
        startSec: Number((startMs / 1000).toFixed(3)),
        endSec: Number((endMs / 1000).toFixed(3)),
        durationSec: Number((gapMs / 1000).toFixed(3)),
        startMs,
        endMs,
        durationMs: gapMs,
      });
    }
  }

  const n = scriptTokens.length;
  const m = recTokens.length;
  const GAP_SCRIPT = 1.0;
  const GAP_REC = 1.0;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  // Backtrack codes: 1 = diag (1:1), 2 = omit script, 3 = extra rec, 4 = merge2 (1 script : 2 rec glossary)
  const bt: Uint8Array[] = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));

  for (let i = 1; i <= n; i++) {
    dp[i]![0] = i * GAP_SCRIPT;
    bt[i]![0] = 2;
  }
  for (let j = 1; j <= m; j++) {
    dp[0]![j] = j * GAP_REC;
    bt[0]![j] = 3;
  }

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const sNorm = scriptTokens[i - 1]!.norm;
      const rNorm = recTokens[j - 1]!.norm;
      const isGlossaryTerm = glossaryNormSet.has(sNorm) && sNorm.length >= 4;
      const sim = tokenSimilarity(sNorm, rNorm);

      let subCost: number;
      if (sNorm === rNorm) {
        subCost = 0;
      } else if (isGlossaryTerm && sim >= 0.4) {
        subCost = Math.max(0.15, (1 - sim) * 0.75);
      } else if (sim >= 0.55) {
        subCost = 1 - sim;
      } else {
        // Strictly exceed GAP_SCRIPT + GAP_REC (2.0) so unrelated tokens stay unaligned rather than force-matched
        subCost = 2.25;
      }

      let bestCost = dp[i - 1]![j - 1]! + subCost;
      let bestDir = 1;

      const up = dp[i - 1]![j]! + GAP_SCRIPT;
      const left = dp[i]![j - 1]! + GAP_REC;
      if (up < bestCost) {
        bestCost = up;
        bestDir = 2;
      }
      if (left < bestCost) {
        bestCost = left;
        bestDir = 3;
      }

      if (j >= 2 && isGlossaryTerm) {
        const mergedNorm = recTokens[j - 2]!.norm + recTokens[j - 1]!.norm;
        const mergeSim = tokenSimilarity(sNorm, mergedNorm);
        if (mergeSim >= 0.8) {
          const mergeSubCost = mergeSim === 1 ? 0.05 : Math.max(0.15, (1 - mergeSim) * 0.75);
          const mergeCost = dp[i - 1]![j - 2]! + mergeSubCost;
          if (mergeCost < bestCost) {
            bestCost = mergeCost;
            bestDir = 4;
          }
        }
      }

      dp[i]![j] = bestCost;
      bt[i]![j] = bestDir;
    }
  }

  const ops: Array<{ op: "diag" | "omit" | "extra" | "merge2"; i?: number; j?: number; j2?: number }> = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const dir = bt[i]![j]!;
    if (dir === 4 && i > 0 && j >= 2) {
      ops.push({ op: "merge2", i: i - 1, j: j - 2, j2: j - 1 });
      i -= 1;
      j -= 2;
    } else if (dir === 1 && i > 0 && j > 0) {
      ops.push({ op: "diag", i: i - 1, j: j - 1 });
      i--;
      j--;
    } else if (dir === 2 && i > 0) {
      ops.push({ op: "omit", i: i - 1 });
      i--;
    } else if (j > 0) {
      ops.push({ op: "extra", j: j - 1 });
      j--;
    } else {
      break;
    }
  }
  ops.reverse();

  const wordProvenance: "asr_word" | "external_word" | "generated_word" =
    params.recognition.providerKind === "external_json"
      ? "external_word"
      : params.recognition.providerKind === "generated_precomputed"
        ? "generated_word"
        : "asr_word";

  const words: AlignedSpeechWord[] = [];
  const warnings: AlignmentWarning[] = [];
  let exactMatches = 0;
  let fuzzyOrGlossaryMatches = 0;
  let omittedScriptWords = 0;
  let extraSpokenWords = 0;
  let lowConfidenceWords = 0;
  const confidences: number[] = [];

  for (const step of ops) {
    if (step.op === "merge2" && step.i !== undefined && step.j !== undefined && step.j2 !== undefined) {
      const st = scriptTokens[step.i]!;
      const rt1 = recTokens[step.j]!;
      const rt2 = recTokens[step.j2]!;
      fuzzyOrGlossaryMatches++;
      const mergedRaw = `${rt1.raw} ${rt2.raw}`;
      warnings.push({
        code: "GLOSSARY_CORRECTION",
        message: `Glossary token "${st.raw}" merged from split recognized tokens "${mergedRaw}" (${rt1.startSec.toFixed(2)}s-${rt2.endSec.toFixed(2)}s).`,
        scriptIndex: step.i,
        recognizedIndex: step.j,
      });

      const c1 = rt1.confidence ?? null;
      const c2 = rt2.confidence ?? null;
      const conf =
        c1 !== null && c2 !== null ? Math.min(c1, c2) : c1 !== null ? c1 : c2;
      if (conf !== null) {
        confidences.push(conf);
        if (conf < lowConfThreshold) {
          lowConfidenceWords++;
          warnings.push({
            code: "LOW_CONFIDENCE_WORD",
            message: `Low confidence (${conf.toFixed(2)}) for glossary word "${st.raw}" at ${rt1.startSec.toFixed(2)}s.`,
            scriptIndex: step.i,
            recognizedIndex: step.j,
          });
        }
      }

      const startMs = resolveItemStartMs(rt1);
      const endMs = Math.max(startMs + 1, resolveItemEndMs(rt2));
      words.push({
        scriptIndex: step.i,
        recognizedIndex: step.j,
        sectionKey: st.sectionKey,
        displayWord: st.raw,
        normalizedWord: st.norm,
        recognizedWord: mergedRaw,
        startSec: rt1.startSec,
        endSec: rt2.endSec,
        startMs,
        endMs,
        confidence: conf,
        matchKind: "glossary",
        timingProvenance: wordProvenance,
      });
    } else if (step.op === "diag" && step.i !== undefined && step.j !== undefined) {
      const st = scriptTokens[step.i]!;
      const rt = recTokens[step.j]!;
      const isExact = st.norm === rt.norm;
      const isGlossary = !isExact && glossaryNormSet.has(st.norm);
      const matchKind = isExact ? "exact" : isGlossary ? "glossary" : "fuzzy";

      if (isExact) exactMatches++;
      else fuzzyOrGlossaryMatches++;

      if (!isExact) {
        warnings.push({
          code: isGlossary ? "GLOSSARY_CORRECTION" : "FUZZY_SPELLING_MATCH",
          message: `Script token "${st.raw}" aligned to recognized "${rt.raw}" (${rt.startSec.toFixed(2)}s-${rt.endSec.toFixed(2)}s).`,
          scriptIndex: step.i,
          recognizedIndex: step.j,
        });
      }

      const conf = rt.confidence ?? null;
      if (conf !== null) {
        confidences.push(conf);
        if (conf < lowConfThreshold) {
          lowConfidenceWords++;
          warnings.push({
            code: "LOW_CONFIDENCE_WORD",
            message: `Low confidence (${conf.toFixed(2)}) for "${st.raw}" at ${rt.startSec.toFixed(2)}s.`,
            scriptIndex: step.i,
            recognizedIndex: step.j,
          });
        }
      }

      const startMs = resolveItemStartMs(rt);
      const endMs = Math.max(startMs + 1, resolveItemEndMs(rt));
      words.push({
        scriptIndex: step.i,
        recognizedIndex: step.j,
        sectionKey: st.sectionKey,
        displayWord: st.raw,
        normalizedWord: st.norm,
        recognizedWord: rt.raw,
        startSec: rt.startSec,
        endSec: rt.endSec,
        startMs,
        endMs,
        confidence: conf,
        matchKind,
        timingProvenance: wordProvenance,
      });
    } else if (step.op === "omit" && step.i !== undefined) {
      const st = scriptTokens[step.i]!;
      omittedScriptWords++;
      warnings.push({
        code: "OMITTED_SCRIPT_WORD",
        message: `Script word "${st.raw}" was not matched in recognized audio (no timestamp fabricated).`,
        scriptIndex: step.i,
      });
      words.push({
        scriptIndex: step.i,
        recognizedIndex: null,
        sectionKey: st.sectionKey,
        displayWord: st.raw,
        normalizedWord: st.norm,
        recognizedWord: null,
        startSec: null,
        endSec: null,
        startMs: null,
        endMs: null,
        confidence: null,
        matchKind: "omitted_script",
        timingProvenance: "unaligned",
      });
    } else if (step.op === "extra" && step.j !== undefined) {
      const rt = recTokens[step.j]!;
      extraSpokenWords++;
      const prevRec = step.j > 0 ? recTokens[step.j - 1]! : null;
      const nextRec = step.j + 1 < recTokens.length ? recTokens[step.j + 1]! : null;
      const isRepeat =
        rt.norm.length > 0 &&
        ((prevRec !== null && prevRec.norm === rt.norm) ||
          (nextRec !== null && nextRec.norm === rt.norm));
      warnings.push({
        code: isRepeat ? "REPEATED_SPOKEN_WORD" : "EXTRA_SPOKEN_WORD",
        message: isRepeat
          ? `Repeated spoken word "${rt.raw}" at ${rt.startSec.toFixed(2)}s-${rt.endSec.toFixed(2)}s.`
          : `Unmatched spoken word "${rt.raw}" at ${rt.startSec.toFixed(2)}s-${rt.endSec.toFixed(2)}s.`,
        recognizedIndex: step.j,
      });
      const startMs = resolveItemStartMs(rt);
      const endMs = Math.max(startMs + 1, resolveItemEndMs(rt));
      words.push({
        scriptIndex: null,
        recognizedIndex: step.j,
        sectionKey: null,
        displayWord: rt.raw,
        normalizedWord: rt.norm,
        recognizedWord: rt.raw,
        startSec: rt.startSec,
        endSec: rt.endSec,
        startMs,
        endMs,
        confidence: rt.confidence ?? null,
        matchKind: "unmatched_spoken",
        timingProvenance: wordProvenance,
      });
    }
  }

  const phrases: AlignedSpeechPhrase[] = phraseDefs.map((phrase, phraseIndex) => {
    const phraseScriptIndices = new Set(
      scriptTokens
        .map((t, idx) => (t.phraseIndex === phraseIndex ? idx : -1))
        .filter((x) => x >= 0)
    );
    const matchedWords = words.filter(
      (w) =>
        w.scriptIndex !== null &&
        phraseScriptIndices.has(w.scriptIndex) &&
        w.timingProvenance !== "unaligned"
    );

    const totalScriptWordCount = phraseScriptIndices.size;
    const anchoredWordCount = matchedWords.length;
    const phraseWarnings: string[] = [];

    let startSec: number | null = null;
    let endSec: number | null = null;
    let startMs: number | null = null;
    let endMs: number | null = null;

    if (matchedWords.length > 0) {
      startSec = matchedWords[0]!.startSec;
      endSec = matchedWords[matchedWords.length - 1]!.endSec;
      startMs = matchedWords[0]!.startMs;
      endMs = matchedWords[matchedWords.length - 1]!.endMs;
    } else {
      phraseWarnings.push("No words in this phrase matched spoken audio.");
      warnings.push({
        code: "UNANCHORED_PHRASE",
        message: `Phrase #${phraseIndex + 1} (${phrase.sectionKey}) has no anchored audio timestamps.`,
      });
    }

    if (anchoredWordCount < totalScriptWordCount) {
      phraseWarnings.push(`${totalScriptWordCount - anchoredWordCount} script word(s) unaligned in phrase.`);
    }

    return {
      phraseIndex,
      sectionKey: phrase.sectionKey,
      text: phrase.text,
      startSec,
      endSec,
      startMs,
      endMs,
      anchoredWordCount,
      totalScriptWordCount,
      coverageRatio:
        totalScriptWordCount > 0 ? Number((anchoredWordCount / totalScriptWordCount).toFixed(3)) : 0,
      timingProvenance: matchedWords.length > 0 ? wordProvenance : "unaligned",
      warnings: phraseWarnings,
    };
  });

  const meanConfidence =
    confidences.length > 0
      ? Number((confidences.reduce((a, b) => a + b, 0) / confidences.length).toFixed(3))
      : null;

  if (meanConfidence !== null && meanConfidence < lowMeanConfThreshold) {
    warnings.push({
      code: "LOW_MEAN_CONFIDENCE",
      message: `Mean speech recognition confidence (${meanConfidence}) is below ${lowMeanConfThreshold}.`,
    });
  }

  return SpeechAlignmentV1Schema.parse({
    schemaVersion: "speech-alignment.v1",
    alignerVersion: SPEECH_ALIGNER_VERSION,
    ...(params.alignmentInputHash ? { alignmentInputHash: params.alignmentInputHash } : {}),
    audioAssetSha256: params.audioAssetSha256,
    scriptHash,
    language: params.language,
    detectedLanguage: params.recognition.detectedLanguage,
    audioDurationMs: params.audioDurationMs,
    provider: {
      providerId: params.recognition.providerId,
      providerKind: params.recognition.providerKind,
      modelId: params.recognition.modelId,
      computeType: params.recognition.computeType,
      capabilities: params.recognition.capabilities,
      ...(params.recognition.generationSource
        ? { generationSource: params.recognition.generationSource }
        : {}),
    },
    originalRecognizedText: recTokens.map((r) => r.raw).join(" "),
    alignedText: words
      .filter((w) => w.matchKind !== "unmatched_spoken")
      .map((w) => w.displayWord)
      .join(" "),
    normalizedText: scriptTokens.map((t) => t.norm).join(" "),
    words,
    phrases,
    pauses,
    warnings,
    quality: {
      scriptWordCount: scriptTokens.length,
      recognizedWordCount: recTokens.length,
      exactMatches,
      fuzzyOrGlossaryMatches,
      omittedScriptWords,
      extraSpokenWords,
      lowConfidenceWords,
      scriptCoverageRatio:
        scriptTokens.length > 0
          ? Number(((exactMatches + fuzzyOrGlossaryMatches) / scriptTokens.length).toFixed(3))
          : 0,
      meanConfidence,
      method: "script_guided_dp_alignment",
    },
  });
}

/**
 * Integrates Stage 1.4 AssetRepository lookup + Stage 2 speech recognition/alignment +
 * Stage 1.3 TimelineRepository alignment persistence (`speech_alignments`).
 *
 * Uses `alignmentInputHash` (audio SHA-256, normalized script hash, provider/model identity,
 * external timing hash, language, glossary, thresholds, and aligner version) for safe caching.
 */
export async function alignAndPersistNarrationAsset(input: {
  assetRepo: AssetRepository;
  timelineRepo: TimelineRepository;
  dataDir?: string;
  audioAssetId: string;
  language: EngineLanguage;
  scriptSections: readonly ScriptSectionInput[];
  provider: SpeechRecognitionProvider;
  glossary?: readonly string[];
  pauseThresholdMs?: number;
  lowConfidenceThreshold?: number;
  lowMeanConfidenceThreshold?: number;
  useCache?: boolean;
  abortSignal?: AbortSignal;
}): Promise<{
  record: SpeechAlignmentRecord;
  alignment: SpeechAlignmentV1;
  cacheHit: boolean;
}> {
  const { asset, filePath } = await getVerifiedAssetFilePath(
    input.assetRepo,
    input.audioAssetId,
    { dataDir: input.dataDir }
  );

  if (asset.mediaKind !== "audio") {
    throw new EngineError({
      code: "ERR_UNSUPPORTED_MEDIA_TYPE",
      category: "speech",
      stage: "speech_alignment",
      retryable: false,
      message: `Narration asset '${asset.id}' has media_kind '${asset.mediaKind}', expected 'audio'.`,
    });
  }

  if (asset.durationMs === null || asset.durationMs <= 0) {
    throw new EngineError({
      code: "ERR_MEDIA_CORRUPT_FFPROBE",
      category: "speech",
      stage: "speech_alignment",
      retryable: false,
      message: `Audio asset '${asset.id}' lacks positive probed durationMs required for alignment validation.`,
    });
  }

  const providerKey = input.provider.capabilities.providerId;
  const providerCacheIdentity = input.provider.getCacheIdentity?.() ?? null;
  const { scriptHash, alignmentInputHash } = computeSpeechAlignmentInputHash({
    audioAssetSha256: asset.sha256,
    scriptSections: input.scriptSections,
    language: input.language,
    providerId: providerKey,
    providerKind: input.provider.capabilities.providerKind,
    providerCacheIdentity,
    glossary: input.glossary,
    pauseThresholdMs: input.pauseThresholdMs,
    lowConfidenceThreshold: input.lowConfidenceThreshold,
    lowMeanConfidenceThreshold: input.lowMeanConfidenceThreshold,
  });

  if (input.useCache !== false) {
    const cached = input.timelineRepo.getSpeechAlignmentByInputHash(alignmentInputHash);
    if (cached) {
      const parsed = SpeechAlignmentV1Schema.parse(JSON.parse(cached.alignmentJson));
      return { record: cached, alignment: parsed, cacheHit: true };
    }
  }

  const referenceText = input.scriptSections.map((s) => s.text.trim()).join("\n");
  const recognition = await input.provider.recognize({
    audioPath: filePath,
    audioDurationMs: asset.durationMs,
    language: input.language,
    referenceText,
    abortSignal: input.abortSignal,
  });

  // Ensure alignmentInputHash also reflects any runtime-only timingSourceHash if not pre-supplied in getCacheIdentity
  const finalAlignmentInputHash =
    providerCacheIdentity || !recognition.timingSourceHash
      ? alignmentInputHash
      : computeSpeechAlignmentInputHash({
          audioAssetSha256: asset.sha256,
          scriptSections: input.scriptSections,
          language: input.language,
          providerId: providerKey,
          providerKind: recognition.providerKind,
          providerCacheIdentity: { timingSourceHash: recognition.timingSourceHash },
          glossary: input.glossary,
          pauseThresholdMs: input.pauseThresholdMs,
          lowConfidenceThreshold: input.lowConfidenceThreshold,
          lowMeanConfidenceThreshold: input.lowMeanConfidenceThreshold,
        }).alignmentInputHash;

  const alignment = alignNarrationToSpeech({
    audioAssetSha256: asset.sha256,
    audioDurationMs: asset.durationMs,
    language: input.language,
    scriptSections: input.scriptSections,
    recognition,
    glossary: input.glossary,
    pauseThresholdMs: input.pauseThresholdMs,
    lowConfidenceThreshold: input.lowConfidenceThreshold,
    lowMeanConfidenceThreshold: input.lowMeanConfidenceThreshold,
    alignmentInputHash: finalAlignmentInputHash,
  });

  const existingSameHash = input.timelineRepo.getSpeechAlignmentByInputHash(finalAlignmentInputHash);
  const record =
    existingSameHash ??
    input.timelineRepo.saveSpeechAlignment({
      audioAssetId: asset.id,
      scriptHash,
      providerKind: providerKey,
      language: input.language,
      alignmentJson: JSON.stringify(alignment),
      wordCount: alignment.quality.scriptWordCount,
      meanConfidence: alignment.quality.meanConfidence,
      alignmentInputHash: finalAlignmentInputHash,
    });

  return { record, alignment, cacheHit: false };
}
