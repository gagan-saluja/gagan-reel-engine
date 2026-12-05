import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { serializeCanonicalJson, sha256Canonical } from "./canonical-json.js";
import { compileTimeline } from "./compiler.js";
import { frameToAudioSamples, msToFrames } from "./rational-clock.js";
import type { MockProductionSpecV1Spike } from "./types.js";

const FIXTURE_PATH = resolve(process.cwd(), "fixtures/timeline/mock-infographic-reel.v1.json");

function loadFixture(): MockProductionSpecV1Spike {
  return JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as MockProductionSpecV1Spike;
}

test("1. Compiles valid multi-segment fixture with exact frame boundaries and provenance", () => {
  const fixture = loadFixture();
  const res = compileTimeline(fixture);
  assert.equal(res.ok, true);
  assert.ok(res.ir && res.canonicalJson && res.irHash);

  const ir = res.ir;
  assert.equal(ir.schemaVersion, "timeline-ir-v1-spike");
  assert.equal(ir.outputProfile.totalFrames, 555);
  assert.equal(ir.outputProfile.totalAudioSamples, 888000);
  assert.equal(ir.scenes[0]?.startFrame, 0);
  assert.equal(ir.scenes[ir.scenes.length - 1]?.endFrame, 555);

  // Verify contiguous half-open [startFrame, endFrame) intervals
  for (let i = 0; i < ir.scenes.length; i++) {
    const scn = ir.scenes[i]!;
    assert.equal(scn.endFrame - scn.startFrame, scn.durationFrames);
    if (i > 0) {
      assert.equal(scn.startFrame, ir.scenes[i - 1]!.endFrame);
    }
  }

  // Case A: 1 segment (seg-02) expands into 3 scenes
  const seg02Scenes = ir.provenance.segmentToSceneMap["seg-02"] ?? [];
  assert.equal(seg02Scenes.length, 3);
  for (const scnId of seg02Scenes) {
    const scn = ir.scenes.find((s) => s.sceneId === scnId);
    assert.deepEqual(scn?.sourceSegmentIds, ["seg-02"]);
  }

  // Case B: 2 segments (seg-03 + seg-04) merge into 1 comparison scene
  const compScene = ir.scenes.find((s) => s.blueprintId === "bp-03-comparison");
  assert.ok(compScene);
  assert.deepEqual(compScene.sourceSegmentIds, ["seg-03", "seg-04"]);
  assert.deepEqual(compScene.sourceScriptSectionIds, ["sec-03", "sec-04"]);
});

test("2. Preserves audio sample offsets, trims, sub-frame offsets, exact end boundary, and silence gap", () => {
  const fixture = loadFixture();
  const res = compileTimeline(fixture);
  assert.equal(res.ok, true);
  const ir = res.ir!;

  const vo1 = ir.audioClips.find((c) => c.sourceClipId === "vo-main-a");
  assert.ok(vo1);
  assert.equal(vo1.startSample, 0);
  assert.equal(vo1.trimStartSample, 12000); // 250ms @ 48kHz
  assert.equal(vo1.durationSamples, 499200); // 10400ms @ 48kHz

  const vo2 = ir.audioClips.find((c) => c.sourceClipId === "vo-main-b");
  assert.ok(vo2);
  assert.equal(vo2.startSample, 532800); // 11100ms @ 48kHz
  assert.equal(vo2.endSample, 888000); // ends exactly at timeline boundary

  // Sub-frame SFX at 120ms -> 5760 samples (between frame 3=4800 and frame 4=6400)
  const sfxHook = ir.audioClips.find((c) => c.sourceClipId === "sfx-hook");
  assert.ok(sfxHook);
  assert.equal(sfxHook.startSample, 5760);
  assert.ok(sfxHook.startSample % 1600 !== 0);

  // Gap between vo-main-a (end 499200) and vo-main-b (start 532800) = 33600 samples (700ms)
  assert.ok(ir.diagnostics.some((d) => d.code === "VO_SILENCE_GAP"));
  assert.ok(ir.diagnostics.some((d) => d.code === "SUBFRAME_AUDIO_OFFSET"));
});

test("3. Detects overlapping same-role audio clips", () => {
  const fixture = loadFixture();
  fixture.audioClips.push({
    id: "sfx-overlap-pop",
    assetId: "asset-sfx-pop",
    role: "sfx",
    startMs: 10800, // overlaps sfx-transition (10650..11300)
    trimStartMs: 0,
    durationMs: 250,
    volume: 0.4,
    fadeInMs: 0,
    fadeOutMs: 0,
    muted: false,
  });
  const res = compileTimeline(fixture);
  assert.equal(res.ok, true);
  assert.ok(res.diagnostics.some((d) => d.code === "AUDIO_OVERLAP_DETECTED"));
});

test("4. Compiles deterministically regardless of input array shuffling or object key order", () => {
  const f1 = loadFixture();
  const f2 = loadFixture();

  // Reverse input arrays with explicit order fields & reverse key order in params
  f2.sceneBlueprints = [...f2.sceneBlueprints].reverse();
  f2.assets = [...f2.assets].reverse();
  f2.audioClips = [...f2.audioClips].reverse();
  f2.scriptSections = [...f2.scriptSections].reverse();
  const hookBp = f2.sceneBlueprints.find((b) => b.id === "bp-01-hook")!;
  hookBp.params = {
    accentPhrase: hookBp.params.accentPhrase,
    headline: hookBp.params.headline,
    kicker: hookBp.params.kicker,
  };

  const r1 = compileTimeline(f1);
  const r2 = compileTimeline(f2);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.canonicalJson, r2.canonicalJson);
  assert.equal(r1.irHash, r2.irHash);
  assert.deepEqual(
    r1.ir!.scenes.map((s) => s.sceneId),
    r2.ir!.scenes.map((s) => s.sceneId)
  );
});

test("5. Canonical JSON serializer rejects undefined, NaN, and Infinity", () => {
  assert.throws(() => serializeCanonicalJson({ a: undefined }), /undefined/);
  assert.throws(() => serializeCanonicalJson({ a: Number.NaN }), /non-finite/);
  assert.throws(() => serializeCanonicalJson({ a: Number.POSITIVE_INFINITY }), /non-finite/);
  const h1 = sha256Canonical({ b: 2, a: { y: 1, x: 0 } });
  const h2 = sha256Canonical({ a: { x: 0, y: 1 }, b: 2 });
  assert.equal(h1.canonicalJson, h2.canonicalJson);
  assert.equal(h1.sha256, h2.sha256);
});

test("6. Supports 24, 25, 30, and 60 FPS and explicit fractional rounding policies", () => {
  for (const num of [24, 25, 30, 60]) {
    const fixture = loadFixture();
    fixture.outputProfile.fps = { numerator: num, denominator: 1 };
    const res = compileTimeline(fixture);
    assert.equal(res.ok, true);
    const ir = res.ir!;
    const sumSceneFrames = ir.scenes.reduce((s, sc) => s + sc.durationFrames, 0);
    assert.equal(ir.outputProfile.totalFrames, sumSceneFrames);
    assert.equal(ir.scenes[ir.scenes.length - 1]!.endFrame, ir.outputProfile.totalFrames);
    assert.equal(
      frameToAudioSamples(ir.outputProfile.totalFrames, { numerator: num, denominator: 1 }, 48000),
      ir.outputProfile.totalAudioSamples
    );
  }

  // Verify exact frame totals on 30 & 60 FPS (exact multiples of 100ms) vs 24 FPS per-scene rounding
  const f30 = loadFixture();
  assert.equal(compileTimeline(f30).ir!.outputProfile.totalFrames, 555);
  const f60 = loadFixture();
  f60.outputProfile.fps = { numerator: 60, denominator: 1 };
  assert.equal(compileTimeline(f60).ir!.outputProfile.totalFrames, 1110);
  const f24 = loadFixture();
  f24.outputProfile.fps = { numerator: 24, denominator: 1 };
  // 77 + 58 + 60 + 72 + 137 + 41 = 445 frames (demonstrating per-scene quantization vs 444)
  assert.equal(compileTimeline(f24).ir!.outputProfile.totalFrames, 445);

  // 1050ms at 24fps = 25.2 frames
  assert.equal(msToFrames(1050, { numerator: 24, denominator: 1 }, "nearest_half_up"), 25);
  assert.equal(msToFrames(1050, { numerator: 24, denominator: 1 }, "ceil"), 26);
  assert.equal(msToFrames(1050, { numerator: 24, denominator: 1 }, "floor"), 25);

  // 1030ms at 24fps = 24.72 frames
  assert.equal(msToFrames(1030, { numerator: 24, denominator: 1 }, "nearest_half_up"), 25);
  assert.equal(msToFrames(1030, { numerator: 24, denominator: 1 }, "floor"), 24);
});

test("7. Long 500-scene sequence has zero cumulative frame drift across 24/25/30/60 FPS", () => {
  for (const num of [24, 25, 30, 60]) {
    const base = loadFixture();
    base.outputProfile.fps = { numerator: num, denominator: 1 };
    base.segments = [{ id: "seg-long", order: 1, mode: "text_card", purpose: "stress", scriptSectionId: "sec-01", estimatedDurationMs: 500000, visualDirection: "stress" }];
    base.scriptSections = [{ id: "sec-01", order: 1, role: "body", text: "Hello" }];
    base.syntheticWordTimings = [{ start: 0.1, end: 0.5, word: "Hello" }];
    base.audioClips = [];
    // 500 scenes of 1000ms each = 500,000ms exact -> 500 * num frames exact
    base.sceneBlueprints = Array.from({ length: 500 }, (_, i) => ({
      id: `bp-${String(i + 1).padStart(3, "0")}`,
      order: i + 1,
      sceneType: "text_card",
      sourceSegmentIds: ["seg-long"],
      sourceScriptSectionIds: ["sec-01"],
      durationMs: 1000,
      params: { index: i },
    }));

    const res = compileTimeline(base);
    assert.equal(res.ok, true);
    assert.equal(res.ir!.outputProfile.totalFrames, 500 * num);
    assert.equal(res.ir!.scenes[499]!.endFrame, 500 * num);
  }
});

test("8. Hard errors and warnings catch all invalid structural and boundary cases", () => {
  // Negative duration
  {
    const f = loadFixture();
    f.sceneBlueprints[0]!.durationMs = -100;
    const res = compileTimeline(f);
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.severity === "error" && d.code === "NEGATIVE_OR_ZERO_DURATION"));
  }

  // Missing reference
  {
    const f = loadFixture();
    f.sceneBlueprints[0]!.sourceSegmentIds = ["seg-nonexistent"];
    const res = compileTimeline(f);
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.severity === "error" && d.code === "MISSING_REFERENCE"));
  }

  // Unmapped segment
  {
    const f = loadFixture();
    f.segments.push({
      id: "seg-orphan",
      order: 99,
      mode: "text_card",
      purpose: "orphan",
      scriptSectionId: "sec-01",
      estimatedDurationMs: 1000,
      visualDirection: "none",
    });
    const res = compileTimeline(f);
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.severity === "error" && d.code === "UNMAPPED_SEGMENT"));
  }

  // Scene duration inconsistency warning
  {
    const f = loadFixture();
    f.segments[0]!.estimatedDurationMs = 1000; // scene is 3200ms (>35% mismatch)
    const res = compileTimeline(f);
    assert.equal(res.ok, true);
    assert.ok(res.diagnostics.some((d) => d.severity === "warning" && d.code === "SCENE_DURATION_MISMATCH"));
  }

  // Caption outside timeline
  {
    const f = loadFixture();
    f.syntheticWordTimings.push({ start: 18.6, end: 19.2, word: "overflow" });
    const res = compileTimeline(f);
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.severity === "error" && d.code === "CAPTION_OUTSIDE_TIMELINE"));
  }

  // Audio clip exceeding timeline
  {
    const f = loadFixture();
    f.audioClips[1]!.durationMs = 8000; // 11100 + 8000 = 19100ms > 18500ms
    const res = compileTimeline(f);
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.severity === "error" && d.code === "AUDIO_CLIP_EXCEEDS_TIMELINE"));
  }

  // Duplicate IDs
  {
    const f = loadFixture();
    f.sceneBlueprints.push({ ...f.sceneBlueprints[0]! });
    const res = compileTimeline(f);
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.severity === "error" && d.code === "DUPLICATE_ID"));
  }

  // Unsupported / invalid frame rates
  for (const badFps of [
    { numerator: 29.97, denominator: 1 },
    { numerator: 0, denominator: 1 },
    { numerator: 45, denominator: 1 },
  ]) {
    const f = loadFixture();
    f.outputProfile.fps = badFps;
    const res = compileTimeline(f);
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.severity === "error" && d.code === "UNSUPPORTED_FPS"));
  }
});
