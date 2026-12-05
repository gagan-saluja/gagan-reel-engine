import assert from "node:assert/strict";
import test from "node:test";
import { EngineError } from "../../src/core/errors.js";
import {
  AUDIO_SAMPLE_RATE_HZ,
  audioSamplesToFrames,
  framesToAudioSamples,
  framesToDurationRationalSeconds,
  framesToIntegerMs,
  integerMsToAudioSamples,
  integerMsToFrames,
  isSupportedRationalFrameRate,
  isValidRationalFrameRate,
  reduceRational,
} from "../../src/core/rational-clock.js";

test("1. Integer and NTSC rational frame rates validate cleanly", () => {
  assert.equal(isValidRationalFrameRate({ numerator: 30, denominator: 1 }), true);
  assert.equal(isValidRationalFrameRate({ numerator: 30000, denominator: 1001 }), true);
  assert.equal(isSupportedRationalFrameRate({ numerator: 24, denominator: 1 }), true);
  assert.equal(isSupportedRationalFrameRate({ numerator: 25, denominator: 1 }), true);
  assert.equal(isSupportedRationalFrameRate({ numerator: 30, denominator: 1 }), true);
  assert.equal(isSupportedRationalFrameRate({ numerator: 60, denominator: 1 }), true);
  assert.equal(isSupportedRationalFrameRate({ numerator: 30000, denominator: 1001 }), true);
  assert.equal(isSupportedRationalFrameRate({ numerator: 60000, denominator: 1001 }), true);

  // Equivalent rational ratio (e.g. 60/2 == 30/1) is accepted
  assert.equal(isSupportedRationalFrameRate({ numerator: 60, denominator: 2 }), true);
});

test("2. Invalid denominators, non-integers, non-positive and unsupported rates fail", () => {
  const invalidFpsList = [
    { numerator: 30, denominator: 0 },
    { numerator: 0, denominator: 1 },
    { numerator: -30, denominator: 1 },
    { numerator: 30, denominator: -1 },
    { numerator: 29.97, denominator: 1 },
    { numerator: Number.NaN, denominator: 1 },
    { numerator: Number.POSITIVE_INFINITY, denominator: 1 },
  ];

  for (const fps of invalidFpsList) {
    assert.equal(isValidRationalFrameRate(fps), false);
    assert.throws(
      () => framesToAudioSamples(10, fps),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_INVALID_RATIONAL_FPS"
    );
  }

  // Valid ratio shape, but unsupported production frame rate
  assert.equal(isValidRationalFrameRate({ numerator: 17, denominator: 1 }), true);
  assert.equal(isSupportedRationalFrameRate({ numerator: 17, denominator: 1 }), false);
});

test("3. Exact rational conversions produce deterministic BigInt integer arithmetic without float drift", () => {
  const fps30 = { numerator: 30, denominator: 1 };
  const fps24 = { numerator: 24, denominator: 1 };
  const fpsNtsc = { numerator: 30000, denominator: 1001 };

  assert.equal(AUDIO_SAMPLE_RATE_HZ, 48000);
  assert.equal(framesToAudioSamples(1, fps30), 1600);
  assert.equal(framesToAudioSamples(555, fps30), 888000);
  assert.equal(audioSamplesToFrames(888000, fps30), 555);

  assert.equal(framesToAudioSamples(1, fps24), 2000);
  assert.equal(integerMsToFrames(1000, fps30), 30);
  assert.equal(integerMsToAudioSamples(250), 12000);
  assert.equal(framesToIntegerMs(45, fps30), 1500);

  // NTSC 30000/1001: 1000 frames -> exact reduced rational seconds 1000 * 1001 / 30000 = 1001/30
  assert.deepEqual(framesToDurationRationalSeconds(1000, fpsNtsc), {
    numerator: 1001,
    denominator: 30,
  });

  // 30000 frames @ 30000/1001 = exact 1001 seconds = 48,048,000 samples (no rounding drift)
  assert.equal(framesToAudioSamples(30000, fpsNtsc), 48_048_000);
  assert.equal(audioSamplesToFrames(48_048_000, fpsNtsc), 30000);

  assert.deepEqual(reduceRational(90n, 3n), { numerator: 30, denominator: 1 });
});

test("4. Negative or non-integer conversion arguments throw ERR_INVALID_TIME_CONVERSION", () => {
  const fps30 = { numerator: 30, denominator: 1 };
  assert.throws(
    () => framesToAudioSamples(-1, fps30),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_INVALID_TIME_CONVERSION"
  );
  assert.throws(
    () => integerMsToFrames(12.5, fps30),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_INVALID_TIME_CONVERSION"
  );
  assert.throws(
    () => reduceRational(1n, 0n),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_INVALID_TIME_CONVERSION"
  );
});
