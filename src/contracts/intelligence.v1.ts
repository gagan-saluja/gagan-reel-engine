import { z } from "zod";
import {
  IsoDatetimeSchema,
  NonEmptyStringSchema,
  Sha256HexSchema,
} from "./common.js";

/**
 * Versioned Intelligence, Media Analysis, Reframing, Asset Matching,
 * Silence-Trimming & Beat Contracts (`Stage 5`).
 */

export const ProviderAvailabilityStatusSchema = z.enum([
  "fully_available_local",
  "optional_provider_configured",
  "reduced_capability",
  "unavailable",
]);
export type ProviderAvailabilityStatus = z.infer<typeof ProviderAvailabilityStatusSchema>;

export const ProviderCapabilityEntrySchema = z.strictObject({
  domain: z.enum([
    "media_analysis",
    "reframing_focus",
    "asset_matching",
    "audio_enhancement",
    "beat_tempo",
    "speech_recognition",
    "speech_generation",
  ]),
  providerId: NonEmptyStringSchema,
  implementationKind: z.enum([
    "deterministic_local",
    "local_model",
    "injected",
    "external_adapter",
    "fallback_only",
  ]),
  status: ProviderAvailabilityStatusSchema,
  integrationMode: z
    .enum([
      "default_pipeline",
      "opt_in_pipeline",
      "advisory_only",
      "standalone_helper",
    ])
    .optional(),
  defaultEnabledInRender: z.boolean().optional(),
  version: NonEmptyStringSchema,
  supportsCpuOnly: z.boolean(),
  deterministic: z.boolean(),
  notes: z.string(),
});
export type ProviderCapabilityEntry = z.infer<typeof ProviderCapabilityEntrySchema>;

export const IntervalMsSchema = z
  .strictObject({
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
  })
  .superRefine((iv, ctx) => {
    if (iv.endMs <= iv.startMs) {
      ctx.addIssue({
        code: "custom",
        path: ["endMs"],
        message: "Interval endMs must be strictly greater than startMs.",
      });
    }
  });
export type IntervalMs = z.infer<typeof IntervalMsSchema>;

export const TargetAspectRatioSchema = z.enum(["9:16", "4:5", "1:1", "16:9"]);
export type TargetAspectRatio = z.infer<typeof TargetAspectRatioSchema>;

export const MediaAnalysisV1Schema = z.strictObject({
  schemaVersion: z.literal("media-analysis.v1"),
  analyzerVersion: NonEmptyStringSchema,
  providerId: NonEmptyStringSchema,
  assetId: NonEmptyStringSchema,
  assetSha256: Sha256HexSchema,
  mediaKind: z.enum(["video", "audio", "image"]),
  analyzedAt: IsoDatetimeSchema,
  configHash: Sha256HexSchema,
  durationMs: z.number().int().nonnegative().nullable(),
  visual: z
    .strictObject({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      displayWidth: z.number().int().positive(),
      displayHeight: z.number().int().positive(),
      rotationDeg: z.number().finite(),
      aspectRatio: z.number().finite().positive(),
      fps: z.number().finite().nonnegative().nullable(),
      shotBoundariesMs: z.array(z.number().int().nonnegative()),
      shotDurationsMs: z.array(z.number().int().nonnegative()),
      blackIntervalsMs: z.array(IntervalMsSchema),
      freezeIntervalsMs: z.array(IntervalMsSchema),
      cropBoxSuggestion: z
        .strictObject({
          x: z.number().int().nonnegative(),
          y: z.number().int().nonnegative(),
          width: z.number().int().positive(),
          height: z.number().int().positive(),
          hasLetterboxing: z.boolean(),
        })
        .nullable(),
      meanLuma: z.number().finite().nullable(),
      focalZonePct: z.strictObject({
        xPct: z.number().finite().min(0).max(100),
        yPct: z.number().finite().min(0).max(100),
        method: z.enum(["center_fallback", "ffmpeg_crop_saliency", "provider_subject"]),
      }),
    })
    .nullable(),
  audio: z
    .strictObject({
      sampleRateHz: z.number().int().positive(),
      channels: z.number().int().positive(),
      integratedLufs: z.number().finite(),
      truePeakDbtp: z.number().finite(),
      peakLevelDb: z.number().finite(),
      rmsLevelDb: z.number().finite(),
      noiseFloorDb: z.number().finite().nullable(),
      clippingDetected: z.boolean(),
      unexpectedlySilent: z.boolean(),
      silenceIntervalsMs: z.array(IntervalMsSchema),
      speechActivityIntervalsMs: z.array(IntervalMsSchema),
      silenceRatio: z.number().finite().min(0).max(1),
    })
    .nullable(),
  suitability: z.strictObject({
    suitableForProduction: z.boolean(),
    warnings: z.array(
      z.strictObject({
        code: NonEmptyStringSchema,
        severity: z.enum(["warning", "error", "info"]),
        message: z.string(),
      })
    ),
  }),
});
export type MediaAnalysisV1 = z.infer<typeof MediaAnalysisV1Schema>;

export const SubjectTrackKeyframeSchema = z.strictObject({
  timeMs: z.number().int().nonnegative(),
  centerXPct: z.number().finite().min(0).max(100),
  centerYPct: z.number().finite().min(0).max(100),
  confidence: z.number().finite().min(0).max(1),
});
export type SubjectTrackKeyframe = z.infer<typeof SubjectTrackKeyframeSchema>;

export const ReframePlanV1Schema = z.strictObject({
  schemaVersion: z.literal("reframe-plan.v1"),
  providerId: NonEmptyStringSchema,
  assetId: NonEmptyStringSchema,
  targetAspectRatio: TargetAspectRatioSchema,
  targetWidth: z.number().int().positive(),
  targetHeight: z.number().int().positive(),
  sourceWidth: z.number().int().positive(),
  sourceHeight: z.number().int().positive(),
  rotationAppliedDeg: z.number().finite(),
  cssRotationDeg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
  strategy: z.enum([
    "subject_tracking_keyframes",
    "saliency_focal_crop",
    "manual_focal_override",
    "safe_contain_letterbox",
    "deterministic_center_crop",
  ]),
  hasActiveSubjectTracking: z.boolean(),
  fitMode: z.enum(["cover", "contain"]),
  objectPositionPct: z.strictObject({
    x: z.number().finite().min(0).max(100),
    y: z.number().finite().min(0).max(100),
  }),
  safeAreaProtected: z.boolean(),
  keyframes: z.array(SubjectTrackKeyframeSchema),
  notes: z.string(),
});
export type ReframePlanV1 = z.infer<typeof ReframePlanV1Schema>;

export const AssetMatchRecommendationSchema = z.strictObject({
  sceneId: NonEmptyStringSchema,
  segmentIds: z.array(NonEmptyStringSchema),
  recommendedAssetId: NonEmptyStringSchema.nullable(),
  score: z.number().finite().min(0).max(1),
  confidence: z.enum(["high", "medium", "low", "none"]),
  reasons: z.array(z.string()),
  alternatives: z.array(
    z.strictObject({
      assetId: NonEmptyStringSchema,
      score: z.number().finite().min(0).max(1),
      reason: z.string(),
    })
  ),
  coverageStatus: z.enum(["matched", "reused_warning", "weak_coverage", "missing"]),
  placeholderSuggestion: z.string().nullable(),
});
export type AssetMatchRecommendation = z.infer<typeof AssetMatchRecommendationSchema>;

export const AssetMatchPlanV1Schema = z.strictObject({
  schemaVersion: z.literal("asset-match-plan.v1"),
  providerId: NonEmptyStringSchema,
  providerKind: z.enum(["deterministic_rule", "pluggable_semantic"]),
  recommendations: z.array(AssetMatchRecommendationSchema),
  warnings: z.array(z.string()),
});
export type AssetMatchPlanV1 = z.infer<typeof AssetMatchPlanV1Schema>;

export const SpeechTrimKeepRegionSchema = z.strictObject({
  sourceStartMs: z.number().int().nonnegative(),
  sourceEndMs: z.number().int().positive(),
  outputStartMs: z.number().int().nonnegative(),
  outputEndMs: z.number().int().positive(),
  preservedReason: z.enum(["speech", "cadence_pad", "protected_beat"]),
});
export type SpeechTrimKeepRegion = z.infer<typeof SpeechTrimKeepRegionSchema>;

export const SpeechTrimPlanV1Schema = z.strictObject({
  schemaVersion: z.literal("speech-trim-plan.v1"),
  originalDurationMs: z.number().int().nonnegative(),
  trimmedDurationMs: z.number().int().nonnegative(),
  removedSilenceMs: z.number().int().nonnegative(),
  keepRegions: z.array(SpeechTrimKeepRegionSchema),
  removedIntervals: z.array(
    z.strictObject({
      sourceStartMs: z.number().int().nonnegative(),
      sourceEndMs: z.number().int().positive(),
      compressedToGapMs: z.number().int().nonnegative(),
    })
  ),
  preservedPauseCount: z.number().int().nonnegative(),
});
export type SpeechTrimPlanV1 = z.infer<typeof SpeechTrimPlanV1Schema>;

export const BeatAnalysisV1Schema = z.strictObject({
  schemaVersion: z.literal("beat-analysis.v1"),
  providerId: NonEmptyStringSchema,
  assetSha256: Sha256HexSchema,
  durationMs: z.number().int().nonnegative(),
  estimatedBpm: z.number().finite().nonnegative().nullable(),
  confidence: z.number().finite().min(0).max(1),
  tempoStability: z.enum(["steady", "variable", "uncertain"]).optional(),
  bpmRange: z
    .strictObject({
      minBpm: z.number().finite().positive(),
      maxBpm: z.number().finite().positive(),
    })
    .nullable()
    .optional(),
  analysisNotes: z.string().optional(),
  beatsMs: z.array(z.number().int().nonnegative()),
  beatsSample48k: z.array(z.number().int().nonnegative()),
});
export type BeatAnalysisV1 = z.infer<typeof BeatAnalysisV1Schema>;
