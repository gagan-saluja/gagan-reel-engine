import { z } from "zod";
import {
  ImageMotionPresetSchema,
  MotionPresetIdSchema,
  NonEmptyStringSchema,
  SubjectTrackKeyframeSchema,
  containsUnsafeMarkupOrCode,
  type SegmentMode,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";

/**
 * Declarative Scene Registry (Stage 2).
 *
 * Defines valid scene types, Zod prop validation, supported production segment modes,
 * and asset-reference rules compiled into TimelineIRV1 (rendered later in Stage 3).
 */

const SafeSceneString = z.string().refine((s) => !containsUnsafeMarkupOrCode(s), {
  message: "Scene text prop contains unsafe code/markup pattern.",
});

const SafeNonEmptySceneString = NonEmptyStringSchema.refine(
  (s) => !containsUnsafeMarkupOrCode(s),
  { message: "Scene text prop contains unsafe code/markup pattern." }
);

const QuarterTurnRotationSchema = z.number().finite().refine(
  (deg) => {
    const mod = ((deg % 360) + 360) % 360;
    return mod === 0 || mod === 90 || mod === 180 || mod === 270;
  },
  { message: "rotationDeg must be an exact quarter-turn multiple of 90 (0, 90, 180, 270)." }
);

export interface SceneAssetDependency {
  assetId: string;
  allowedKinds: ReadonlyArray<"image" | "video">;
}

export interface SceneDefinition<TProps extends Record<string, unknown> = Record<string, unknown>> {
  sceneType: string;
  supportedSegmentModes: readonly SegmentMode[];
  minRecommendedDurationMs: number;
  propsSchema: z.ZodType<TProps>;
  extractAssetDependencies?: (props: TProps) => SceneAssetDependency[];
}

const HookKineticTitlePropsSchema = z.strictObject({
  headline: SafeNonEmptySceneString,
  eyebrow: SafeSceneString.optional(),
  subheadline: SafeSceneString.optional(),
  emphasisWord: SafeSceneString.optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const NarrationCaptionCardPropsSchema = z.strictObject({
  title: SafeNonEmptySceneString,
  body: SafeSceneString.optional(),
  badge: SafeSceneString.optional(),
  highlightPhrase: SafeSceneString.optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const InfographicProcessStepsPropsSchema = z.strictObject({
  heading: SafeNonEmptySceneString,
  steps: z
    .array(
      z.strictObject({
        label: SafeNonEmptySceneString,
        detail: SafeSceneString.optional(),
      })
    )
    .min(1)
    .max(8),
  activeStepIndex: z.number().int().nonnegative().optional(),
  showProgressBar: z.boolean().optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const MetricHighlightPropsSchema = z.strictObject({
  label: SafeNonEmptySceneString,
  value: SafeNonEmptySceneString,
  unit: SafeSceneString.optional(),
  delta: SafeSceneString.optional(),
  caption: SafeSceneString.optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const DataStatComparisonPropsSchema = z.strictObject({
  heading: SafeNonEmptySceneString,
  leftLabel: SafeNonEmptySceneString,
  leftValue: SafeNonEmptySceneString,
  rightLabel: SafeNonEmptySceneString,
  rightValue: SafeNonEmptySceneString,
  highlightSide: z.enum(["left", "right", "none"]).optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const MediaAssetShowcasePropsSchema = z.strictObject({
  assetId: NonEmptyStringSchema,
  overlayTitle: SafeSceneString.optional(),
  caption: SafeSceneString.optional(),
  fitMode: z.enum(["cover", "contain"]).default("cover"),
  muted: z.boolean().default(true),
  objectPositionXPct: z.number().finite().min(0).max(100).optional(),
  objectPositionYPct: z.number().finite().min(0).max(100).optional(),
  imageMotion: ImageMotionPresetSchema.optional(),
  rotationDeg: QuarterTurnRotationSchema.optional(),
  subjectKeyframes: z.array(SubjectTrackKeyframeSchema).optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const TextEmphasisCardPropsSchema = z.strictObject({
  statement: SafeNonEmptySceneString,
  supportingLine: SafeSceneString.optional(),
  tone: z.enum(["neutral", "accent", "warning", "success"]).default("neutral"),
  motionPreset: MotionPresetIdSchema.optional(),
});

const PauseBeatPropsSchema = z.strictObject({
  label: SafeSceneString.optional(),
  visualHold: z.enum(["ambient", "minimal"]).default("ambient"),
});

const CtaEndcardPropsSchema = z.strictObject({
  headline: SafeNonEmptySceneString,
  ctaText: SafeNonEmptySceneString,
  handle: SafeSceneString.optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const DataChartScenePropsSchema = z.strictObject({
  chartType: z.enum(["bar", "line", "progress_ring"]),
  heading: SafeNonEmptySceneString,
  unit: SafeSceneString.optional(),
  points: z
    .array(
      z.strictObject({
        label: SafeNonEmptySceneString,
        value: z.number().finite(),
        highlight: z.boolean().optional(),
      })
    )
    .min(2)
    .max(8),
  caption: SafeSceneString.optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const CollageGridScenePropsSchema = z.strictObject({
  layout: z.enum(["2up_vertical", "2up_horizontal", "3up_grid", "4up_grid"]),
  heading: SafeSceneString.optional(),
  tiles: z
    .array(
      z.strictObject({
        assetId: NonEmptyStringSchema,
        label: SafeSceneString.optional(),
        fitMode: z.enum(["cover", "contain"]).default("cover"),
        objectPositionXPct: z.number().finite().min(0).max(100).optional(),
        objectPositionYPct: z.number().finite().min(0).max(100).optional(),
        rotationDeg: QuarterTurnRotationSchema.optional(),
      })
    )
    .min(2)
    .max(4),
  caption: SafeSceneString.optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const LocationBadgeCardPropsSchema = z.strictObject({
  placeName: SafeNonEmptySceneString,
  regionLabel: SafeSceneString.optional(),
  coordinatesLabel: SafeSceneString.optional(),
  calloutText: SafeSceneString.optional(),
  pins: z
    .array(
      z.strictObject({
        label: SafeNonEmptySceneString,
        xPct: z.number().finite().min(5).max(95),
        yPct: z.number().finite().min(5).max(95),
      })
    )
    .max(6)
    .optional(),
  motionPreset: MotionPresetIdSchema.optional(),
});

const REGISTERED_SCENES: SceneDefinition[] = [
  {
    sceneType: "hook-kinetic-title",
    supportedSegmentModes: ["voice_over", "talking_head", "text_card", "custom"],
    minRecommendedDurationMs: 500,
    propsSchema: HookKineticTitlePropsSchema,
  },
  {
    sceneType: "narration-caption-card",
    supportedSegmentModes: ["voice_over", "talking_head", "text_card", "custom"],
    minRecommendedDurationMs: 500,
    propsSchema: NarrationCaptionCardPropsSchema,
  },
  {
    sceneType: "infographic-process-steps",
    supportedSegmentModes: ["voice_over", "carousel_slide", "text_card", "custom"],
    minRecommendedDurationMs: 800,
    propsSchema: InfographicProcessStepsPropsSchema,
  },
  {
    sceneType: "metric-highlight",
    supportedSegmentModes: ["voice_over", "text_card", "carousel_slide", "custom"],
    minRecommendedDurationMs: 600,
    propsSchema: MetricHighlightPropsSchema,
  },
  {
    sceneType: "data-stat-comparison",
    supportedSegmentModes: ["voice_over", "carousel_slide", "text_card", "custom"],
    minRecommendedDurationMs: 800,
    propsSchema: DataStatComparisonPropsSchema,
  },
  {
    sceneType: "media-asset-showcase",
    supportedSegmentModes: [
      "existing_footage",
      "screen_recording",
      "ui_demo",
      "product_demo",
      "b_roll",
      "image_screenshot",
      "carousel_slide",
      "talking_head",
      "voice_over",
      "custom",
    ],
    minRecommendedDurationMs: 500,
    propsSchema: MediaAssetShowcasePropsSchema,
    extractAssetDependencies: (props) => [
      { assetId: String(props.assetId), allowedKinds: ["image", "video"] },
    ],
  },
  {
    sceneType: "text-emphasis-card",
    supportedSegmentModes: ["voice_over", "text_card", "carousel_slide", "custom"],
    minRecommendedDurationMs: 400,
    propsSchema: TextEmphasisCardPropsSchema,
  },
  {
    sceneType: "pause-beat",
    supportedSegmentModes: ["voice_over", "text_card", "b_roll", "custom"],
    minRecommendedDurationMs: 250,
    propsSchema: PauseBeatPropsSchema,
  },
  {
    sceneType: "cta-endcard",
    supportedSegmentModes: ["voice_over", "talking_head", "text_card", "custom"],
    minRecommendedDurationMs: 600,
    propsSchema: CtaEndcardPropsSchema,
  },
  {
    sceneType: "data-chart-scene",
    supportedSegmentModes: ["voice_over", "text_card", "carousel_slide", "custom"],
    minRecommendedDurationMs: 800,
    propsSchema: DataChartScenePropsSchema,
  },
  {
    sceneType: "collage-grid-scene",
    supportedSegmentModes: [
      "b_roll",
      "image_screenshot",
      "carousel_slide",
      "product_demo",
      "voice_over",
      "custom",
    ],
    minRecommendedDurationMs: 800,
    propsSchema: CollageGridScenePropsSchema,
    extractAssetDependencies: (props) => {
      const tiles = Array.isArray(props.tiles) ? props.tiles : [];
      return tiles.map((tile) => ({
        assetId: String((tile as { assetId?: unknown }).assetId ?? ""),
        allowedKinds: ["image", "video"] as const,
      }));
    },
  },
  {
    sceneType: "location-badge-card",
    supportedSegmentModes: ["voice_over", "text_card", "b_roll", "carousel_slide", "custom"],
    minRecommendedDurationMs: 600,
    propsSchema: LocationBadgeCardPropsSchema,
  },
];

export const BUILT_IN_SCENE_REGISTRY: ReadonlyMap<string, SceneDefinition> = new Map(
  REGISTERED_SCENES.map((s) => [s.sceneType, s])
);

export function listRegisteredSceneTypes(): string[] {
  return Array.from(BUILT_IN_SCENE_REGISTRY.keys());
}

export function validateSceneDirectiveAgainstRegistry(
  sceneType: string,
  props: Record<string, unknown>,
  customScenes?: ReadonlyMap<string, SceneDefinition>
): {
  definition: SceneDefinition;
  validatedProps: Record<string, unknown>;
  assetDependencies: SceneAssetDependency[];
} {
  const def = customScenes?.get(sceneType) ?? BUILT_IN_SCENE_REGISTRY.get(sceneType);
  if (!def) {
    throw new EngineError({
      code: "ERR_UNKNOWN_SCENE_TYPE",
      category: "validation",
      stage: "timeline_compiler",
      retryable: false,
      message: `Unknown sceneType '${sceneType}' is not registered in SceneRegistry.`,
      remediation: `Supported scene types: ${listRegisteredSceneTypes().join(", ")}.`,
    });
  }

  const parsed = def.propsSchema.safeParse(props);
  if (!parsed.success) {
    throw new EngineError({
      code: "ERR_INVALID_SCENE_PROPS",
      category: "validation",
      stage: "timeline_compiler",
      retryable: false,
      message: `Scene '${sceneType}' props failed schema validation: ${parsed.error.message}`,
      details: { sceneType },
    });
  }

  const validatedProps = parsed.data;
  const assetDependencies = def.extractAssetDependencies
    ? def.extractAssetDependencies(validatedProps)
    : [];

  return { definition: def, validatedProps, assetDependencies };
}
