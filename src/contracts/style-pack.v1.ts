import { z } from "zod";
import {
  NonEmptyStringSchema,
  Sha256HexSchema,
  containsUnsafeMarkupOrCode,
} from "./common.js";

/**
 * Versioned Visual Style System Contracts (Stage 2).
 *
 * Separates reusable validated design tokens (`StylePackV1`), allowlisted overrides
 * (`StyleOverridesV1`), and immutable hashed resolution (`ResolvedStyleSnapshotV1`)
 * from scene content and timeline compilation.
 */

export const HexColorSchema = z
  .string()
  .regex(/^#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/, "Expected 6- or 8-digit hex color (e.g. #0B1120).");

const SafeFontFamilySchema = NonEmptyStringSchema.refine(
  (s) => !containsUnsafeMarkupOrCode(s) && !/[;{}<>]/.test(s),
  { message: "Font family name contains unsafe CSS or markup characters." }
);

export const StyleTypographySchema = z.strictObject({
  headingFontFamily: SafeFontFamilySchema,
  bodyFontFamily: SafeFontFamilySchema,
  captionFontFamily: SafeFontFamilySchema,
  headingWeight: z.number().int().min(100).max(900),
  bodyWeight: z.number().int().min(100).max(900),
  captionWeight: z.number().int().min(100).max(900),
  typeScale: z.strictObject({
    hookPx: z.number().int().min(24).max(200),
    titlePx: z.number().int().min(20).max(160),
    bodyPx: z.number().int().min(16).max(96),
    statPx: z.number().int().min(28).max(240),
    captionPx: z.number().int().min(18).max(96),
  }),
});
export type StyleTypography = z.infer<typeof StyleTypographySchema>;

export const StyleColorsSchema = z.strictObject({
  background: HexColorSchema,
  surface: HexColorSchema,
  surfaceElevated: HexColorSchema,
  textPrimary: HexColorSchema,
  textSecondary: HexColorSchema,
  accent: HexColorSchema,
  accentSecondary: HexColorSchema,
  danger: HexColorSchema,
  success: HexColorSchema,
  captionBg: HexColorSchema,
  captionText: HexColorSchema,
  captionHighlightBg: HexColorSchema,
  captionHighlightText: HexColorSchema,
});
export type StyleColors = z.infer<typeof StyleColorsSchema>;

export const StyleSafeAreaSchema = z.strictObject({
  topPx: z.number().int().nonnegative(),
  bottomPx: z.number().int().nonnegative(),
  leftPx: z.number().int().nonnegative(),
  rightPx: z.number().int().nonnegative(),
});
export type StyleSafeArea = z.infer<typeof StyleSafeAreaSchema>;

export const StyleSpacingSchema = z.strictObject({
  paddingPx: z.number().int().nonnegative(),
  gapPx: z.number().int().nonnegative(),
  borderRadiusPx: z.number().int().nonnegative(),
});
export type StyleSpacing = z.infer<typeof StyleSpacingSchema>;

export const StyleCaptionSpecSchema = z.strictObject({
  placement: z.enum(["lower_third", "center", "top_safe"]),
  maxWordsPerLine: z.number().int().min(1).max(10),
  maxLinesPerCue: z.number().int().min(1).max(4),
  highlightMode: z.enum(["pill", "underline", "color_pop"]),
  pillBorderRadiusPx: z.number().int().nonnegative(),
  showSpeakerLabel: z.boolean(),
});
export type StyleCaptionSpec = z.infer<typeof StyleCaptionSpecSchema>;

export const StyleMotionSpecSchema = z.strictObject({
  defaultTransitionType: z.enum(["cut", "fade", "slide"]),
  defaultTransitionMs: z.number().int().min(0).max(1500),
  entranceDurationMs: z.number().int().min(0).max(1500),
  springDamping: z.number().finite().min(1).max(100),
});
export type StyleMotionSpec = z.infer<typeof StyleMotionSpecSchema>;

export const StyleInfographicSpecSchema = z.strictObject({
  gridStyle: z.enum(["subtle_dots", "clean_lines", "none"]),
  strokeWidthPx: z.number().int().min(1).max(16),
  cardElevation: z.enum(["flat", "bordered", "elevated"]),
  badgeStyle: z.enum(["pill", "square", "minimal"]),
});
export type StyleInfographicSpec = z.infer<typeof StyleInfographicSpecSchema>;

export const ScenePresentationDefaultSchema = z.strictObject({
  backgroundOverride: HexColorSchema.optional(),
  accentOverride: HexColorSchema.optional(),
  emphasisTreatment: z.enum(["glow", "outline", "solid_fill", "none"]).optional(),
});
export type ScenePresentationDefault = z.infer<typeof ScenePresentationDefaultSchema>;

export const StylePackV1Schema = z
  .strictObject({
    styleVersion: z.literal("style-pack.v1"),
    id: NonEmptyStringSchema,
    name: NonEmptyStringSchema,
    description: NonEmptyStringSchema,
    composition: z.strictObject({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      aspectRatioLabel: z.enum(["9:16", "4:5", "16:9", "1:1"]),
    }),
    typography: StyleTypographySchema,
    colors: StyleColorsSchema,
    safeArea: StyleSafeAreaSchema,
    spacing: StyleSpacingSchema,
    captions: StyleCaptionSpecSchema,
    motion: StyleMotionSpecSchema,
    infographic: StyleInfographicSpecSchema,
    sceneDefaults: z.record(z.string(), ScenePresentationDefaultSchema),
  })
  .superRefine((pack, ctx) => {
    if (pack.safeArea.leftPx + pack.safeArea.rightPx >= pack.composition.width) {
      ctx.addIssue({
        code: "custom",
        path: ["safeArea"],
        message: "Horizontal safeArea margins leave zero usable width inside composition.",
      });
    }
    if (pack.safeArea.topPx + pack.safeArea.bottomPx >= pack.composition.height) {
      ctx.addIssue({
        code: "custom",
        path: ["safeArea"],
        message: "Vertical safeArea margins leave zero usable height inside composition.",
      });
    }
  });
export type StylePackV1 = z.infer<typeof StylePackV1Schema>;

/**
 * Validated allowlisted style overrides applied deterministically atop a base StylePack.
 */
export const StyleOverridesV1Schema = z.strictObject({
  composition: z
    .strictObject({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      aspectRatioLabel: z.enum(["9:16", "4:5", "16:9", "1:1"]),
    })
    .optional(),
  typography: StyleTypographySchema.omit({ typeScale: true })
    .partial()
    .extend({
      typeScale: StyleTypographySchema.shape.typeScale.partial().optional(),
    })
    .optional(),
  colors: StyleColorsSchema.partial().optional(),
  safeArea: StyleSafeAreaSchema.partial().optional(),
  spacing: StyleSpacingSchema.partial().optional(),
  captions: StyleCaptionSpecSchema.partial().optional(),
  motion: StyleMotionSpecSchema.partial().optional(),
  infographic: StyleInfographicSpecSchema.partial().optional(),
  sceneDefaults: z.record(z.string(), ScenePresentationDefaultSchema).optional(),
});
export type StyleOverridesV1 = z.infer<typeof StyleOverridesV1Schema>;

export const ResolvedStyleSnapshotV1Schema = z.strictObject({
  styleSnapshotVersion: z.literal("resolved-style.v1"),
  baseStylePackId: NonEmptyStringSchema,
  styleVersion: z.literal("style-pack.v1"),
  styleHash: Sha256HexSchema,
  resolved: StylePackV1Schema,
  appliedOverrides: StyleOverridesV1Schema.nullable(),
});
export type ResolvedStyleSnapshotV1 = z.infer<typeof ResolvedStyleSnapshotV1Schema>;
