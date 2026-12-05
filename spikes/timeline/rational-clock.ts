import {
  compileIntegerFrameSpans,
  msToSamples as msToSamples48kHelper,
} from "../audio/clock.js";
import type { FrameRoundingPolicy, RationalFps } from "./types.js";

export const SUPPORTED_RATIONAL_FPS: readonly RationalFps[] = [
  { numerator: 24, denominator: 1 },
  { numerator: 25, denominator: 1 },
  { numerator: 30, denominator: 1 },
  { numerator: 60, denominator: 1 },
] as const;

export function isSupportedRationalFps(fps: RationalFps): boolean {
  if (
    !Number.isInteger(fps.numerator) ||
    !Number.isInteger(fps.denominator) ||
    fps.numerator <= 0 ||
    fps.denominator <= 0
  ) {
    return false;
  }
  return SUPPORTED_RATIONAL_FPS.some(
    (supported) =>
      supported.numerator * fps.denominator === fps.numerator * supported.denominator
  );
}

/**
 * Single-boundary conversion from milliseconds to integer frame count/index.
 * Uses exact rational multiplication (ms * num) / (1000 * den) without intermediate float seconds.
 */
export function msToFrames(
  ms: number,
  fps: RationalFps,
  policy: FrameRoundingPolicy = "nearest_half_up"
): number {
  if (!Number.isFinite(ms)) {
    throw new Error(`Non-finite milliseconds value: ${ms}`);
  }
  const exactNumerator = ms * fps.numerator;
  const exactDenominator = 1000 * fps.denominator;
  const ratio = exactNumerator / exactDenominator;

  if (policy === "ceil") return Math.ceil(ratio);
  if (policy === "floor") return Math.floor(ratio);
  return Math.round(ratio);
}

/**
 * Converts integer frame index at rational FPS directly to integer audio samples.
 * For 30/1 FPS at 48,000 Hz this produces exact multiples of 1,600 samples.
 */
export function frameToAudioSamples(
  frameIndex: number,
  fps: RationalFps,
  sampleRate: number
): number {
  if (!Number.isInteger(frameIndex) || frameIndex < 0) {
    throw new Error(`Frame index must be a non-negative integer, got ${frameIndex}`);
  }
  return Math.round((frameIndex * sampleRate * fps.denominator) / fps.numerator);
}

/**
 * Converts milliseconds to integer audio samples (reuses Stage 0.5 clock utility).
 * Preserves sub-frame audio accuracy without rounding to video frames.
 */
export function msToAudioSamples(ms: number, sampleRate: number): number {
  if (!Number.isFinite(ms)) {
    throw new Error(`Non-finite milliseconds value: ${ms}`);
  }
  return msToSamples48kHelper(ms, sampleRate);
}

export { compileIntegerFrameSpans };
