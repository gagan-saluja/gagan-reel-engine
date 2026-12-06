import { z } from "zod";
import {
  LanguageSchema,
  NonEmptyStringSchema,
  Sha256HexSchema,
} from "./common.js";

/**
 * Versioned Speech, Narration & Alignment Contracts (Stage 2).
 */

export const SpeechProviderCapabilitiesSchema = z.strictObject({
  providerId: NonEmptyStringSchema,
  providerKind: z.enum([
    "faster_whisper_worker",
    "external_srt",
    "external_vtt",
    "external_json",
    "generated_precomputed",
    "injected_mock",
  ]),
  wordTimestamps: z.boolean(),
  segmentTimestamps: z.boolean(),
  confidenceScores: z.boolean(),
  languageDetection: z.boolean(),
  supportedLanguages: z.array(LanguageSchema).min(1),
});
export type SpeechProviderCapabilities = z.infer<typeof SpeechProviderCapabilitiesSchema>;

export const RecognizedSpeechWordSchema = z
  .strictObject({
    text: NonEmptyStringSchema,
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().positive(),
    startMs: z.number().int().nonnegative().optional(),
    endMs: z.number().int().positive().optional(),
    confidence: z.number().finite().min(0).max(1).nullable().optional(),
  })
  .superRefine((w, ctx) => {
    if (w.endSec <= w.startSec) {
      ctx.addIssue({
        code: "custom",
        path: ["endSec"],
        message: "Recognized word endSec must be greater than startSec.",
      });
    }
    if (w.startMs !== undefined && w.endMs !== undefined && w.endMs <= w.startMs) {
      ctx.addIssue({
        code: "custom",
        path: ["endMs"],
        message: "Recognized word endMs must be greater than startMs.",
      });
    }
  });
export type RecognizedSpeechWord = z.infer<typeof RecognizedSpeechWordSchema>;

export const RecognizedSpeechSegmentSchema = z
  .strictObject({
    text: z.string().min(1),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().positive(),
    startMs: z.number().int().nonnegative().optional(),
    endMs: z.number().int().positive().optional(),
    confidence: z.number().finite().min(0).max(1).nullable().optional(),
  })
  .superRefine((seg, ctx) => {
    if (seg.endSec <= seg.startSec) {
      ctx.addIssue({
        code: "custom",
        path: ["endSec"],
        message: "Recognized segment endSec must be greater than startSec.",
      });
    }
    if (seg.startMs !== undefined && seg.endMs !== undefined && seg.endMs <= seg.startMs) {
      ctx.addIssue({
        code: "custom",
        path: ["endMs"],
        message: "Recognized segment endMs must be greater than startMs.",
      });
    }
  });
export type RecognizedSpeechSegment = z.infer<typeof RecognizedSpeechSegmentSchema>;

export const SpeechGenerationRequestSchema = z.strictObject({
  text: NonEmptyStringSchema,
  language: LanguageSchema,
  speakerType: z.enum(["human", "authorized_clone", "ai_tts"]),
  voiceId: NonEmptyStringSchema.optional(),
  speedRatio: z.number().finite().positive().default(1.0),
  outputPath: NonEmptyStringSchema,
});
export type SpeechGenerationRequest = z.infer<typeof SpeechGenerationRequestSchema>;

export const SpeechGenerationResultSchema = z.strictObject({
  audioPath: NonEmptyStringSchema,
  durationMs: z.number().int().positive(),
  sampleRateHz: z.number().int().positive(),
  channels: z.number().int().positive(),
  providerId: NonEmptyStringSchema,
  modelId: NonEmptyStringSchema.optional(),
  precomputedWords: z.array(RecognizedSpeechWordSchema).optional(),
});
export type SpeechGenerationResult = z.infer<typeof SpeechGenerationResultSchema>;

export const AlignedSpeechWordSchema = z.strictObject({
  scriptIndex: z.number().int().nonnegative().nullable(),
  recognizedIndex: z.number().int().nonnegative().nullable(),
  sectionKey: NonEmptyStringSchema.nullable(),
  displayWord: NonEmptyStringSchema,
  normalizedWord: z.string(),
  recognizedWord: z.string().nullable(),
  startSec: z.number().finite().nonnegative().nullable(),
  endSec: z.number().finite().positive().nullable(),
  startMs: z.number().int().nonnegative().nullable(),
  endMs: z.number().int().positive().nullable(),
  confidence: z.number().finite().min(0).max(1).nullable(),
  matchKind: z.enum(["exact", "fuzzy", "glossary", "unmatched_spoken", "omitted_script"]),
  timingProvenance: z.enum([
    "asr_word",
    "external_word",
    "generated_word",
    "external_cue",
    "unaligned",
  ]),
});
export type AlignedSpeechWord = z.infer<typeof AlignedSpeechWordSchema>;

export const AlignedSpeechPhraseSchema = z.strictObject({
  phraseIndex: z.number().int().nonnegative(),
  sectionKey: NonEmptyStringSchema.nullable(),
  text: NonEmptyStringSchema,
  startSec: z.number().finite().nonnegative().nullable(),
  endSec: z.number().finite().positive().nullable(),
  startMs: z.number().int().nonnegative().nullable(),
  endMs: z.number().int().positive().nullable(),
  anchoredWordCount: z.number().int().nonnegative(),
  totalScriptWordCount: z.number().int().nonnegative(),
  coverageRatio: z.number().finite().min(0).max(1),
  timingProvenance: z.enum([
    "asr_word",
    "external_word",
    "generated_word",
    "external_cue",
    "unaligned",
  ]),
  warnings: z.array(z.string()),
});
export type AlignedSpeechPhrase = z.infer<typeof AlignedSpeechPhraseSchema>;

export const SpeechPauseSchema = z.strictObject({
  afterWordIndex: z.number().int().nonnegative(),
  startSec: z.number().finite().nonnegative(),
  endSec: z.number().finite().positive(),
  durationSec: z.number().finite().positive(),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().positive(),
  durationMs: z.number().int().positive(),
});
export type SpeechPause = z.infer<typeof SpeechPauseSchema>;

export const AlignmentWarningSchema = z.strictObject({
  code: z.enum([
    "OMITTED_SCRIPT_WORD",
    "EXTRA_SPOKEN_WORD",
    "REPEATED_SPOKEN_WORD",
    "LOW_CONFIDENCE_WORD",
    "LOW_MEAN_CONFIDENCE",
    "GLOSSARY_CORRECTION",
    "FUZZY_SPELLING_MATCH",
    "UNANCHORED_PHRASE",
    "CUE_ONLY_TIMING_NO_WORD_TIMESTAMPS",
    "CUE_SCRIPT_COUNT_MISMATCH",
    "CUE_CONTENT_MISMATCH",
  ]),
  message: NonEmptyStringSchema,
  scriptIndex: z.number().int().nonnegative().optional(),
  recognizedIndex: z.number().int().nonnegative().optional(),
});
export type AlignmentWarning = z.infer<typeof AlignmentWarningSchema>;

export const SpeechAlignmentV1Schema = z.strictObject({
  schemaVersion: z.literal("speech-alignment.v1"),
  alignerVersion: NonEmptyStringSchema.optional(),
  alignmentInputHash: Sha256HexSchema.optional(),
  audioAssetSha256: Sha256HexSchema,
  scriptHash: Sha256HexSchema,
  language: LanguageSchema,
  detectedLanguage: z.string().nullable(),
  audioDurationMs: z.number().int().positive(),
  provider: z.strictObject({
    providerId: NonEmptyStringSchema,
    providerKind: SpeechProviderCapabilitiesSchema.shape.providerKind,
    modelId: z.string().nullable(),
    computeType: z.string().nullable(),
    capabilities: SpeechProviderCapabilitiesSchema,
    generationSource: z
      .strictObject({
        generationProviderId: NonEmptyStringSchema,
        speakerType: SpeechGenerationRequestSchema.shape.speakerType,
        voiceId: NonEmptyStringSchema.nullable(),
      })
      .optional(),
  }),
  originalRecognizedText: z.string(),
  alignedText: z.string(),
  normalizedText: z.string(),
  words: z.array(AlignedSpeechWordSchema),
  phrases: z.array(AlignedSpeechPhraseSchema),
  pauses: z.array(SpeechPauseSchema),
  warnings: z.array(AlignmentWarningSchema),
  quality: z.strictObject({
    scriptWordCount: z.number().int().nonnegative(),
    recognizedWordCount: z.number().int().nonnegative(),
    exactMatches: z.number().int().nonnegative(),
    fuzzyOrGlossaryMatches: z.number().int().nonnegative(),
    omittedScriptWords: z.number().int().nonnegative(),
    extraSpokenWords: z.number().int().nonnegative(),
    lowConfidenceWords: z.number().int().nonnegative(),
    scriptCoverageRatio: z.number().finite().min(0).max(1),
    meanConfidence: z.number().finite().min(0).max(1).nullable(),
    method: z.enum(["script_guided_dp_alignment", "external_cue_alignment"]),
  }),
  transformProvenance: z
    .strictObject({
      kind: z.literal("silence_compressed"),
      sourceAudioAssetId: NonEmptyStringSchema.optional(),
      sourceAudioAssetSha256: Sha256HexSchema,
      sourceAlignmentInputHash: Sha256HexSchema.optional(),
      sourceDurationMs: z.number().int().positive(),
      transformedAudioAssetId: NonEmptyStringSchema.optional(),
      transformedAudioAssetSha256: Sha256HexSchema.optional(),
      trimPlanHash: Sha256HexSchema,
      trimmedDurationMs: z.number().int().positive(),
      removedSilenceMs: z.number().int().nonnegative(),
      audioProcessorVersion: NonEmptyStringSchema,
    })
    .optional(),
});
export type SpeechAlignmentV1 = z.infer<typeof SpeechAlignmentV1Schema>;
