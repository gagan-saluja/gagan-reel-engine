import { EngineError } from "../core/errors.js";
import type { RationalFrameRate } from "../core/rational-clock.js";

export interface ProductionProfile {
  id: string;
  width: number;
  height: number;
  fps: RationalFrameRate;
  audioSampleRateHz: 48000;
  audioChannels: 2;
  targetIntegratedLufs: number;
  targetTruePeakDbtp: number;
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
      fps: { numerator: 24000, denominator: 1001 },
      audioSampleRateHz: 48000,
      audioChannels: 2,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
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
