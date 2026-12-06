import { EngineError } from "../core/errors.js";
import type { RationalFrameRate } from "../core/rational-clock.js";

export interface ProductionProfile {
  id: string;
  width: number;
  height: number;
  aspectRatioLabel?: "9:16" | "4:5" | "1:1" | "16:9";
  fps: RationalFrameRate;
  audioSampleRateHz: 48000;
  audioChannels: 2;
  targetIntegratedLufs: number;
  targetTruePeakDbtp: number;
  role?: string;
  requireCta?: boolean;
  defaultCaptionPlacement?: "lower_third" | "center" | "top_safe";
  defaultMotionPreset?: "none" | "clean_minimal" | "kinetic_pop" | "editorial_smooth" | "data_reveal";
}

export const BUILT_IN_PRODUCTION_PROFILES: ReadonlyMap<string, ProductionProfile> = new Map([
  [
    "reel-vertical-1080x1920-30fps",
    {
      id: "reel-vertical-1080x1920-30fps",
      width: 1080,
      height: 1920,
      fps: { numerator: 30, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
    },
  ],
  [
    "reel-vertical-1080x1920-24fps",
    {
      id: "reel-vertical-1080x1920-24fps",
      width: 1080,
      height: 1920,
      fps: { numerator: 24, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
    },
  ],
  [
    "reel-vertical-1080x1920-60fps",
    {
      id: "reel-vertical-1080x1920-60fps",
      width: 1080,
      height: 1920,
      fps: { numerator: 60, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
    },
  ],
  [
    "reel-vertical-1080x1920-ntsc",
    {
      id: "reel-vertical-1080x1920-ntsc",
      width: 1080,
      height: 1920,
      fps: { numerator: 30000, denominator: 1001 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
    },
  ],
  [
    "reel-vertical-1080x1920-24ntsc",
    {
      id: "reel-vertical-1080x1920-24ntsc",
      width: 1080,
      height: 1920,
      aspectRatioLabel: "9:16",
      fps: { numerator: 24000, denominator: 1001 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
    },
  ],
  [
    "reel-square-1080x1080-30fps",
    {
      id: "reel-square-1080x1080-30fps",
      width: 1080,
      height: 1080,
      aspectRatioLabel: "1:1",
      fps: { numerator: 30, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
      role: "square_social",
    },
  ],
  [
    "reel-portrait-4x5-1080x1350-30fps",
    {
      id: "reel-portrait-4x5-1080x1350-30fps",
      width: 1080,
      height: 1350,
      aspectRatioLabel: "4:5",
      fps: { numerator: 30, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
      role: "feed_portrait",
    },
  ],
  [
    "video-landscape-1080p-16x9-30fps",
    {
      id: "video-landscape-1080p-16x9-30fps",
      width: 1920,
      height: 1080,
      aspectRatioLabel: "16:9",
      fps: { numerator: 30, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
      role: "landscape_widescreen",
    },
  ],
  [
    "educational-explainer-9x16-30fps",
    {
      id: "educational-explainer-9x16-30fps",
      width: 1080,
      height: 1920,
      aspectRatioLabel: "9:16",
      fps: { numerator: 30, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
      role: "educational_explainer",
      defaultCaptionPlacement: "lower_third",
      defaultMotionPreset: "editorial_smooth",
      requireCta: false,
    },
  ],
  [
    "talking-head-9x16-30fps",
    {
      id: "talking-head-9x16-30fps",
      width: 1080,
      height: 1920,
      aspectRatioLabel: "9:16",
      fps: { numerator: 30, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
      role: "talking_head",
      defaultCaptionPlacement: "lower_third",
      defaultMotionPreset: "clean_minimal",
    },
  ],
  [
    "podcast-clip-9x16-30fps",
    {
      id: "podcast-clip-9x16-30fps",
      width: 1080,
      height: 1920,
      aspectRatioLabel: "9:16",
      fps: { numerator: 30, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -16.0,
      targetTruePeakDbtp: -1.5,
      role: "podcast_clip",
      defaultCaptionPlacement: "center",
      defaultMotionPreset: "clean_minimal",
    },
  ],
  [
    "data-story-9x16-30fps",
    {
      id: "data-story-9x16-30fps",
      width: 1080,
      height: 1920,
      aspectRatioLabel: "9:16",
      fps: { numerator: 30, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
      role: "data_storytelling",
      defaultCaptionPlacement: "lower_third",
      defaultMotionPreset: "data_reveal",
    },
  ],
  [
    "product-promo-9x16-60fps",
    {
      id: "product-promo-9x16-60fps",
      width: 1080,
      height: 1920,
      aspectRatioLabel: "9:16",
      fps: { numerator: 60, denominator: 1 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.0,
      role: "product_promo",
      requireCta: true,
      defaultCaptionPlacement: "lower_third",
      defaultMotionPreset: "kinetic_pop",
    },
  ],
]);

export function resolveProductionProfile(
  profileId: string,
  customProfiles?: ReadonlyMap<string, ProductionProfile>
): ProductionProfile {
  const profile = customProfiles?.get(profileId) ?? BUILT_IN_PRODUCTION_PROFILES.get(profileId);
  if (!profile) {
    throw new EngineError({
      code: "ERR_PRODUCTION_PROFILE_NOT_FOUND",
      category: "validation",
      stage: "timeline_compiler",
      retryable: false,
      message: `Production profile '${profileId}' is not registered.`,
      remediation: `Supported profiles: ${Array.from(BUILT_IN_PRODUCTION_PROFILES.keys()).join(", ")}.`,
    });
  }
  return profile;
}
