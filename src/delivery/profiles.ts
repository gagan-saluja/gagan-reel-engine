import {
  brandKitToStyleOverrides,
  type BrandKitV1,
  type StyleOverridesV1,
  type StyleSafeArea,
  type TargetAspectRatio,
} from "../contracts/index.js";
import type { ProductionProfile } from "../registry/profiles.js";

export type PlatformDeliveryKey =
  | "instagram_reels"
  | "youtube_shorts"
  | "tiktok"
  | "facebook_reels"
  | "generic_vertical"
  | "square_social"
  | "landscape_widescreen";

export interface PlatformDeliveryPreset {
  platformKey: PlatformDeliveryKey;
  displayName: string;
  defaultProfileId: string;
  aspectRatio: TargetAspectRatio;
  technicalSpec: {
    container: "mp4";
    videoCodec: "libx264";
    audioCodec: "aac";
    pixelFormat: "yuv420p";
    faststart: true;
    recommendedCrf: number;
    audioBitrate: string;
    targetIntegratedLufs: number;
    maxTruePeakDbtp: number;
  };
  uiSafeArea: StyleSafeArea;
  notes: string;
}

export const PLATFORM_DELIVERY_PRESETS: ReadonlyMap<
  PlatformDeliveryKey,
  PlatformDeliveryPreset
> = new Map([
  [
    "instagram_reels",
    {
      platformKey: "instagram_reels",
      displayName: "Instagram Reels",
      defaultProfileId: "reel-vertical-1080x1920-30fps",
      aspectRatio: "9:16",
      technicalSpec: {
        container: "mp4",
        videoCodec: "libx264",
        audioCodec: "aac",
        pixelFormat: "yuv420p",
        faststart: true,
        recommendedCrf: 18,
        audioBitrate: "192k",
        targetIntegratedLufs: -14.0,
        maxTruePeakDbtp: -1.0,
      },
      uiSafeArea: { topPx: 210, bottomPx: 420, leftPx: 72, rightPx: 140 },
      notes: "Guards right engagement column and lower caption/profile overlay zone.",
    },
  ],
  [
    "youtube_shorts",
    {
      platformKey: "youtube_shorts",
      displayName: "YouTube Shorts",
      defaultProfileId: "reel-vertical-1080x1920-30fps",
      aspectRatio: "9:16",
      technicalSpec: {
        container: "mp4",
        videoCodec: "libx264",
        audioCodec: "aac",
        pixelFormat: "yuv420p",
        faststart: true,
        recommendedCrf: 18,
        audioBitrate: "256k",
        targetIntegratedLufs: -14.0,
        maxTruePeakDbtp: -1.0,
      },
      uiSafeArea: { topPx: 180, bottomPx: 380, leftPx: 64, rightPx: 132 },
      notes: "Aligned with -14 LUFS YouTube playback normalization and Shorts UI margins.",
    },
  ],
  [
    "tiktok",
    {
      platformKey: "tiktok",
      displayName: "TikTok Vertical",
      defaultProfileId: "reel-vertical-1080x1920-30fps",
      aspectRatio: "9:16",
      technicalSpec: {
        container: "mp4",
        videoCodec: "libx264",
        audioCodec: "aac",
        pixelFormat: "yuv420p",
        faststart: true,
        recommendedCrf: 18,
        audioBitrate: "192k",
        targetIntegratedLufs: -14.0,
        maxTruePeakDbtp: -1.0,
      },
      uiSafeArea: { topPx: 200, bottomPx: 480, leftPx: 64, rightPx: 150 },
      notes: "Extra bottom & right clearance for TikTok search/caption/sound disc overlays.",
    },
  ],
  [
    "facebook_reels",
    {
      platformKey: "facebook_reels",
      displayName: "Facebook Reels",
      defaultProfileId: "reel-vertical-1080x1920-30fps",
      aspectRatio: "9:16",
      technicalSpec: {
        container: "mp4",
        videoCodec: "libx264",
        audioCodec: "aac",
        pixelFormat: "yuv420p",
        faststart: true,
        recommendedCrf: 18,
        audioBitrate: "192k",
        targetIntegratedLufs: -14.0,
        maxTruePeakDbtp: -1.0,
      },
      uiSafeArea: { topPx: 200, bottomPx: 410, leftPx: 72, rightPx: 140 },
      notes: "Technical MP4 + safe margins for Facebook Reels player chrome.",
    },
  ],
  [
    "generic_vertical",
    {
      platformKey: "generic_vertical",
      displayName: "Cross-Platform 9:16 Vertical",
      defaultProfileId: "reel-vertical-1080x1920-30fps",
      aspectRatio: "9:16",
      technicalSpec: {
        container: "mp4",
        videoCodec: "libx264",
        audioCodec: "aac",
        pixelFormat: "yuv420p",
        faststart: true,
        recommendedCrf: 18,
        audioBitrate: "192k",
        targetIntegratedLufs: -14.0,
        maxTruePeakDbtp: -1.5,
      },
      uiSafeArea: { topPx: 210, bottomPx: 480, leftPx: 72, rightPx: 150 },
      notes: "Conservative union safe area avoiding overlays across major vertical apps.",
    },
  ],
  [
    "square_social",
    {
      platformKey: "square_social",
      displayName: "Square 1:1 Social Feed",
      defaultProfileId: "reel-square-1080x1080-30fps",
      aspectRatio: "1:1",
      technicalSpec: {
        container: "mp4",
        videoCodec: "libx264",
        audioCodec: "aac",
        pixelFormat: "yuv420p",
        faststart: true,
        recommendedCrf: 18,
        audioBitrate: "192k",
        targetIntegratedLufs: -14.0,
        maxTruePeakDbtp: -1.5,
      },
      uiSafeArea: { topPx: 72, bottomPx: 96, leftPx: 72, rightPx: 72 },
      notes: "Square feed container without vertical UI overlay cutouts.",
    },
  ],
  [
    "landscape_widescreen",
    {
      platformKey: "landscape_widescreen",
      displayName: "Landscape 16:9 HD",
      defaultProfileId: "video-landscape-1080p-16x9-30fps",
      aspectRatio: "16:9",
      technicalSpec: {
        container: "mp4",
        videoCodec: "libx264",
        audioCodec: "aac",
        pixelFormat: "yuv420p",
        faststart: true,
        recommendedCrf: 18,
        audioBitrate: "192k",
        targetIntegratedLufs: -14.0,
        maxTruePeakDbtp: -1.5,
      },
      uiSafeArea: { topPx: 72, bottomPx: 96, leftPx: 96, rightPx: 96 },
      notes: "Standard 1920x1080 horizontal delivery preset.",
    },
  ],
]);

export function resolvePlatformPreset(key: PlatformDeliveryKey): PlatformDeliveryPreset {
  return PLATFORM_DELIVERY_PRESETS.get(key)!;
}

export function inferAspectLabel(width: number, height: number): TargetAspectRatio {
  if (width === height) return "1:1";
  if (width > height) return "16:9";
  if (Math.abs(width / height - 0.8) < 0.05) return "4:5";
  return "9:16";
}

export function buildProfileStyleOverrides(params: {
  profile: ProductionProfile;
  platformPreset?: PlatformDeliveryPreset | null;
  brandKit?: BrandKitV1 | null;
}): StyleOverridesV1 {
  const aspectLabel =
    params.profile.aspectRatioLabel ?? inferAspectLabel(params.profile.width, params.profile.height);

  const composition = {
    width: params.profile.width,
    height: params.profile.height,
    aspectRatioLabel: aspectLabel,
  };

  const baseFromKit: StyleOverridesV1 = params.brandKit
    ? brandKitToStyleOverrides(params.brandKit, composition)
    : { composition };

  // Adapt safeArea cleanly for smaller canvases (1:1, 4:5, 16:9) or platform UI chrome
  const defaultSafeArea: StyleSafeArea =
    params.platformPreset?.uiSafeArea ??
    (aspectLabel === "9:16"
      ? { topPx: 180, bottomPx: 320, leftPx: 64, rightPx: 140 }
      : aspectLabel === "4:5"
        ? { topPx: 96, bottomPx: 140, leftPx: 64, rightPx: 64 }
        : { topPx: 72, bottomPx: 96, leftPx: 72, rightPx: 72 });

  const sa = baseFromKit.safeArea;
  const hasCompleteSafeArea =
    sa !== undefined &&
    typeof sa.topPx === "number" &&
    typeof sa.bottomPx === "number" &&
    typeof sa.leftPx === "number" &&
    typeof sa.rightPx === "number" &&
    sa.topPx + sa.bottomPx < params.profile.height - 200 &&
    sa.leftPx + sa.rightPx < params.profile.width - 200;

  const resolvedSafeArea = hasCompleteSafeArea
    ? {
        topPx: sa.topPx!,
        bottomPx: sa.bottomPx!,
        leftPx: sa.leftPx!,
        rightPx: sa.rightPx!,
      }
    : defaultSafeArea;

  return {
    ...baseFromKit,
    composition,
    safeArea: resolvedSafeArea,
    ...(params.profile.defaultCaptionPlacement
      ? {
          captions: {
            ...baseFromKit.captions,
            placement: params.profile.defaultCaptionPlacement,
          },
        }
      : {}),
  };
}
