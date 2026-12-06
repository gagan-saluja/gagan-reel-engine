import { z } from "zod";
import {
  IsoDatetimeSchema,
  NonEmptyStringSchema,
  Sha256HexSchema,
  containsUnsafeMarkupOrCode,
} from "./common.js";
import {
  HexColorSchema,
  StyleSafeAreaSchema,
  type StyleOverridesV1,
} from "./style-pack.v1.js";

/**
 * Versioned Brand Kits, Motion Presets & Rich Caption Configurations (Stage 5).
 */

const SafeBrandFontSchema = NonEmptyStringSchema.refine(
  (s) => !containsUnsafeMarkupOrCode(s) && !/[;{}<>]/.test(s),
  { message: "Font family name contains unsafe characters." }
);

export const MotionPresetIdSchema = z.enum([
  "none",
  "clean_minimal",
  "kinetic_pop",
  "editorial_smooth",
  "data_reveal",
]);
export type MotionPresetId = z.infer<typeof MotionPresetIdSchema>;

export const ImageMotionPresetSchema = z.enum([
  "static",
  "subtle_zoom_in",
  "subtle_zoom_out",
  "slow_pan_left",
  "slow_pan_right",
]);
export type ImageMotionPreset = z.infer<typeof ImageMotionPresetSchema>;

export const RichCaptionAnimationSchema = z.enum([
  "none",
  "pop_scale",
  "slide_up",
  "karaoke_fill",
]);
export type RichCaptionAnimation = z.infer<typeof RichCaptionAnimationSchema>;

export const RichCaptionStylePresetSchema = z.strictObject({
  placement: z.enum(["lower_third", "center", "top_safe"]),
  maxWordsPerLine: z.number().int().min(1).max(10),
  maxLinesPerCue: z.number().int().min(1).max(4),
  highlightMode: z.enum(["pill", "underline", "color_pop"]),
  animation: RichCaptionAnimationSchema.default("none"),
  textOutlinePx: z.number().int().min(0).max(8).default(0),
  textOutlineColor: HexColorSchema.default("#000000"),
  boxShadowEnabled: z.boolean().default(true),
  showSpeakerLabel: z.boolean().default(false),
  emphasisKeywords: z.array(NonEmptyStringSchema).default([]),
});
export type RichCaptionStylePreset = z.infer<typeof RichCaptionStylePresetSchema>;

export const BrandLogoOverlaySchema = z.strictObject({
  assetId: NonEmptyStringSchema.nullable(),
  labelText: NonEmptyStringSchema.nullable().default(null),
  corner: z.enum(["top_left", "top_right", "bottom_left", "bottom_right"]),
  opacity: z.number().finite().min(0.05).max(1),
  sizePx: z.number().int().min(24).max(240),
  watermarkEnabled: z.boolean().default(false),
});
export type BrandLogoOverlay = z.infer<typeof BrandLogoOverlaySchema>;

export const RenderBrandOverlayConfigSchema = z.strictObject({
  logoAssetId: NonEmptyStringSchema.nullable().optional(),
  labelText: NonEmptyStringSchema.nullable().optional(),
  corner: z.enum(["top_left", "top_right", "bottom_left", "bottom_right"]),
  opacity: z.number().finite().min(0.05).max(1),
  sizePx: z.number().int().min(24).max(240),
});
export type RenderBrandOverlayConfig = z.infer<typeof RenderBrandOverlayConfigSchema>;

export const CaptionStyleExtendedConfigSchema = z.strictObject({
  animation: RichCaptionAnimationSchema.optional(),
  textOutlinePx: z.number().int().min(0).max(8).optional(),
  textOutlineColor: HexColorSchema.optional(),
  boxShadowEnabled: z.boolean().optional(),
  emphasisKeywords: z.array(NonEmptyStringSchema).optional(),
});
export type CaptionStyleExtendedConfig = z.infer<typeof CaptionStyleExtendedConfigSchema>;

export const PlatformTechnicalSpecSchema = z.strictObject({
  platformKey: z
    .enum([
      "instagram_reels",
      "youtube_shorts",
      "tiktok",
      "facebook_reels",
      "generic_vertical",
      "square_social",
      "landscape_widescreen",
    ])
    .optional(),
  recommendedCrf: z.number().int().min(0).max(51),
  audioBitrate: z.string().regex(/^\d+k$/),
  targetIntegratedLufs: z.number().finite(),
  maxTruePeakDbtp: z.number().finite().max(0),
});
export type PlatformTechnicalSpec = z.infer<typeof PlatformTechnicalSpecSchema>;

export const BrandKitV1Schema = z.strictObject({
  schemaVersion: z.literal("brand-kit.v1"),
  brandId: NonEmptyStringSchema,
  versionNumber: z.number().int().positive(),
  name: NonEmptyStringSchema,
  description: z.string(),
  createdAt: IsoDatetimeSchema,
  baseStylePackId: NonEmptyStringSchema,
  typography: z.strictObject({
    headingFontFamily: SafeBrandFontSchema,
    bodyFontFamily: SafeBrandFontSchema,
    captionFontFamily: SafeBrandFontSchema,
    headingWeight: z.number().int().min(100).max(900),
    bodyWeight: z.number().int().min(100).max(900),
    captionWeight: z.number().int().min(100).max(900),
  }),
  colors: z.strictObject({
    background: HexColorSchema,
    surface: HexColorSchema,
    surfaceElevated: HexColorSchema,
    textPrimary: HexColorSchema,
    textSecondary: HexColorSchema,
    accent: HexColorSchema,
    accentSecondary: HexColorSchema,
    captionBg: HexColorSchema,
    captionText: HexColorSchema,
    captionHighlightBg: HexColorSchema,
    captionHighlightText: HexColorSchema,
  }),
  safeArea: StyleSafeAreaSchema,
  logoOverlay: BrandLogoOverlaySchema.nullable().default(null),
  captionStyle: RichCaptionStylePresetSchema,
  defaultMotionPreset: MotionPresetIdSchema,
  introTreatment: z
    .strictObject({
      sceneType: z.enum(["hook-kinetic-title", "text-emphasis-card"]),
      badgeLabel: NonEmptyStringSchema.nullable(),
    })
    .nullable()
    .default(null),
  outroTreatment: z
    .strictObject({
      headline: NonEmptyStringSchema,
      ctaText: NonEmptyStringSchema,
      handle: NonEmptyStringSchema.nullable(),
    })
    .nullable()
    .default(null),
});
export type BrandKitV1 = z.infer<typeof BrandKitV1Schema>;

export interface PersistedBrandKitRecord {
  id: string;
  brandId: string;
  versionNumber: number;
  name: string;
  kitHash: string;
  kit: BrandKitV1;
  createdAt: string;
}

export function brandKitToStyleOverrides(
  kit: BrandKitV1,
  composition?: { width: number; height: number; aspectRatioLabel: "9:16" | "4:5" | "16:9" | "1:1" }
): StyleOverridesV1 {
  return {
    ...(composition ? { composition } : {}),
    typography: {
      headingFontFamily: kit.typography.headingFontFamily,
      bodyFontFamily: kit.typography.bodyFontFamily,
      captionFontFamily: kit.typography.captionFontFamily,
      headingWeight: kit.typography.headingWeight,
      bodyWeight: kit.typography.bodyWeight,
      captionWeight: kit.typography.captionWeight,
    },
    colors: {
      background: kit.colors.background,
      surface: kit.colors.surface,
      surfaceElevated: kit.colors.surfaceElevated,
      textPrimary: kit.colors.textPrimary,
      textSecondary: kit.colors.textSecondary,
      accent: kit.colors.accent,
      accentSecondary: kit.colors.accentSecondary,
      captionBg: kit.colors.captionBg,
      captionText: kit.colors.captionText,
      captionHighlightBg: kit.colors.captionHighlightBg,
      captionHighlightText: kit.colors.captionHighlightText,
    },
    safeArea: kit.safeArea,
    captions: {
      placement: kit.captionStyle.placement,
      maxWordsPerLine: kit.captionStyle.maxWordsPerLine,
      maxLinesPerCue: kit.captionStyle.maxLinesPerCue,
      highlightMode: kit.captionStyle.highlightMode,
      showSpeakerLabel: kit.captionStyle.showSpeakerLabel,
    },
  };
}

export const PersistedMediaAnalysisRowSchema = z.strictObject({
  id: NonEmptyStringSchema,
  assetId: NonEmptyStringSchema,
  assetSha256: Sha256HexSchema,
  analyzerVersion: NonEmptyStringSchema,
  analysisKind: NonEmptyStringSchema,
  configHash: Sha256HexSchema,
  analysisJson: NonEmptyStringSchema,
  createdAt: IsoDatetimeSchema,
});
