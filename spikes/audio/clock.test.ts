import assert from "node:assert/strict";
import test from "node:test";
import {
  compileIntegerFrameSpans,
  frameToMs,
  frameToSamples,
  msToSamples,
  predictAacContainerStats,
  samplesToNearestFrame,
} from "./clock.js";

test("30 FPS and 48kHz align at exact 1600 samples per video frame", () => {
  assert.equal(frameToSamples(0, 30, 48000), 0);
  assert.equal(frameToSamples(1, 30, 48000), 1600);
  assert.equal(frameToSamples(15, 30, 48000), 24000);
  assert.equal(frameToSamples(360, 30, 48000), 576000);
  assert.equal(frameToMs(360, 30), 12000);
});

test("Sub-frame millisecond audio events keep exact sample precision without forced frame rounding", () => {
  // 1250ms sits halfway between frame 37 (1233.33ms) and frame 38 (1266.67ms)
  const samples = msToSamples(1250, 48000);
  assert.equal(samples, 60000);
  const info = samplesToNearestFrame(samples, 30, 48000);
  assert.equal(info.nearestFrame, 38);
  assert.equal(info.subFrameOffsetSamples, -800);
  assert.equal(Math.round(info.subFrameOffsetMs * 100) / 100, -16.67);
});

test("44.1kHz source resampled to 48kHz timeline preserves integer boundary math", () => {
  const srcSamples44k = msToSamples(1500, 44100);
  assert.equal(srcSamples44k, 66150);
  const targetSamples48k = msToSamples(1500, 48000);
  assert.equal(targetSamples48k, 72000);
});

test("Integer-frame sequential spans have zero cumulative drift over 1000 scenes", () => {
  const durations = Array.from({ length: 1000 }, (_, i) => (i % 5) + 1);
  const expectedTotal = durations.reduce((a, b) => a + b, 0);
  const spans = compileIntegerFrameSpans(durations);
  assert.equal(spans[spans.length - 1]?.endFrame, expectedTotal);
});

test("AAC-LC 1024-sample framing predicts small container audio duration overshoot", () => {
  const stats = predictAacContainerStats(576000, 48000, 1024); // 12.0s PCM + 1024 priming
  assert.equal(stats.pcmDurationSec, 12);
  assert.ok(stats.encodedContainerDurationSec > 12);
  assert.ok(stats.paddingDeltaMs > 0 && stats.paddingDeltaMs < 45);
});
