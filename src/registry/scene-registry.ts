import { z } from "zod";
import { NonEmptyStringSchema, containsUnsafeMarkupOrCode, type SegmentMode } from "../contracts/index.js";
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
});

const NarrationCaptionCardPropsSchema = z.strictObject({
  title: SafeNonEmptySceneString,
  body: SafeSceneString.optional(),
  badge: SafeSceneString.optional(),
  highlightPhrase: SafeSceneString.optional(),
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
});

const MetricHighlightPropsSchema = z.strictObject({
  label: SafeNonEmptySceneString,
  value: SafeNonEmptySceneString,
  unit: SafeSceneString.optional(),
  delta: SafeSceneString.optional(),
  caption: SafeSceneString.optional(),
});

const DataStatComparisonPropsSchema = z.strictObject({
  heading: SafeNonEmptySceneString,
  leftLabel: SafeNonEmptySceneString,
  leftValue: SafeNonEmptySceneString,
  rightLabel: SafeNonEmptySceneString,
  rightValue: SafeNonEmptySceneString,
  highlightSide: z.enum(["left", "right", "none"]).optional(),
});

const MediaAssetShowcasePropsSchema = z.strictObject({
  assetId: NonEmptyStringSchema,
  overlayTitle: SafeSceneString.optional(),
  caption: SafeSceneString.optional(),
  fitMode: z.enum(["cover", "contain"]).default("cover"),
  muted: z.boolean().default(true),
});

const TextEmphasisCardPropsSchema = z.strictObject({
  statement: SafeNonEmptySceneString,
  supportingLine: SafeSceneString.optional(),
  tone: z.enum(["neutral", "accent", "warning", "success"]).default("neutral"),
});

const PauseBeatPropsSchema = z.strictObject({
  label: SafeSceneString.optional(),
  visualHold: z.enum(["ambient", "minimal"]).default("ambient"),
});

const CtaEndcardPropsSchema = z.strictObject({
  headline: SafeNonEmptySceneString,
  ctaText: SafeNonEmptySceneString,
  handle: SafeSceneString.optional(),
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
