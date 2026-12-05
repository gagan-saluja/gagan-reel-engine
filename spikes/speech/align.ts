export interface RecognizedWord {
  text: string;
  startSec: number;
  endSec: number;
  confidence?: number | null;
}

export interface AlignedWord {
  scriptIndex: number | null;
  recognizedIndex: number | null;
  displayWord: string;
  recognizedWord: string | null;
  startSec: number | null;
  endSec: number | null;
  confidence: number | null;
  matchKind: "exact" | "fuzzy" | "glossary" | "unmatched_spoken" | "omitted_script";
  timingProvenance: "asr_word" | "unaligned";
}

export interface AlignedPhrase {
  phraseIndex: number;
  text: string;
  startSec: number | null;
  endSec: number | null;
  anchoredWordCount: number;
  totalScriptWordCount: number;
  coverageRatio: number;
  warnings: string[];
}

export interface SpeechPause {
  afterWordIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface AlignmentWarning {
  code:
    | "OMITTED_SCRIPT_WORD"
    | "EXTRA_SPOKEN_WORD"
    | "REPEATED_SPOKEN_WORD"
    | "LOW_CONFIDENCE_WORD"
    | "GLOSSARY_CORRECTION"
    | "FUZZY_SPELLING_MATCH"
    | "UNANCHORED_PHRASE";
  message: string;
  scriptIndex?: number;
  recognizedIndex?: number;
}

export interface ScriptAlignmentResult {
  language: string | null;
  detectedLanguage: string | null;
  audioDurationSec: number;
  originalRecognizedText: string;
  alignedText: string;
  words: AlignedWord[];
  phrases: AlignedPhrase[];
  pauses: SpeechPause[];
  warnings: AlignmentWarning[];
  quality: {
    scriptWordCount: number;
    recognizedWordCount: number;
    exactMatches: number;
    fuzzyOrGlossaryMatches: number;
    omittedScriptWords: number;
    extraSpokenWords: number;
    scriptCoverageRatio: number;
    meanConfidence: number | null;
    method: "script_guided_dp_alignment";
  };
}

interface ScriptToken {
  raw: string;
  norm: string;
  phraseIndex: number;
}

/** Unicode-aware normalization keeping Latin, digits, and Devanagari characters. */
export function normalizeToken(raw: string): string {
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
  const maxLen = Math.max(a.length, b.length);
  return 1 - levenshtein(a, b) / maxLen;
}

function splitScriptPhrases(script: string): string[] {
  return script
    .normalize("NFC")
    .split(/(?<=[.!?।?!\n])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function tokenizeScript(script: string): { phrases: string[]; tokens: ScriptToken[] } {
  const phrases = splitScriptPhrases(script);
  const tokens: ScriptToken[] = [];
  phrases.forEach((phrase, phraseIndex) => {
    const rawParts = phrase.split(/\s+/u).filter(Boolean);
    for (const raw of rawParts) {
      const norm = normalizeToken(raw);
      if (!norm) continue;
      tokens.push({ raw, norm, phraseIndex });
    }
  });
  return { phrases, tokens };
}

export function alignScriptToWords(params: {
  audioDurationSec: number;
  referenceScript: string;
  recognizedWords: RecognizedWord[];
  detectedLanguage?: string | null;
  suppliedLanguage?: string | null;
  glossary?: string[];
  pauseThresholdSec?: number;
  lowConfidenceThreshold?: number;
}): ScriptAlignmentResult {
  const pauseThresholdSec = params.pauseThresholdSec ?? 0.3;
  const lowConfThreshold = params.lowConfidenceThreshold ?? 0.45;
  const { phrases: phraseTexts, tokens: scriptTokens } = tokenizeScript(params.referenceScript);
  const recTokens = params.recognizedWords.map((w) => ({
    ...w,
    raw: w.text.trim(),
    norm: normalizeToken(w.text),
  }));

  const glossaryNormSet = new Set(
    (params.glossary ?? []).flatMap((g) => g.split(/\s+/u).map((t) => normalizeToken(t)).filter(Boolean))
  );

  // Detect pauses between consecutive recognized spoken words
  const pauses: SpeechPause[] = [];
  for (let i = 0; i < recTokens.length - 1; i++) {
    const gap = recTokens[i + 1]!.startSec - recTokens[i]!.endSec;
    if (gap > pauseThresholdSec) {
      pauses.push({
        afterWordIndex: i,
        startSec: Number(recTokens[i]!.endSec.toFixed(3)),
        endSec: Number(recTokens[i + 1]!.startSec.toFixed(3)),
        durationSec: Number(gap.toFixed(3)),
      });
    }
  }

  // Dynamic programming alignment (Needleman-Wunsch minimizing edit cost)
  const n = scriptTokens.length;
  const m = recTokens.length;
  const GAP_SCRIPT = 1.0; // omitted script word
  const GAP_REC = 1.0; // extra spoken word

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const bt: Uint8Array[] = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
  // bt: 1 = diag (match/sub), 2 = up (omit script), 3 = left (extra spoken)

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
      const sim = tokenSimilarity(sNorm, rNorm);
      // Exact = 0; close spelling/glossary = small cost; unrelated = 1.35 (prefer split unless forced)
      const subCost = sNorm === rNorm ? 0 : sim >= 0.55 ? 1 - sim : 1.35;

      const diag = dp[i - 1]![j - 1]! + subCost;
      const up = dp[i - 1]![j]! + GAP_SCRIPT;
      const left = dp[i]![j - 1]! + GAP_REC;

      if (diag <= up && diag <= left) {
        dp[i]![j] = diag;
        bt[i]![j] = 1;
      } else if (up <= left) {
        dp[i]![j] = up;
        bt[i]![j] = 2;
      } else {
        dp[i]![j] = left;
        bt[i]![j] = 3;
      }
    }
  }

  // Backtrack
  const ops: Array<{ op: "diag" | "omit" | "extra"; i?: number; j?: number }> = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const dir = bt[i]![j]!;
    if (dir === 1 && i > 0 && j > 0) {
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

  const words: AlignedWord[] = [];
  const warnings: AlignmentWarning[] = [];
  let exactMatches = 0;
  let fuzzyOrGlossaryMatches = 0;
  let omittedScriptWords = 0;
  let extraSpokenWords = 0;
  const confidences: number[] = [];

  for (const step of ops) {
    if (step.op === "diag" && step.i !== undefined && step.j !== undefined) {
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
          message: `Script token "${st.raw}" aligned to recognized "${rt.raw}" (${rt.startSec.toFixed(2)}s–${rt.endSec.toFixed(2)}s)`,
          scriptIndex: step.i,
          recognizedIndex: step.j,
        });
      }

      const conf = rt.confidence ?? null;
      if (conf !== null) {
        confidences.push(conf);
        if (conf < lowConfThreshold) {
          warnings.push({
            code: "LOW_CONFIDENCE_WORD",
            message: `Low confidence (${conf.toFixed(2)}) for "${st.raw}" at ${rt.startSec.toFixed(2)}s`,
            scriptIndex: step.i,
            recognizedIndex: step.j,
          });
        }
      }

      words.push({
        scriptIndex: step.i,
        recognizedIndex: step.j,
        displayWord: st.raw,
        recognizedWord: rt.raw,
        startSec: rt.startSec,
        endSec: rt.endSec,
        confidence: conf,
        matchKind,
        timingProvenance: "asr_word",
      });
    } else if (step.op === "omit" && step.i !== undefined) {
      const st = scriptTokens[step.i]!;
      omittedScriptWords++;
      warnings.push({
        code: "OMITTED_SCRIPT_WORD",
        message: `Script word "${st.raw}" was not matched in recognized audio (no timestamp invented).`,
        scriptIndex: step.i,
      });
      words.push({
        scriptIndex: step.i,
        recognizedIndex: null,
        displayWord: st.raw,
        recognizedWord: null,
        startSec: null,
        endSec: null,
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
          ? `Repeated spoken word "${rt.raw}" at ${rt.startSec.toFixed(2)}s–${rt.endSec.toFixed(2)}s`
          : `Unmatched spoken word "${rt.raw}" at ${rt.startSec.toFixed(2)}s–${rt.endSec.toFixed(2)}s`,
        recognizedIndex: step.j,
      });
      words.push({
        scriptIndex: null,
        recognizedIndex: step.j,
        displayWord: rt.raw,
        recognizedWord: rt.raw,
        startSec: rt.startSec,
        endSec: rt.endSec,
        confidence: rt.confidence ?? null,
        matchKind: "unmatched_spoken",
        timingProvenance: "asr_word",
      });
    }
  }

  // Build phrase-level timestamps strictly from anchored ASR words in each phrase
  const phrases: AlignedPhrase[] = phraseTexts.map((text, phraseIndex) => {
    const phraseScriptIndices = new Set(
      scriptTokens.map((t, idx) => (t.phraseIndex === phraseIndex ? idx : -1)).filter((x) => x >= 0)
    );
    const matchedWords = words.filter(
      (w) => w.scriptIndex !== null && phraseScriptIndices.has(w.scriptIndex) && w.timingProvenance === "asr_word"
    );
    const totalScriptWordCount = phraseScriptIndices.size;
    const anchoredWordCount = matchedWords.length;
    const phraseWarnings: string[] = [];

    let startSec: number | null = null;
    let endSec: number | null = null;
    if (matchedWords.length > 0) {
      startSec = matchedWords[0]!.startSec;
      endSec = matchedWords[matchedWords.length - 1]!.endSec;
    } else {
      phraseWarnings.push("No words in this phrase matched spoken audio.");
      warnings.push({
        code: "UNANCHORED_PHRASE",
        message: `Phrase #${phraseIndex + 1} has no anchored audio timestamps.`,
      });
    }
    if (anchoredWordCount < totalScriptWordCount) {
      phraseWarnings.push(`${totalScriptWordCount - anchoredWordCount} script word(s) unaligned in phrase.`);
    }

    return {
      phraseIndex,
      text,
      startSec,
      endSec,
      anchoredWordCount,
      totalScriptWordCount,
      coverageRatio: totalScriptWordCount > 0 ? Number((anchoredWordCount / totalScriptWordCount).toFixed(3)) : 0,
      warnings: phraseWarnings,
    };
  });

  const meanConfidence =
    confidences.length > 0
      ? Number((confidences.reduce((a, b) => a + b, 0) / confidences.length).toFixed(3))
      : null;

  return {
    language: params.suppliedLanguage ?? params.detectedLanguage ?? null,
    detectedLanguage: params.detectedLanguage ?? null,
    audioDurationSec: params.audioDurationSec,
    originalRecognizedText: recTokens.map((r) => r.raw).join(" "),
    alignedText: words
      .filter((w) => w.matchKind !== "unmatched_spoken")
      .map((w) => w.displayWord)
      .join(" "),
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
      scriptCoverageRatio:
        scriptTokens.length > 0
          ? Number(((exactMatches + fuzzyOrGlossaryMatches) / scriptTokens.length).toFixed(3))
          : 0,
      meanConfidence,
      method: "script_guided_dp_alignment",
    },
  };
}
