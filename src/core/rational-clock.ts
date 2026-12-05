import { EngineError } from "./errors.js";

/**
 * Rational timing and integer frame/sample conversion primitives (Stage 1.2).
 *
 * Scope boundary:
 * - Implements rational frame-rate representation, validation, exact reduction, and
 *   atomic deterministic frame <-> sample <-> millisecond integer/BigInt conversions.
 * - Multi-scene `cumulative_boundary` timeline compilation and transition overlap
 *   reconciliation belong to Reel Engine Stage 2.
 */

export const AUDIO_SAMPLE_RATE_HZ = 48_000 as const;

export interface RationalFrameRate {
  numerator: number;
  denominator: number;
}

export interface RationalDurationSeconds {
  numerator: number;
  denominator: number;
}

export type RationalRoundingMode = "nearest_half_up" | "floor" | "ceil";

export const SUPPORTED_RATIONAL_FRAME_RATES: readonly RationalFrameRate[] = [
  { numerator: 24, denominator: 1 },
  { numerator: 25, denominator: 1 },
  { numerator: 30, denominator: 1 },
  { numerator: 60, denominator: 1 },
  { numerator: 24000, denominator: 1001 },
  { numerator: 30000, denominator: 1001 },
  { numerator: 60000, denominator: 1001 },
] as const;

export function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export function isValidRationalFrameRate(fps: RationalFrameRate): boolean {
  return (
    Number.isSafeInteger(fps.numerator) &&
    Number.isSafeInteger(fps.denominator) &&
    fps.numerator > 0 &&
    fps.denominator > 0
  );
}

export function assertValidRationalFrameRate(fps: RationalFrameRate): void {
  if (!isValidRationalFrameRate(fps)) {
    throw new EngineError({
      code: "ERR_INVALID_RATIONAL_FPS",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: `Invalid rational frame rate: ${fps.numerator}/${fps.denominator}. Both numerator and denominator must be positive safe integers.`,
      details: { numerator: fps.numerator, denominator: fps.denominator },
    });
  }
}

export function isSupportedRationalFrameRate(fps: RationalFrameRate): boolean {
  if (!isValidRationalFrameRate(fps)) {
    return false;
  }
  const num = BigInt(fps.numerator);
  const den = BigInt(fps.denominator);
  return SUPPORTED_RATIONAL_FRAME_RATES.some(
    (supported) =>
      BigInt(supported.numerator) * den === num * BigInt(supported.denominator)
  );
}

export function reduceRational(
  numerator: bigint,
  denominator: bigint
): { numerator: number; denominator: number } {
  if (denominator === 0n) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: "Rational denominator cannot be zero.",
    });
  }
  const sign = denominator < 0n ? -1n : 1n;
  const normNum = numerator * sign;
  const normDen = denominator * sign;
  const divisor = gcdBigInt(normNum, normDen);
  const redNum = normNum / divisor;
  const redDen = normDen / divisor;

  if (
    redNum > BigInt(Number.MAX_SAFE_INTEGER) ||
    redNum < BigInt(Number.MIN_SAFE_INTEGER) ||
    redDen > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: "Reduced rational exceeds JavaScript MAX_SAFE_INTEGER.",
    });
  }

  return { numerator: Number(redNum), denominator: Number(redDen) };
}

/**
 * Exact non-negative rational integer division with deterministic rounding.
 */
export function divideRationalBigInt(
  numerator: bigint,
  denominator: bigint,
  rounding: RationalRoundingMode = "nearest_half_up"
): number {
  if (numerator < 0n || denominator <= 0n) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: `Rational division requires numerator >= 0 and denominator > 0 (got ${numerator}/${denominator}).`,
    });
  }

  const quotient = numerator / denominator;
  const remainder = numerator % denominator;

  let result = quotient;
  if (remainder > 0n) {
    if (rounding === "ceil") {
      result = quotient + 1n;
    } else if (rounding === "nearest_half_up" && remainder * 2n >= denominator) {
      result = quotient + 1n;
    }
  }

  if (result > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: `Converted integer (${result.toString()}) exceeds MAX_SAFE_INTEGER.`,
    });
  }

  return Number(result);
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: `${label} must be a non-negative safe integer, got ${value}.`,
      details: { label, value },
    });
  }
}

/**
 * Exact reduced rational duration in seconds for `frameCount` at `fps`:
 *   seconds = (frameCount * fps.denominator) / fps.numerator
 */
export function framesToDurationRationalSeconds(
  frameCount: number,
  fps: RationalFrameRate
): RationalDurationSeconds {
  assertNonNegativeInteger(frameCount, "frameCount");
  assertValidRationalFrameRate(fps);
  return reduceRational(
    BigInt(frameCount) * BigInt(fps.denominator),
    BigInt(fps.numerator)
  );
}

/**
 * Deterministic conversion from integer frame count/index to integer audio samples
 * using exact BigInt rational arithmetic:
 *   samples = round((frameIndex * sampleRateHz * fps.denominator) / fps.numerator)
 */
export function framesToAudioSamples(
  frameIndex: number,
  fps: RationalFrameRate,
  sampleRateHz: number = AUDIO_SAMPLE_RATE_HZ,
  rounding: RationalRoundingMode = "nearest_half_up"
): number {
  assertNonNegativeInteger(frameIndex, "frameIndex");
  assertNonNegativeInteger(sampleRateHz, "sampleRateHz");
  if (sampleRateHz <= 0) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: `sampleRateHz must be positive, got ${sampleRateHz}.`,
    });
  }
  assertValidRationalFrameRate(fps);

  const num = BigInt(frameIndex) * BigInt(sampleRateHz) * BigInt(fps.denominator);
  const den = BigInt(fps.numerator);
  return divideRationalBigInt(num, den, rounding);
}

/**
 * Deterministic conversion from integer audio samples to integer frames:
 *   frames = round((samples * fps.numerator) / (sampleRateHz * fps.denominator))
 */
export function audioSamplesToFrames(
  samples: number,
  fps: RationalFrameRate,
  sampleRateHz: number = AUDIO_SAMPLE_RATE_HZ,
  rounding: RationalRoundingMode = "nearest_half_up"
): number {
  assertNonNegativeInteger(samples, "samples");
  assertNonNegativeInteger(sampleRateHz, "sampleRateHz");
  if (sampleRateHz <= 0) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: `sampleRateHz must be positive, got ${sampleRateHz}.`,
    });
  }
  assertValidRationalFrameRate(fps);

  const num = BigInt(samples) * BigInt(fps.numerator);
  const den = BigInt(sampleRateHz) * BigInt(fps.denominator);
  return divideRationalBigInt(num, den, rounding);
}

/**
 * Converts integer milliseconds to integer frames using exact BigInt rational math:
 *   frames = round((integerMs * fps.numerator) / (1000 * fps.denominator))
 */
export function integerMsToFrames(
  integerMs: number,
  fps: RationalFrameRate,
  rounding: RationalRoundingMode = "nearest_half_up"
): number {
  assertNonNegativeInteger(integerMs, "integerMs");
  assertValidRationalFrameRate(fps);
  return divideRationalBigInt(
    BigInt(integerMs) * BigInt(fps.numerator),
    1000n * BigInt(fps.denominator),
    rounding
  );
}

/**
 * Converts integer milliseconds to integer audio samples using exact BigInt rational math:
 *   samples = round((integerMs * sampleRateHz) / 1000)
 */
export function integerMsToAudioSamples(
  integerMs: number,
  sampleRateHz: number = AUDIO_SAMPLE_RATE_HZ,
  rounding: RationalRoundingMode = "nearest_half_up"
): number {
  assertNonNegativeInteger(integerMs, "integerMs");
  assertNonNegativeInteger(sampleRateHz, "sampleRateHz");
  if (sampleRateHz <= 0) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: `sampleRateHz must be positive, got ${sampleRateHz}.`,
    });
  }
  return divideRationalBigInt(BigInt(integerMs) * BigInt(sampleRateHz), 1000n, rounding);
}

/**
 * Signed integer milliseconds -> signed integer audio samples via exact BigInt rational math.
 */
export function signedMsToAudioSamples(
  offsetMs: number,
  sampleRateHz: number = AUDIO_SAMPLE_RATE_HZ,
  rounding: RationalRoundingMode = "nearest_half_up"
): number {
  if (!Number.isSafeInteger(offsetMs)) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: `Signed offsetMs must be a safe integer, got ${offsetMs}.`,
      details: { offsetMs },
    });
  }
  if (offsetMs === 0) return 0;
  const mag = integerMsToAudioSamples(Math.abs(offsetMs), sampleRateHz, rounding);
  return offsetMs < 0 ? -mag : mag;
}

/**
 * Converts integer frame count to integer milliseconds using exact BigInt rational math:
 *   ms = round((frameCount * 1000 * fps.denominator) / fps.numerator)
 */
export function framesToIntegerMs(
  frameCount: number,
  fps: RationalFrameRate,
  rounding: RationalRoundingMode = "nearest_half_up"
): number {
  assertNonNegativeInteger(frameCount, "frameCount");
  assertValidRationalFrameRate(fps);
  return divideRationalBigInt(
    BigInt(frameCount) * 1000n * BigInt(fps.denominator),
    BigInt(fps.numerator),
    rounding
  );
}

/**
 * Converts non-negative finite seconds (e.g. from external captions or ASR output)
 * to deterministic integer milliseconds without floating drift beyond 1 ms precision.
 */
export function secondsToIntegerMs(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: `Seconds value must be non-negative finite number, got ${seconds}.`,
    });
  }
  return Math.round(seconds * 1000);
}

/**
 * Converts non-negative finite seconds to deterministic integer 48 kHz samples via
 * integer milliseconds -> BigInt rational multiplication.
 */
export function secondsToAudioSamples(
  seconds: number,
  sampleRateHz: number = AUDIO_SAMPLE_RATE_HZ,
  rounding: RationalRoundingMode = "nearest_half_up"
): number {
  const integerMs = secondsToIntegerMs(seconds);
  return integerMsToAudioSamples(integerMs, sampleRateHz, rounding);
}

export interface CumulativeFrameSpan {
  index: number;
  durationMs: number;
  cumulativeMs: number;
  startFrame: number;
  endFrame: number;
  durationFrames: number;
  clampedToMinOneFrame: boolean;
}

/**
 * Compiles sequential scene millisecond durations into half-open integer frame intervals
 * `[startFrame, endFrame)` under the locked `cumulative_boundary` rounding policy.
 *
 * Each scene boundary `endFrame[i]` is derived from the exact cumulative millisecond sum
 * using BigInt rational arithmetic rather than summing independently rounded durations.
 */
export function compileCumulativeFrameBoundaries(
  durationsMs: readonly number[],
  fps: RationalFrameRate,
  rounding: RationalRoundingMode = "nearest_half_up"
): CumulativeFrameSpan[] {
  assertValidRationalFrameRate(fps);
  if (durationsMs.length === 0) {
    throw new EngineError({
      code: "ERR_INVALID_TIME_CONVERSION",
      category: "timeline",
      stage: "core",
      retryable: false,
      message: "At least one duration is required for compileCumulativeFrameBoundaries.",
    });
  }

  let cumulativeMsBigInt = 0n;
  let prevEndFrame = 0;
  const spans: CumulativeFrameSpan[] = [];
  const fpsNum = BigInt(fps.numerator);
  const denScaled = 1000n * BigInt(fps.denominator);

  for (let index = 0; index < durationsMs.length; index++) {
    const durMs = durationsMs[index]!;
    if (!Number.isSafeInteger(durMs) || durMs <= 0) {
      throw new EngineError({
        code: "ERR_INVALID_TIME_CONVERSION",
        category: "timeline",
        stage: "core",
        retryable: false,
        message: `Scene duration at index ${index} must be a positive integer ms value, got ${durMs}.`,
        details: { index, durationMs: durMs },
      });
    }

    cumulativeMsBigInt += BigInt(durMs);
    const idealEndFrame = divideRationalBigInt(cumulativeMsBigInt * fpsNum, denScaled, rounding);
    const clampedToMinOneFrame = idealEndFrame <= prevEndFrame;
    const endFrame = clampedToMinOneFrame ? prevEndFrame + 1 : idealEndFrame;

    spans.push({
      index,
      durationMs: durMs,
      cumulativeMs: Number(cumulativeMsBigInt),
      startFrame: prevEndFrame,
      endFrame,
      durationFrames: endFrame - prevEndFrame,
      clampedToMinOneFrame,
    });

    prevEndFrame = endFrame;
  }

  return spans;
}
