import { z } from "zod";
import {
  CaptionStyleExtendedConfigSchema,
  MotionPresetIdSchema,
  PlatformTechnicalSpecSchema,
  RenderBrandOverlayConfigSchema,
} from "./brand-kit.v1.js";
import { IntervalMsSchema } from "./intelligence.v1.js";
import {
  AttestationStatusSchema,
  LanguageSchema,
  NonEmptyStringSchema,
  RunModeSchema,
  SafeMetadataRecordSchema,
  SegmentModeSchema,
  Sha256HexSchema,
} from "./common.js";

/**
 * Normalized Internal Authoring Contract (`EngineProjectSpecV1`, Stage 1.2).
 *
 * Mirrors docs/stage-1/architecture-and-contract-design.md (Section 4.3).
 * Decouples Reel Engine compilation from Creator OS domain models and supports
 * both normalized Creator OS handoffs and standalone engine projects.
 */

const ResolvedAssetSchema = z.strictObject({
  engineAssetId: NonEmptyStringSchema,
  sha256: Sha256HexSchema,
  kind: z.enum(["audio", "video", "image", "subtitle", "timing_json", "document"]),
  mimeType: NonEmptyStringSchema,
  durationMs: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  sampleRateHz: z.number().int().positive().optional(),
  channels: z.number().int().positive().optional(),
  hasAudio: z.boolean().optional(),
});

const TimingAnchorSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("phrase_range"),
    startSectionKey: NonEmptyStringSchema,
    endSectionKey: NonEmptyStringSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("explicit_ms"),
    durationMs: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal("fill_remaining"),
  }),
]);

const SfxAnchorSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("scene_start"),
    directiveId: NonEmptyStringSchema,
    offsetMs: z.number().int(),
  }),
  z.strictObject({
    kind: z.literal("word_match"),
    phrase: NonEmptyStringSchema,
    offsetMs: z.number().int(),
  }),
  z.strictObject({
    kind: z.literal("absolute_ms"),
    timelineMs: z.number().int().nonnegative(),
  }),
]);

export const Stage5ProcessingConfigSchema = z.strictObject({
  silenceCompression: z
    .strictObject({
      enabled: z.boolean(),
      minRemovableSilenceMs: z.number().int().positive().optional(),
      targetCompressedGapMs: z.number().int().nonnegative().optional(),
      wordEdgePaddingMs: z.number().int().nonnegative().optional(),
      phrasePausePolicy: z
        .enum(["cap_intra_phrase", "preserve_intra_phrase", "allow_all"])
        .optional(),
      maxIntraPhrasePauseMs: z.number().int().positive().optional(),
      protectedIntervalsMs: z.array(IntervalMsSchema).optional(),
    })
    .optional(),
  audioEnhancement: z
    .strictObject({
      enabled: z.boolean(),
      preset: z.enum(["clean_voice", "broadcast_warm", "light_denoise"]).optional(),
    })
    .optional(),
  beatAlignment: z
    .strictObject({
      enabled: z.boolean(),
      audioAssetId: NonEmptyStringSchema.optional(),
      maxSnapDeltaMs: z.number().int().positive().optional(),
      minSceneFrames: z.number().int().positive().optional(),
      minConfidence: z.number().finite().min(0).max(1).optional(),
      respectSpeechPhrases: z.boolean().optional(),
    })
    .optional(),
  reframing: z
    .strictObject({
      enabled: z.boolean(),
      preferredFitMode: z.enum(["auto", "cover", "contain"]).optional(),
      safeAreaProtected: z.boolean().optional(),
      focalOverridePct: z
        .strictObject({
          xPct: z.number().finite().min(0).max(100),
          yPct: z.number().finite().min(0).max(100),
        })
        .nullable()
        .optional(),
      sourceAlreadyAutoOriented: z.boolean().optional(),
    })
    .optional(),
  preRenderQc: z
    .strictObject({
      enforce: z.boolean().optional(),
      allowCreativeBlackOrFreeze: z.boolean().optional(),
      allowIntentionalLetterbox: z.boolean().optional(),
      allowAssetRepetition: z.boolean().optional(),
    })
    .optional(),
  platformPresetKey: PlatformTechnicalSpecSchema.shape.platformKey,
  brandKitId: NonEmptyStringSchema.optional(),
  brandKitVersion: z.number().int().positive().optional(),
  brandOverlay: RenderBrandOverlayConfigSchema.optional(),
  captionStyleExtended: CaptionStyleExtendedConfigSchema.optional(),
  defaultMotionPreset: MotionPresetIdSchema.optional(),
});
export type Stage5ProcessingConfig = z.infer<typeof Stage5ProcessingConfigSchema>;

export const EngineProjectSpecV1Schema = z
  .strictObject({
    schemaVersion: z.literal("engine-project-spec.v1"),
    projectId: NonEmptyStringSchema,
    runMode: RunModeSchema,
    origin: z.strictObject({
      kind: z.enum(["creator_os_handoff", "standalone_spec"]),
      handoffId: NonEmptyStringSchema.optional(),
      contentItemId: NonEmptyStringSchema.optional(),
      scriptVersionId: NonEmptyStringSchema.optional(),
      productionPlanId: NonEmptyStringSchema.optional(),
      approvalRecordId: NonEmptyStringSchema.nullable().optional(),
      approvalMaterialFingerprint: NonEmptyStringSchema.nullable().optional(),
      attestationStatus: AttestationStatusSchema,
    }),

    output: z.strictObject({
      productionProfileId: NonEmptyStringSchema,
      stylePackId: NonEmptyStringSchema,
      language: LanguageSchema,
    }),

    resolvedAssets: z.record(z.string(), ResolvedAssetSchema),

    narration: z
      .strictObject({
        mode: z.enum([
          "audio_with_asr",
          "audio_with_external_timing",
          "generated_tts",
          "no_narration",
        ]),
        audioAssetId: NonEmptyStringSchema.nullable(),
        externalTimingAssetId: NonEmptyStringSchema.nullable(),
        trimStartMs: z.number().int().nonnegative(),
        trimEndMs: z.number().int().positive().nullable(),
        scriptSections: z.array(
          z.strictObject({
            sectionKey: NonEmptyStringSchema,
            sectionType: NonEmptyStringSchema,
            text: z.string(),
          })
        ),
      })
      .superRefine((narration, ctx) => {
        if (narration.trimEndMs !== null && narration.trimEndMs <= narration.trimStartMs) {
          ctx.addIssue({
            code: "custom",
            path: ["trimEndMs"],
            message: "narration.trimEndMs must be greater than narration.trimStartMs.",
          });
        }
        if (
          (narration.mode === "audio_with_asr" || narration.mode === "generated_tts") &&
          !narration.audioAssetId
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["audioAssetId"],
            message: `${narration.mode} requires narration.audioAssetId.`,
          });
        }
        if (
          narration.mode === "audio_with_external_timing" &&
          !narration.externalTimingAssetId
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["externalTimingAssetId"],
            message: "audio_with_external_timing requires narration.externalTimingAssetId.",
          });
        }
      }),

    segments: z.array(
      z.strictObject({
        segmentId: NonEmptyStringSchema,
        order: z.number().int().nonnegative(),
        mode: SegmentModeSchema,
        scriptSectionKey: NonEmptyStringSchema.nullable(),
        narrationText: z.string().nullable(),
        visualDirection: z.string().nullable(),
        onScreenText: z.string().nullable(),
        estimatedDurationMs: z.number().int().positive().nullable(),
        assetRefs: z.array(
          z.strictObject({
            engineAssetId: NonEmptyStringSchema,
            role: NonEmptyStringSchema,
          })
        ),
      })
    ),

    sceneDirectives: z
      .array(
        z.strictObject({
          directiveId: NonEmptyStringSchema,
          sourceSegmentIds: z.array(NonEmptyStringSchema).min(1),
          sceneType: NonEmptyStringSchema,
          timingAnchor: TimingAnchorSchema,
          transitionAfter: z
            .strictObject({
              type: z.enum(["cut", "fade", "slide"]),
              durationMs: z.number().int().nonnegative(),
            })
            .nullable(),
          props: SafeMetadataRecordSchema,
        })
      )
      .min(1),

    audioMix: z.strictObject({
      bgm: z
        .strictObject({
          engineAssetId: NonEmptyStringSchema,
          gainDb: z.number().finite(),
          fadeInMs: z.number().int().nonnegative(),
          fadeOutMs: z.number().int().nonnegative(),
          ducking: z.strictObject({
            enabled: z.boolean(),
            duckGainDb: z.number().finite().max(0),
            thresholdDb: z.number().finite().max(0),
            attackMs: z.number().int().nonnegative(),
            releaseMs: z.number().int().nonnegative(),
          }),
        })
        .nullable(),
      sfx: z.array(
        z.strictObject({
          id: NonEmptyStringSchema,
          engineAssetId: NonEmptyStringSchema,
          anchor: SfxAnchorSchema,
          gainDb: z.number().finite(),
        })
      ),
    }),

    captions: z.strictObject({
      enabled: z.boolean(),
      mode: z.enum(["word_highlight", "phrase_block", "off"]),
      maxWordsPerLine: z.number().int().positive(),
      maxLinesPerCue: z.number().int().positive(),
    }),

    stage5Processing: Stage5ProcessingConfigSchema.optional(),
  })
  .superRefine((spec, ctx) => {
    if (spec.runMode === "draft_preview" && spec.origin.attestationStatus === "verified") {
      ctx.addIssue({
        code: "custom",
        path: ["origin", "attestationStatus"],
        message: "draft_preview runs cannot carry 'verified' production attestation status.",
      });
    }

    if (
      spec.origin.kind === "standalone_spec" &&
      spec.origin.attestationStatus !== "standalone_local" &&
      spec.origin.attestationStatus !== "not_applicable_draft"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["origin", "attestationStatus"],
        message:
          "standalone_spec projects must use 'standalone_local' or 'not_applicable_draft' attestationStatus.",
      });
    }
  });
export type EngineProjectSpecV1 = z.infer<typeof EngineProjectSpecV1Schema>;
