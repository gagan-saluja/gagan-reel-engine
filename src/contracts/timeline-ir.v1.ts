import { z } from "zod";
import { AUDIO_SAMPLE_RATE_HZ, framesToAudioSamples } from "../core/rational-clock.js";
import {
  CaptionStyleExtendedConfigSchema,
  MotionPresetIdSchema,
  PlatformTechnicalSpecSchema,
  RenderBrandOverlayConfigSchema,
} from "./brand-kit.v1.js";
import {
  NonEmptyStringSchema,
  RationalDurationSchema,
  RationalFrameRateSchema,
  RunModeSchema,
  SafeMetadataRecordSchema,
  Sha256HexSchema,
} from "./common.js";

/**
 * Deterministic Compiled Intermediate Representation (`TimelineIRV1`, Stage 1.2).
 *
 * Mirrors docs/stage-1/architecture-and-contract-design.md (Section 4.4 & Section 8).
 * - Visual scene/caption boundaries use authoritative integer frames [startFrame, endFrame).
 * - Audio clip boundaries use authoritative integer samples at 48 kHz.
 * - Independent of AAC encoder priming/padding.
 */

const TransitionRefSchema = z.strictObject({
  type: z.enum(["cut", "fade", "slide"]),
  durationFrames: z.number().int().nonnegative(),
});

const TimelineSceneSchema = z
  .strictObject({
    sceneId: NonEmptyStringSchema,
    sceneType: NonEmptyStringSchema,
    sourceSegmentIds: z.array(NonEmptyStringSchema).min(1),
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive(),
    durationFrames: z.number().int().positive(),
    props: SafeMetadataRecordSchema,
    transitionIn: TransitionRefSchema.nullable(),
    transitionOut: TransitionRefSchema.nullable(),
  })
  .superRefine((scene, ctx) => {
    if (scene.endFrame <= scene.startFrame) {
      ctx.addIssue({
        code: "custom",
        path: ["endFrame"],
        message: "Scene endFrame must be strictly greater than startFrame ([startFrame, endFrame)).",
      });
    }
    if (scene.durationFrames !== scene.endFrame - scene.startFrame) {
      ctx.addIssue({
        code: "custom",
        path: ["durationFrames"],
        message: "Scene durationFrames must equal endFrame - startFrame.",
      });
    }
  });

const CaptionWordSchema = z
  .strictObject({
    wordIndex: z.number().int().nonnegative(),
    text: z.string(),
    normalized: z.string(),
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive(),
    confidence: z.number().finite().min(0).max(1),
    source: z.enum(["aligned", "interpolated", "external"]),
  })
  .superRefine((w, ctx) => {
    if (w.endFrame <= w.startFrame) {
      ctx.addIssue({
        code: "custom",
        path: ["endFrame"],
        message: "Caption word endFrame must be strictly greater than startFrame.",
      });
    }
  });

const TimelineCaptionSchema = z
  .strictObject({
    cueId: NonEmptyStringSchema,
    sceneId: NonEmptyStringSchema.nullable(),
    text: z.string(),
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive(),
    words: z.array(CaptionWordSchema),
  })
  .superRefine((cue, ctx) => {
    if (cue.endFrame <= cue.startFrame) {
      ctx.addIssue({
        code: "custom",
        path: ["endFrame"],
        message: "Caption cue endFrame must be strictly greater than startFrame.",
      });
    }
  });

const TimelineAudioClipSchema = z
  .strictObject({
    clipId: NonEmptyStringSchema,
    track: z.enum(["narration", "bgm", "sfx", "original_video"]),
    engineAssetId: NonEmptyStringSchema,
    assetSha256: Sha256HexSchema,
    timelineStartSample: z.number().int().nonnegative(),
    timelineEndSample: z.number().int().positive(),
    sourceTrimStartSample: z.number().int().nonnegative(),
    sourceTrimEndSample: z.number().int().positive(),
    anchorFrame: z.number().int().nonnegative(),
    gainDb: z.number().finite(),
    fadeInSamples: z.number().int().nonnegative(),
    fadeOutSamples: z.number().int().nonnegative(),
    duckingTarget: z
      .strictObject({
        sidechainTrack: z.literal("narration"),
        duckGainDb: z.number().finite().max(0),
        thresholdDb: z.number().finite().max(0),
        attackMs: z.number().int().nonnegative(),
        releaseMs: z.number().int().nonnegative(),
      })
      .optional(),
    provenanceSegmentIds: z.array(NonEmptyStringSchema),
  })
  .superRefine((clip, ctx) => {
    if (clip.timelineEndSample <= clip.timelineStartSample) {
      ctx.addIssue({
        code: "custom",
        path: ["timelineEndSample"],
        message: "timelineEndSample must be strictly greater than timelineStartSample.",
      });
    }
    if (clip.sourceTrimEndSample <= clip.sourceTrimStartSample) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceTrimEndSample"],
        message: "sourceTrimEndSample must be strictly greater than sourceTrimStartSample.",
      });
    }
  });

export const TimelineIRV1Schema = z
  .strictObject({
    irVersion: z.literal("timeline-ir.v1"),
    compilerVersion: NonEmptyStringSchema,

    determinism: z.strictObject({
      inputContentHash: Sha256HexSchema,
      irHash: z.union([z.literal(""), Sha256HexSchema]),
      roundingPolicy: z.literal("cumulative_boundary"),
      transitionOverlapPolicy: z.enum(["non_overlapping_cuts", "overlap_subtracted"]),
    }),

    video: z.strictObject({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      fps: RationalFrameRateSchema,
      totalFrames: z.number().int().positive(),
      expectedDurationRational: RationalDurationSchema,
      stylePackId: NonEmptyStringSchema,
      styleHash: Sha256HexSchema.optional(),
      backgroundColor: NonEmptyStringSchema,
      productionProfileId: NonEmptyStringSchema.optional(),
      defaultMotionPreset: MotionPresetIdSchema.optional(),
      brandOverlay: RenderBrandOverlayConfigSchema.optional(),
      captionStyleExtended: CaptionStyleExtendedConfigSchema.optional(),
      platformTechnicalSpec: PlatformTechnicalSpecSchema.optional(),
    }),

    audio: z.strictObject({
      sampleRateHz: z.literal(AUDIO_SAMPLE_RATE_HZ),
      channels: z.literal(2),
      totalSamples: z.number().int().positive(),
      targetIntegratedLufs: z.number().finite(),
      targetTruePeakDbtp: z.number().finite().max(0),
    }),

    scenes: z.array(TimelineSceneSchema).min(1),
    captions: z.array(TimelineCaptionSchema),
    audioClips: z.array(TimelineAudioClipSchema),

    provenance: z.strictObject({
      projectId: NonEmptyStringSchema,
      runMode: RunModeSchema,
      contentItemId: NonEmptyStringSchema.nullable(),
      scriptVersionId: NonEmptyStringSchema.nullable(),
      productionPlanId: NonEmptyStringSchema.nullable(),
      segmentToSceneMap: z.record(z.string(), z.array(NonEmptyStringSchema)),
      sceneToSegmentMap: z.record(z.string(), z.array(NonEmptyStringSchema)),
      speechAlignmentId: NonEmptyStringSchema.nullable().optional(),
      stage5Transformations: SafeMetadataRecordSchema.optional(),
    }),

    diagnostics: z.array(
      z.strictObject({
        severity: z.literal("warning"),
        code: NonEmptyStringSchema,
        message: NonEmptyStringSchema,
        subjectId: NonEmptyStringSchema.optional(),
      })
    ),
  })
  .superRefine((ir, ctx) => {
    // 1. Validate rational duration agreement with totalFrames / fps
    const left = BigInt(ir.video.totalFrames) * BigInt(ir.video.fps.denominator) * BigInt(ir.video.expectedDurationRational.denominator);
    const right = BigInt(ir.video.expectedDurationRational.numerator) * BigInt(ir.video.fps.numerator);
    if (left !== right) {
      ctx.addIssue({
        code: "custom",
        path: ["video", "expectedDurationRational"],
        message: "expectedDurationRational must equal totalFrames * fps.denominator / fps.numerator.",
      });
    }

    // 2. Validate scene frame bounds within [0, totalFrames]
    for (let i = 0; i < ir.scenes.length; i++) {
      const scene = ir.scenes[i]!;
      if (scene.endFrame > ir.video.totalFrames) {
        ctx.addIssue({
          code: "custom",
          path: ["scenes", i, "endFrame"],
          message: `Scene ${scene.sceneId} endFrame (${scene.endFrame}) exceeds video.totalFrames (${ir.video.totalFrames}).`,
        });
      }
      if (
        ir.determinism.transitionOverlapPolicy === "non_overlapping_cuts" &&
        i > 0 &&
        scene.startFrame !== ir.scenes[i - 1]!.endFrame
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["scenes", i, "startFrame"],
          message: `Scene ${scene.sceneId} startFrame (${scene.startFrame}) must match previous scene endFrame (${ir.scenes[i - 1]!.endFrame}) under non_overlapping_cuts.`,
        });
      }
      if (
        ir.determinism.transitionOverlapPolicy === "overlap_subtracted" &&
        i > 0
      ) {
        const prev = ir.scenes[i - 1]!;
        if (scene.startFrame > prev.endFrame) {
          ctx.addIssue({
            code: "custom",
            path: ["scenes", i, "startFrame"],
            message: `Scene ${scene.sceneId} startFrame (${scene.startFrame}) leaves a frame gap after previous scene endFrame (${prev.endFrame}).`,
          });
        }
        const expectedOverlap = prev.transitionOut?.durationFrames ?? 0;
        const inOverlap = scene.transitionIn?.durationFrames ?? 0;
        if (expectedOverlap !== inOverlap || prev.endFrame - scene.startFrame !== expectedOverlap) {
          ctx.addIssue({
            code: "custom",
            path: ["scenes", i, "startFrame"],
            message: `Scene ${scene.sceneId} transition overlap (${prev.endFrame - scene.startFrame}) disagrees with declared transition duration (${expectedOverlap} out / ${inOverlap} in).`,
          });
        }
      }
    }

    // 2b. Validate caption cues and words stay within [0, video.totalFrames]
    for (let i = 0; i < ir.captions.length; i++) {
      const cue = ir.captions[i]!;
      if (cue.endFrame > ir.video.totalFrames) {
        ctx.addIssue({
          code: "custom",
          path: ["captions", i, "endFrame"],
          message: `Caption cue ${cue.cueId} endFrame (${cue.endFrame}) exceeds video.totalFrames (${ir.video.totalFrames}).`,
        });
      }
      for (let wIdx = 0; wIdx < cue.words.length; wIdx++) {
        const w = cue.words[wIdx]!;
        if (w.endFrame > ir.video.totalFrames) {
          ctx.addIssue({
            code: "custom",
            path: ["captions", i, "words", wIdx, "endFrame"],
            message: `Caption word ${w.wordIndex} endFrame (${w.endFrame}) exceeds video.totalFrames (${ir.video.totalFrames}).`,
          });
        }
      }
    }

    // 3. Validate cross-clock anchorFrame <-> timelineStartSample consistency (<= 0.5 frame quantization tolerance)
    const numSamplesPerFrame = BigInt(AUDIO_SAMPLE_RATE_HZ) * BigInt(ir.video.fps.denominator);
    const denSamplesPerFrame = BigInt(ir.video.fps.numerator);
    for (let i = 0; i < ir.audioClips.length; i++) {
      const clip = ir.audioClips[i]!;
      if (clip.timelineEndSample > ir.audio.totalSamples) {
        ctx.addIssue({
          code: "custom",
          path: ["audioClips", i, "timelineEndSample"],
          message: `Audio clip ${clip.clipId} timelineEndSample (${clip.timelineEndSample}) exceeds audio.totalSamples (${ir.audio.totalSamples}).`,
        });
      }
      const anchorSamples = framesToAudioSamples(clip.anchorFrame, ir.video.fps, AUDIO_SAMPLE_RATE_HZ);
      const diffSamples = BigInt(Math.abs(clip.timelineStartSample - anchorSamples));
      // Check diffSamples <= 0.5 frames: 2 * diffSamples * fps.numerator <= 48000 * fps.denominator
      if (2n * diffSamples * denSamplesPerFrame > numSamplesPerFrame) {
        ctx.addIssue({
          code: "custom",
          path: ["audioClips", i, "anchorFrame"],
          message: `Audio clip ${clip.clipId} anchorFrame (${clip.anchorFrame}) disagrees with timelineStartSample (${clip.timelineStartSample}) beyond half-frame conversion tolerance.`,
        });
      }
    }
  });
export type TimelineIRV1 = z.infer<typeof TimelineIRV1Schema>;
