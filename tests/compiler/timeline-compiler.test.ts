import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ingestLocalAsset } from "../../src/assets/index.js";
import type { EngineProjectSpecV1, SpeechAlignmentV1 } from "../../src/contracts/index.js";
import {
  AUDIO_SAMPLE_RATE_HZ,
  compileCumulativeFrameBoundaries,
  framesToAudioSamples,
  integerMsToFrames,
} from "../../src/core/rational-clock.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";
import { compileAndPersistTimeline, compileProjectTimeline } from "../../src/compiler/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  ExternalTimingSpeechProvider,
  InjectedSpeechProvider,
  alignAndPersistNarrationAsset,
  alignNarrationToSpeech,
} from "../../src/speech/index.js";

const SHA_VO = "1".repeat(64);
const SHA_BGM = "2".repeat(64);
const SHA_SFX = "3".repeat(64);
const SHA_IMG = "4".repeat(64);

function makeSpeechFixture(): SpeechAlignmentV1 {
  const words = [
    { text: "Stop", startSec: 0.1, endSec: 0.35, confidence: 0.96 },
    { text: "guessing.", startSec: 0.4, endSec: 0.85, confidence: 0.95 },
    { text: "Measure", startSec: 1.5, endSec: 1.9, confidence: 0.93 },
    { text: "every", startSec: 1.95, endSec: 2.25, confidence: 0.91 },
    { text: "frame.", startSec: 2.3, endSec: 2.8, confidence: 0.94 },
    { text: "Ship", startSec: 3.1, endSec: 3.4, confidence: 0.92 },
    { text: "deterministic", startSec: 3.45, endSec: 4.1, confidence: 0.9 },
    { text: "reels", startSec: 4.15, endSec: 4.5, confidence: 0.95 },
    { text: "now.", startSec: 4.55, endSec: 4.9, confidence: 0.97 },
  ];

  return alignNarrationToSpeech({
    audioAssetSha256: SHA_VO,
    audioDurationMs: 5200,
    language: "en",
    scriptSections: [
      { sectionKey: "hook", text: "Stop guessing." },
      { sectionKey: "metrics", text: "Measure every frame." },
      { sectionKey: "cta", text: "Ship deterministic reels now." },
    ],
    recognition: {
      providerId: "test-asr",
      providerKind: "injected_mock",
      modelId: "small",
      computeType: "int8",
      capabilities: {
        providerId: "test-asr",
        providerKind: "injected_mock",
        wordTimestamps: true,
        segmentTimestamps: true,
        confidenceScores: true,
        languageDetection: true,
        supportedLanguages: ["en", "hi", "hinglish"],
      },
      detectedLanguage: "en",
      text: words.map((w) => w.text).join(" "),
      segments: [{ text: "all", startSec: 0.1, endSec: 4.9 }],
      words,
    },
  });
}

function makeBaseSpec(): EngineProjectSpecV1 {
  return {
    schemaVersion: "engine-project-spec.v1",
    projectId: "proj-stage2-001",
    runMode: "draft_preview",
    origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
    output: {
      productionProfileId: "reel-vertical-1080x1920-30fps",
      stylePackId: "clean-tech-dark",
      language: "en",
    },
    resolvedAssets: {
      "vo-main": {
        engineAssetId: "ast-vo-1",
        sha256: SHA_VO,
        kind: "audio",
        mimeType: "audio/wav",
        durationMs: 5200,
        sampleRateHz: 48000,
        channels: 2,
      },
      "bgm-bed": {
        engineAssetId: "ast-bgm-1",
        sha256: SHA_BGM,
        kind: "audio",
        mimeType: "audio/mpeg",
        durationMs: 12000,
        sampleRateHz: 48000,
        channels: 2,
      },
      "sfx-pop": {
        engineAssetId: "ast-sfx-1",
        sha256: SHA_SFX,
        kind: "audio",
        mimeType: "audio/wav",
        durationMs: 400,
        sampleRateHz: 48000,
        channels: 2,
      },
      "img-chart": {
        engineAssetId: "ast-img-1",
        sha256: SHA_IMG,
        kind: "image",
        mimeType: "image/png",
        width: 1080,
        height: 1080,
      },
    },
    narration: {
      mode: "audio_with_asr",
      audioAssetId: "ast-vo-1",
      externalTimingAssetId: null,
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections: [
        { sectionKey: "hook", sectionType: "hook", text: "Stop guessing." },
        { sectionKey: "metrics", sectionType: "body", text: "Measure every frame." },
        { sectionKey: "cta", sectionType: "cta", text: "Ship deterministic reels now." },
      ],
    },
    segments: [
      {
        segmentId: "seg-hook",
        order: 0,
        mode: "voice_over",
        scriptSectionKey: "hook",
        narrationText: "Stop guessing.",
        visualDirection: "Bold hook title",
        onScreenText: "STOP GUESSING",
        estimatedDurationMs: 1500,
        assetRefs: [],
      },
      {
        segmentId: "seg-metrics",
        order: 1,
        mode: "carousel_slide",
        scriptSectionKey: "metrics",
        narrationText: "Measure every frame.",
        visualDirection: "Expand 1 segment into 2 infographic scenes",
        onScreenText: "48kHz + FRAMES",
        estimatedDurationMs: 1600,
        assetRefs: [{ engineAssetId: "ast-img-1", role: "brand_visual" }],
      },
      {
        segmentId: "seg-cta",
        order: 2,
        mode: "text_card",
        scriptSectionKey: "cta",
        narrationText: "Ship deterministic reels now.",
        visualDirection: "Endcard",
        onScreenText: "SHIP DETERMINISTIC",
        estimatedDurationMs: 2100,
        assetRefs: [],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "dir-hook",
        sourceSegmentIds: ["seg-hook"],
        sceneType: "hook-kinetic-title",
        timingAnchor: { kind: "phrase_range", startSectionKey: "hook" },
        transitionAfter: null,
        props: { headline: "Stop Guessing", emphasisWord: "Guessing" },
      },
      // 1 -> N expansion: two infographic scenes mapped from seg-metrics
      {
        directiveId: "dir-metric-stat",
        sourceSegmentIds: ["seg-metrics"],
        sceneType: "metric-highlight",
        timingAnchor: { kind: "explicit_ms", durationMs: 800 },
        transitionAfter: null,
        props: { label: "Audio Clock", value: "48,000", unit: "Hz" },
      },
      {
        directiveId: "dir-metric-media",
        sourceSegmentIds: ["seg-metrics"],
        sceneType: "media-asset-showcase",
        timingAnchor: { kind: "explicit_ms", durationMs: 800 },
        transitionAfter: null,
        props: { assetId: "ast-img-1", overlayTitle: "Frame Exact", fitMode: "contain", muted: true },
      },
      {
        directiveId: "dir-cta",
        sourceSegmentIds: ["seg-cta"],
        sceneType: "cta-endcard",
        timingAnchor: { kind: "fill_remaining" },
        transitionAfter: null,
        props: { headline: "Ship Deterministic Reels", ctaText: "Follow for Stage 3" },
      },
    ],
    audioMix: {
      bgm: {
        engineAssetId: "ast-bgm-1",
        gainDb: -18,
        fadeInMs: 250,
        fadeOutMs: 500,
        ducking: { enabled: true, duckGainDb: -12, thresholdDb: -24, attackMs: 20, releaseMs: 250 },
      },
      sfx: [
        {
          id: "sfx-hook-pop",
          engineAssetId: "ast-sfx-1",
          anchor: { kind: "absolute_ms", timelineMs: 120 }, // sub-frame offset @ 30 FPS
          gainDb: -6,
        },
        {
          id: "sfx-word-ship",
          engineAssetId: "ast-sfx-1",
          anchor: { kind: "word_match", phrase: "Ship", offsetMs: 0 },
          gainDb: -8,
        },
      ],
    },
    captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
  };
}

test("1. Compiles narration-led infographic reel with 1->N scenes, captions, ducked BGM, and sub-frame SFX", () => {
  const alignment = makeSpeechFixture();
  const res = compileProjectTimeline({ spec: makeBaseSpec(), speechAlignment: alignment });

  assert.equal(res.ok, true);
  if (!res.ok) return;

  const ir = res.ir;
  assert.equal(ir.irVersion, "timeline-ir.v1");
  assert.equal(ir.determinism.roundingPolicy, "cumulative_boundary");
  assert.equal(ir.video.totalFrames, 156); // 5200 ms @ 30 FPS = exact 156 frames
  assert.equal(ir.audio.totalSamples, 156 * 1600);
  assert.equal(ir.scenes.length, 4);
  assert.equal(ir.provenance.segmentToSceneMap["seg-metrics"]!.length, 2);

  // Verify half-open contiguous frames across all scenes
  for (let i = 0; i < ir.scenes.length; i++) {
    const s = ir.scenes[i]!;
    assert.equal(s.endFrame - s.startFrame, s.durationFrames);
    if (i > 0) assert.equal(s.startFrame, ir.scenes[i - 1]!.endFrame);
  }

  // Captions synchronized and bounded
  assert.ok(ir.captions.length >= 3);
  for (const cue of ir.captions) {
    assert.ok(cue.startFrame < cue.endFrame && cue.endFrame <= ir.video.totalFrames);
  }

  // BGM ducking and sub-frame SFX preserved
  const bgm = ir.audioClips.find((c) => c.track === "bgm");
  assert.ok(bgm?.duckingTarget?.sidechainTrack === "narration");
  const sfxPop = ir.audioClips.find((c) => c.clipId.includes("sfx-hook-pop"));
  assert.equal(sfxPop?.timelineStartSample, Math.round((120 * 48000) / 1000)); // 5760 samples
  assert.equal(sfxPop?.anchorFrame, 4); // nearest frame to 5760/1600 = 3.6
  assert.ok(res.diagnostics.some((d) => d.code === "SUBFRAME_AUDIO_OFFSET"));
});

test("2. Compiles deterministically regardless of key insertion order or shuffled input directives/segments/assets", () => {
  const alignment = makeSpeechFixture();
  const s1 = makeBaseSpec();
  const s2: EngineProjectSpecV1 = {
    ...makeBaseSpec(),
    projectId: "different-runtime-project-id",
    segments: [...s1.segments].reverse(),
    resolvedAssets: {
      "img-chart": s1.resolvedAssets["img-chart"]!,
      "sfx-pop": s1.resolvedAssets["sfx-pop"]!,
      "bgm-bed": s1.resolvedAssets["bgm-bed"]!,
      "vo-main": s1.resolvedAssets["vo-main"]!,
    },
  };

  // Same sceneDirectives order (semantic) + shuffled properties / segments / resolvedAssets order
  const r1 = compileProjectTimeline({ spec: s1, speechAlignment: alignment });
  const r2 = compileProjectTimeline({ spec: s2, speechAlignment: alignment });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  if (!r1.ok || !r2.ok) return;

  // Input content hash and compiled video/scenes/captions/audio remain identical when runtime projectId differs
  assert.equal(r1.inputContentHash, r2.inputContentHash);
  assert.deepEqual(r1.ir.scenes, r2.ir.scenes);
  assert.deepEqual(r1.ir.captions, r2.ir.captions);
  assert.deepEqual(r1.ir.audioClips, r2.ir.audioClips);
  assert.notEqual(r1.irHash, r2.irHash);

  // Same projectId with shuffled segments & resolvedAssets keys produces identical irHash & canonicalJson
  const s3: EngineProjectSpecV1 = {
    ...s2,
    projectId: s1.projectId,
  };
  const r3 = compileProjectTimeline({ spec: s3, speechAlignment: alignment });
  assert.equal(r3.ok, true);
  if (!r3.ok) return;
  assert.equal(r1.inputContentHash, r3.inputContentHash);
  assert.equal(r1.irHash, r3.irHash);
  assert.equal(r1.canonicalJson, r3.canonicalJson);
});

test("3. Supports N->1 merged segments, intentional pause-beat, transition overlap subtraction, and rejects invalid inputs", () => {
  const alignment = makeSpeechFixture();
  const mergedSpec = makeBaseSpec();
  mergedSpec.segments = [
    {
      segmentId: "seg-a",
      order: 0,
      mode: "voice_over",
      scriptSectionKey: "hook",
      narrationText: "Stop guessing.",
      visualDirection: null,
      onScreenText: null,
      estimatedDurationMs: 1000,
      assetRefs: [],
    },
    {
      segmentId: "seg-b",
      order: 1,
      mode: "text_card",
      scriptSectionKey: "metrics",
      narrationText: "Measure every frame.",
      visualDirection: null,
      onScreenText: null,
      estimatedDurationMs: 1200,
      assetRefs: [{ engineAssetId: "ast-img-1", role: "reference" }],
    },
  ];
  mergedSpec.sceneDirectives = [
    {
      directiveId: "dir-compare",
      sourceSegmentIds: ["seg-a", "seg-b"],
      sceneType: "data-stat-comparison",
      timingAnchor: { kind: "explicit_ms", durationMs: 2500 },
      transitionAfter: { type: "fade", durationMs: 200 },
      props: {
        heading: "Sync Comparison",
        leftLabel: "Remotion Only",
        leftValue: "+41ms",
        rightLabel: "Hybrid C",
        rightValue: "-2ms",
        highlightSide: "right",
      },
    },
    {
      directiveId: "dir-pause",
      sourceSegmentIds: ["seg-b"],
      sceneType: "pause-beat",
      timingAnchor: { kind: "explicit_ms", durationMs: 2900 },
      transitionAfter: null,
      props: { label: "Breath Beat", visualHold: "minimal" },
    },
  ];

  // With 200ms fade overlap @ 30fps (6 frames overlap):
  // Scene 0 = [0, 75), Scene 1 = [69, 156) -> total 156 frames (5200ms matches narration 5200ms!)
  const compiledOverlap = compileProjectTimeline({
    spec: mergedSpec,
    speechAlignment: alignment,
    transitionOverlapPolicy: "overlap_subtracted",
  });
  assert.equal(compiledOverlap.ok, true);
  if (compiledOverlap.ok) {
    assert.equal(compiledOverlap.ir.scenes[0]!.transitionOut?.durationFrames, 6);
    assert.equal(compiledOverlap.ir.scenes[1]!.transitionIn?.durationFrames, 6);
    assert.equal(compiledOverlap.ir.scenes[1]!.startFrame, 69);
    assert.equal(compiledOverlap.ir.scenes[1]!.endFrame, 156);
    assert.deepEqual(compiledOverlap.ir.provenance.sceneToSegmentMap["scn_001_dir-compare"], [
      "seg-a",
      "seg-b",
    ]);
  }

  // Error cases: missing alignment, unknown sceneType, invalid props, missing asset, unmapped segment
  const missingAlignRes = compileProjectTimeline({ spec: makeBaseSpec(), speechAlignment: null });
  assert.equal(missingAlignRes.ok, false);
  if (!missingAlignRes.ok) {
    assert.equal(missingAlignRes.errors[0]!.code, "ERR_EMPTY_NARRATION_FOR_REQUIRED_MODE");
  }

  const badSceneSpec = makeBaseSpec();
  badSceneSpec.sceneDirectives[0]!.sceneType = "nonexistent-scene";
  const badSceneRes = compileProjectTimeline({ spec: badSceneSpec, speechAlignment: alignment });
  assert.equal(badSceneRes.ok, false);
  if (!badSceneRes.ok) {
    assert.equal(badSceneRes.errors[0]!.code, "ERR_UNKNOWN_SCENE_TYPE");
  }

  const missingAssetSpec = makeBaseSpec();
  delete missingAssetSpec.resolvedAssets["img-chart"];
  const missingAssetRes = compileProjectTimeline({
    spec: missingAssetSpec,
    speechAlignment: alignment,
  });
  assert.equal(missingAssetRes.ok, false);
  if (!missingAssetRes.ok) {
    assert.equal(missingAssetRes.errors[0]!.code, "ERR_ASSET_MISSING");
  }
});

test("4. Cumulative boundary rounding prevents 24 FPS drift over 500 scenes and supports 24000/1001 & 30000/1001 fractional FPS", () => {
  // Verify exact rational cumulative rounding on Stage 0.6's 18510 ms @ 24 FPS case
  // 18510 ms * 24 / 1000 = 444.24 -> 444 frames (whereas independent scene rounding drifted to 445)
  const durations = [455, 455, 455, 455, 16690]; // sums to 18510 ms
  const spans = compileCumulativeFrameBoundaries(durations, { numerator: 24, denominator: 1 });
  const total24 = spans[spans.length - 1]!.endFrame;
  assert.equal(total24, 444);

  // 500-scene long sequence cumulative accuracy check across 24/1 and NTSC 30000/1001 & 24000/1001
  const manyDurations = Array.from({ length: 500 }, (_, i) => (i % 2 === 0 ? 417 : 416)); // sum = 208,250 ms
  const expectedTotalMs = manyDurations.reduce((a, b) => a + b, 0);

  for (const fps of [
    { numerator: 24, denominator: 1 },
    { numerator: 24000, denominator: 1001 },
    { numerator: 30000, denominator: 1001 },
  ]) {
    const seq = compileCumulativeFrameBoundaries(manyDurations, fps);
    const actualFrames = seq[seq.length - 1]!.endFrame;
    const expectedFramesFromTotal = integerMsToFrames(expectedTotalMs, fps);
    assert.equal(actualFrames, expectedFramesFromTotal);
  }

  // Full compiler run with 30000/1001 NTSC profile
  const ntscSpec = makeBaseSpec();
  ntscSpec.output.productionProfileId = "reel-vertical-1080x1920-ntsc";
  const ntscRes = compileProjectTimeline({ spec: ntscSpec, speechAlignment: makeSpeechFixture() });
  assert.equal(ntscRes.ok, true);
  if (ntscRes.ok) {
    assert.deepEqual(ntscRes.ir.video.fps, { numerator: 30000, denominator: 1001 });
    assert.equal(
      ntscRes.ir.audio.totalSamples,
      framesToAudioSamples(ntscRes.ir.video.totalFrames, ntscRes.ir.video.fps, AUDIO_SAMPLE_RATE_HZ)
    );
  }
});

test("5. Full Stage 1 -> Stage 2 end-to-end integration persists asset, alignment, style snapshot, and compiled timeline in SQLite", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-stage2-e2e-"));
  const dataDir = join(tempRoot, "engine-data");
  const pngPath = join(tempRoot, "slide.png");

  const ffRes = spawnSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "color=c=0x0B1120:s=1080x1920:d=0.1", "-frames:v", "1", pngPath],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(ffRes.status, 0);

  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);

    const voIngest = await ingestLocalAsset(repos.assets, {
      dataDir,
      sourcePath: resolve(process.cwd(), "fixtures/audio/vo-1.wav"),
    });
    const bgmIngest = await ingestLocalAsset(repos.assets, {
      dataDir,
      sourcePath: resolve(process.cwd(), "fixtures/audio/music-bed.mp3"),
    });
    const imgIngest = await ingestLocalAsset(repos.assets, {
      dataDir,
      sourcePath: pngPath,
    });

    const scriptSections = [
      { sectionKey: "hook", text: "Automated local pipeline." },
      { sectionKey: "body", text: "Zero cloud lock in." },
    ];

    const alignmentRun = await alignAndPersistNarrationAsset({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      audioAssetId: voIngest.asset.id,
      language: "en",
      scriptSections,
      provider: new InjectedSpeechProvider({
        modelId: "small",
        computeType: "int8",
        detectedLanguage: "en",
        text: "Automated local pipeline Zero cloud lock in",
        segments: [{ text: "Automated local pipeline Zero cloud lock in", startSec: 0.1, endSec: 3.5 }],
        words: [
          { text: "Automated", startSec: 0.1, endSec: 0.6, confidence: 0.96 },
          { text: "local", startSec: 0.65, endSec: 1.0, confidence: 0.95 },
          { text: "pipeline", startSec: 1.05, endSec: 1.6, confidence: 0.94 },
          { text: "Zero", startSec: 2.0, endSec: 2.35, confidence: 0.93 },
          { text: "cloud", startSec: 2.4, endSec: 2.75, confidence: 0.95 },
          { text: "lock", startSec: 2.8, endSec: 3.1, confidence: 0.92 },
          { text: "in", startSec: 3.15, endSec: 3.5, confidence: 0.97 },
        ],
      }),
    });

    const project = repos.projects.createProject({
      id: "proj-e2e-stage2",
      title: "Stage 2 Real Persistence E2E",
      originKind: "standalone_spec",
      runMode: "draft_preview",
    });

    const spec: EngineProjectSpecV1 = {
      schemaVersion: "engine-project-spec.v1",
      projectId: project.id,
      runMode: "draft_preview",
      origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
      output: {
        productionProfileId: "reel-vertical-1080x1920-30fps",
        stylePackId: "editorial-paper-light",
        language: "en",
      },
      resolvedAssets: {
        vo: {
          engineAssetId: voIngest.asset.id,
          sha256: voIngest.asset.sha256,
          kind: "audio",
          mimeType: voIngest.asset.mimeType,
          durationMs: voIngest.asset.durationMs!,
          sampleRateHz: voIngest.asset.sampleRateHz!,
          channels: voIngest.asset.channels!,
        },
        bgm: {
          engineAssetId: bgmIngest.asset.id,
          sha256: bgmIngest.asset.sha256,
          kind: "audio",
          mimeType: bgmIngest.asset.mimeType,
          durationMs: bgmIngest.asset.durationMs!,
          sampleRateHz: bgmIngest.asset.sampleRateHz!,
          channels: bgmIngest.asset.channels!,
        },
        slide: {
          engineAssetId: imgIngest.asset.id,
          sha256: imgIngest.asset.sha256,
          kind: "image",
          mimeType: imgIngest.asset.mimeType,
          width: imgIngest.asset.width!,
          height: imgIngest.asset.height!,
        },
      },
      narration: {
        mode: "audio_with_asr",
        audioAssetId: voIngest.asset.id,
        externalTimingAssetId: null,
        trimStartMs: 0,
        trimEndMs: null,
        scriptSections: [
          { sectionKey: "hook", sectionType: "hook", text: "Automated local pipeline." },
          { sectionKey: "body", sectionType: "body", text: "Zero cloud lock in." },
        ],
      },
      segments: [
        {
          segmentId: "seg-1",
          order: 0,
          mode: "voice_over",
          scriptSectionKey: "hook",
          narrationText: "Automated local pipeline.",
          visualDirection: null,
          onScreenText: null,
          estimatedDurationMs: 2000,
          assetRefs: [],
        },
        {
          segmentId: "seg-2",
          order: 1,
          mode: "image_screenshot",
          scriptSectionKey: "body",
          narrationText: "Zero cloud lock in.",
          visualDirection: null,
          onScreenText: null,
          estimatedDurationMs: 2500,
          assetRefs: [{ engineAssetId: imgIngest.asset.id, role: "required_asset" }],
        },
      ],
      sceneDirectives: [
        {
          directiveId: "dir-hook",
          sourceSegmentIds: ["seg-1"],
          sceneType: "hook-kinetic-title",
          timingAnchor: { kind: "phrase_range", startSectionKey: "hook" },
          transitionAfter: null,
          props: { headline: "Automated Local Pipeline" },
        },
        {
          directiveId: "dir-slide",
          sourceSegmentIds: ["seg-2"],
          sceneType: "media-asset-showcase",
          timingAnchor: { kind: "fill_remaining" },
          transitionAfter: null,
          props: { assetId: imgIngest.asset.id, overlayTitle: "Zero Cloud Lock-In", fitMode: "cover", muted: true },
        },
      ],
      audioMix: {
        bgm: {
          engineAssetId: bgmIngest.asset.id,
          gainDb: -16,
          fadeInMs: 200,
          fadeOutMs: 400,
          ducking: { enabled: true, duckGainDb: -10, thresholdDb: -22, attackMs: 25, releaseMs: 200 },
        },
        sfx: [],
      },
      captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
    };

    const specSnap = repos.projects.createSpecSnapshot({
      projectId: project.id,
      spec,
    });

    const saved = compileAndPersistTimeline({
      styleRepo: repos.styles,
      timelineRepo: repos.timelines,
      projectId: project.id,
      specSnapshotId: specSnap.id,
      speechAlignmentId: alignmentRun.record.id,
      compileInput: {
        spec,
        speechAlignment: alignmentRun.alignment,
        styleOverrides: { colors: { accent: "#2563EB" } },
      },
    });

    assert.equal(saved.persistedTimeline.styleSnapshotId, saved.styleSnapshotId);
    assert.equal(saved.persistedTimeline.speechAlignmentId, alignmentRun.record.id);
    assert.equal(saved.persistedTimeline.irHash, saved.result.irHash);
    assert.equal(saved.result.ir.video.styleHash, saved.result.resolvedStyle.styleHash);
    assert.equal(repos.timelines.getTimelineById(saved.persistedTimeline.id)?.styleHash, saved.result.resolvedStyle.styleHash);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("6. Compiles cue-only SRT & VTT captions without fabricating word timings, validates externalTimingAssetId, and respects captions.enabled=false", async () => {
  const srtContent = [
    "1\n00:00:00,200 --> 00:00:01,500\nStop guessing.",
    "2\n00:00:01,600 --> 00:00:03,000\nMeasure every",
    "3\n00:00:03,100 --> 00:00:04,900\nframe now.",
  ].join("\n\n");
  const srtRec = await new ExternalTimingSpeechProvider({
    rawContent: srtContent,
    format: "srt",
  }).recognize({ audioPath: "vo.wav", audioDurationMs: 5200, language: "en" });

  const srtAligned = alignNarrationToSpeech({
    audioAssetSha256: SHA_VO,
    audioDurationMs: 5200,
    language: "en",
    scriptSections: [
      { sectionKey: "hook", text: "Stop guessing." },
      { sectionKey: "body", text: "Measure every frame now." },
    ],
    recognition: srtRec,
  });

  const makeExtSpec = (modeKind: "subtitle" | "audio" = "subtitle"): EngineProjectSpecV1 => ({
    ...makeBaseSpec(),
    resolvedAssets: {
      ...makeBaseSpec().resolvedAssets,
      extSub: {
        engineAssetId: "ast-srt-1",
        sha256: "5".repeat(64),
        kind: modeKind,
        mimeType: modeKind === "subtitle" ? "application/x-subrip" : "audio/wav",
      },
    },
    narration: {
      mode: "audio_with_external_timing",
      audioAssetId: "ast-vo-1",
      externalTimingAssetId: "ast-srt-1",
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections: [
        { sectionKey: "hook", sectionType: "hook", text: "Stop guessing." },
        { sectionKey: "body", sectionType: "body", text: "Measure every frame now." },
      ],
    },
    segments: [
      {
        segmentId: "seg-1",
        order: 0,
        mode: "voice_over",
        scriptSectionKey: "hook",
        narrationText: "Stop guessing.",
        visualDirection: null,
        onScreenText: null,
        estimatedDurationMs: 1600,
        assetRefs: [],
      },
      {
        segmentId: "seg-2",
        order: 1,
        mode: "voice_over",
        scriptSectionKey: "body",
        narrationText: "Measure every frame now.",
        visualDirection: null,
        onScreenText: null,
        estimatedDurationMs: 3600,
        assetRefs: [],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "dir-hook",
        sourceSegmentIds: ["seg-1"],
        sceneType: "hook-kinetic-title",
        timingAnchor: { kind: "phrase_range", startSectionKey: "hook" },
        transitionAfter: null,
        props: { headline: "Stop Guessing" },
      },
      {
        directiveId: "dir-body",
        sourceSegmentIds: ["seg-2"],
        sceneType: "cta-endcard",
        timingAnchor: { kind: "fill_remaining" },
        transitionAfter: null,
        props: { headline: "Done", ctaText: "Ship" },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
  });

  const srtRes = compileProjectTimeline({ spec: makeExtSpec(), speechAlignment: srtAligned });
  assert.equal(srtRes.ok, true);
  if (srtRes.ok) {
    assert.equal(srtRes.ir.captions.length, 3);
    assert.deepEqual(
      srtRes.ir.captions.map((c) => c.text),
      ["Stop guessing.", "Measure every", "frame now."]
    );
    assert.equal(srtRes.ir.captions[0]!.startFrame, integerMsToFrames(200, { numerator: 30, denominator: 1 }));
    assert.equal(srtRes.ir.captions[2]!.endFrame, integerMsToFrames(4900, { numerator: 30, denominator: 1 }));
    assert.ok(srtRes.ir.captions.every((c) => c.words.length === 0));
    assert.ok(srtRes.diagnostics.some((d) => d.code === "CUE_ONLY_CAPTIONS_COMPILED"));
  }

  // VTT end-to-end compile
  const vttRec = await new ExternalTimingSpeechProvider({
    rawContent: "WEBVTT\n\n00:00.200 --> 00:01.500\nStop guessing.\n\n00:01.600 --> 00:04.900\nMeasure every frame now.\n",
    format: "vtt",
  }).recognize({ audioPath: "vo.wav", audioDurationMs: 5200, language: "en" });
  const vttAligned = alignNarrationToSpeech({
    audioAssetSha256: SHA_VO,
    audioDurationMs: 5200,
    language: "en",
    scriptSections: [
      { sectionKey: "hook", text: "Stop guessing." },
      { sectionKey: "body", text: "Measure every frame now." },
    ],
    recognition: vttRec,
  });
  const vttRes = compileProjectTimeline({ spec: makeExtSpec(), speechAlignment: vttAligned });
  assert.equal(vttRes.ok, true);
  if (vttRes.ok) {
    assert.equal(vttRes.ir.captions.length, 2);
  }

  // Disabled captions produces empty captions array
  const noCapSpec = makeExtSpec();
  noCapSpec.captions.enabled = false;
  const noCapRes = compileProjectTimeline({ spec: noCapSpec, speechAlignment: srtAligned });
  assert.equal(noCapRes.ok, true);
  if (noCapRes.ok) {
    assert.equal(noCapRes.ir.captions.length, 0);
  }

  // Wrong externalTimingAssetId kind rejected; missing externalTimingAssetId rejected
  const badKindSpec = makeExtSpec("audio");
  const badKindRes = compileProjectTimeline({ spec: badKindSpec, speechAlignment: srtAligned });
  assert.equal(badKindRes.ok, false);
  if (!badKindRes.ok) assert.equal(badKindRes.errors[0]!.code, "ERR_UNSUPPORTED_MEDIA_TYPE");

  const missingExtSpec = makeExtSpec();
  delete missingExtSpec.resolvedAssets.extSub;
  const missingExtRes = compileProjectTimeline({ spec: missingExtSpec, speechAlignment: srtAligned });
  assert.equal(missingExtRes.ok, false);
  if (!missingExtRes.ok) assert.equal(missingExtRes.errors[0]!.code, "ERR_ASSET_MISSING");
});

test("7. Reconciles overlap_subtracted with narration, fill_remaining, sub-frame/zero transitions, 500-scene cumulative 24/24NTSC math, and overruns", () => {
  const alignment = makeSpeechFixture();

  // A. fill_remaining + multiple fade transitions keeps totalFrames / totalSamples synced to narration (5200ms = 156fr)
  const fadeFillSpec: EngineProjectSpecV1 = {
    ...makeBaseSpec(),
    segments: [
      {
        segmentId: "seg-1",
        order: 0,
        mode: "voice_over",
        scriptSectionKey: "hook",
        narrationText: "Stop guessing.",
        visualDirection: null,
        onScreenText: null,
        estimatedDurationMs: 1500,
        assetRefs: [],
      },
      {
        segmentId: "seg-2",
        order: 1,
        mode: "voice_over",
        scriptSectionKey: "metrics",
        narrationText: "Measure every frame.",
        visualDirection: null,
        onScreenText: null,
        estimatedDurationMs: 1600,
        assetRefs: [],
      },
      {
        segmentId: "seg-3",
        order: 2,
        mode: "text_card",
        scriptSectionKey: "cta",
        narrationText: "Ship deterministic reels now.",
        visualDirection: null,
        onScreenText: null,
        estimatedDurationMs: 2100,
        assetRefs: [],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "dir-1",
        sourceSegmentIds: ["seg-1"],
        sceneType: "hook-kinetic-title",
        timingAnchor: { kind: "explicit_ms", durationMs: 1200 },
        transitionAfter: { type: "fade", durationMs: 300 },
        props: { headline: "One" },
      },
      {
        directiveId: "dir-2",
        sourceSegmentIds: ["seg-2"],
        sceneType: "metric-highlight",
        timingAnchor: { kind: "explicit_ms", durationMs: 1800 },
        transitionAfter: { type: "slide", durationMs: 250 },
        props: { label: "Rate", value: "30", unit: "FPS" },
      },
      {
        directiveId: "dir-3",
        sourceSegmentIds: ["seg-3"],
        sceneType: "cta-endcard",
        timingAnchor: { kind: "fill_remaining" },
        transitionAfter: null,
        props: { headline: "Done", ctaText: "Go" },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
  };
  const fadeFillRes = compileProjectTimeline({ spec: fadeFillSpec, speechAlignment: alignment });
  assert.equal(fadeFillRes.ok, true);
  if (fadeFillRes.ok) {
    assert.equal(fadeFillRes.ir.video.totalFrames, 156);
    assert.equal(fadeFillRes.ir.audio.totalSamples, 156 * 1600);
    assert.equal(fadeFillRes.ir.scenes[0]!.transitionOut?.durationFrames, 9);
    assert.equal(fadeFillRes.ir.scenes[1]!.startFrame, 27);
    assert.equal(fadeFillRes.ir.scenes[1]!.transitionIn?.durationFrames, 9);
    // Cumulative placement: 2700ms (81fr) minus 2450ms (73.5 -> 74fr) = 7 frames overlap
    assert.equal(fadeFillRes.ir.scenes[1]!.transitionOut?.durationFrames, 7);
    assert.equal(fadeFillRes.ir.scenes[2]!.startFrame, 74);
    assert.equal(fadeFillRes.ir.scenes[2]!.endFrame, 156);
  }

  // B. Fixed explicit_ms scenes shorter than narration because of fade overlap fail cleanly
  const shortFixedFadeSpec: EngineProjectSpecV1 = {
    ...fadeFillSpec,
    segments: fadeFillSpec.segments.slice(0, 2),
    sceneDirectives: [
      {
        directiveId: "dir-1",
        sourceSegmentIds: ["seg-1"],
        sceneType: "hook-kinetic-title",
        timingAnchor: { kind: "explicit_ms", durationMs: 2600 },
        transitionAfter: { type: "fade", durationMs: 300 },
        props: { headline: "One" },
      },
      {
        directiveId: "dir-2",
        sourceSegmentIds: ["seg-2"],
        sceneType: "cta-endcard",
        timingAnchor: { kind: "explicit_ms", durationMs: 2600 },
        transitionAfter: null,
        props: { headline: "Two", ctaText: "Go" },
      },
    ],
  };
  const shortFixedRes = compileProjectTimeline({ spec: shortFixedFadeSpec, speechAlignment: alignment });
  assert.equal(shortFixedRes.ok, false);
  if (!shortFixedRes.ok) assert.equal(shortFixedRes.errors[0]!.code, "ERR_AUDIO_TRIM_EXCEEDS_SOURCE");

  // C. Sub-frame (10ms) and zero-ms transitions compile cleanly under no_narration
  const subFrameSpec: EngineProjectSpecV1 = {
    ...fadeFillSpec,
    narration: { mode: "no_narration", audioAssetId: null, externalTimingAssetId: null, trimStartMs: 0, trimEndMs: null, scriptSections: [] },
    sceneDirectives: [
      {
        directiveId: "dir-1",
        sourceSegmentIds: ["seg-1"],
        sceneType: "hook-kinetic-title",
        timingAnchor: { kind: "explicit_ms", durationMs: 1000 },
        transitionAfter: { type: "fade", durationMs: 10 },
        props: { headline: "Subframe" },
      },
      {
        directiveId: "dir-2",
        sourceSegmentIds: ["seg-2"],
        sceneType: "metric-highlight",
        timingAnchor: { kind: "explicit_ms", durationMs: 1000 },
        transitionAfter: { type: "fade", durationMs: 0 },
        props: { label: "Zero", value: "0ms" },
      },
      {
        directiveId: "dir-3",
        sourceSegmentIds: ["seg-3"],
        sceneType: "cta-endcard",
        timingAnchor: { kind: "explicit_ms", durationMs: 1000 },
        transitionAfter: null,
        props: { headline: "End", ctaText: "Go" },
      },
    ],
  };
  const subFrameRes = compileProjectTimeline({
    spec: subFrameSpec,
    speechAlignment: null,
    transitionOverlapPolicy: "overlap_subtracted",
  });
  assert.equal(subFrameRes.ok, true);
  if (subFrameRes.ok) {
    assert.ok(subFrameRes.diagnostics.some((d) => d.code === "SUBFRAME_TRANSITION_COLLAPSED"));
    assert.equal(subFrameRes.ir.scenes[0]!.transitionOut?.durationFrames, 0);
  }

  // D. Overlap exceeding scene rejects loudly
  const excessiveOverlapSpec = {
    ...subFrameSpec,
    sceneDirectives: [
      { ...subFrameSpec.sceneDirectives[0]!, timingAnchor: { kind: "explicit_ms" as const, durationMs: 500 }, transitionAfter: { type: "fade" as const, durationMs: 600 } },
      { ...subFrameSpec.sceneDirectives[1]!, timingAnchor: { kind: "explicit_ms" as const, durationMs: 1000 }, transitionAfter: null },
      subFrameSpec.sceneDirectives[2]!,
    ],
  };
  const excessiveRes = compileProjectTimeline({ spec: excessiveOverlapSpec, speechAlignment: null });
  assert.equal(excessiveRes.ok, false);
  if (!excessiveRes.ok) assert.equal(excessiveRes.errors[0]!.code, "ERR_TRANSITION_OVERLAP_EXCEEDS_SCENE");

  // E. 500 overlapped scenes @ 24000/1001 & 24/1 keep exact cumulative totalFrames
  const long500Directives: EngineProjectSpecV1["sceneDirectives"] = Array.from({ length: 500 }, (_, i) => ({
    directiveId: `d-${String(i).padStart(3, "0")}`,
    sourceSegmentIds: ["seg-long"],
    sceneType: "text-emphasis-card",
    timingAnchor: { kind: "explicit_ms" as const, durationMs: i % 2 === 0 ? 450 : 400 },
    transitionAfter: i < 499 ? { type: "fade" as const, durationMs: 50 } : null,
    props: { statement: `Card ${i}` },
  }));
  const sumD = long500Directives.reduce(
    (acc, d) => acc + (d.timingAnchor.kind === "explicit_ms" ? d.timingAnchor.durationMs : 0),
    0
  );
  const sumO = 499 * 50;
  for (const profileId of ["reel-vertical-1080x1920-24fps", "reel-vertical-1080x1920-24ntsc"]) {
    const longRes = compileProjectTimeline({
      spec: {
        ...subFrameSpec,
        output: { ...subFrameSpec.output, productionProfileId: profileId },
        segments: [
          {
            segmentId: "seg-long",
            order: 0,
            mode: "text_card",
            scriptSectionKey: null,
            narrationText: null,
            visualDirection: null,
            onScreenText: null,
            estimatedDurationMs: sumD - sumO,
            assetRefs: [],
          },
        ],
        sceneDirectives: long500Directives,
      },
      speechAlignment: null,
    });
    assert.equal(longRes.ok, true);
    if (longRes.ok) {
      assert.equal(longRes.ir.video.totalFrames, integerMsToFrames(sumD - sumO, longRes.ir.video.fps));
    }
  }

  // F. Explicit scene overrunning next phrase_range fails loudly instead of clamping 1ms
  const overrunSpec: EngineProjectSpecV1 = {
    ...makeBaseSpec(),
    segments: makeBaseSpec().segments.slice(0, 2),
    sceneDirectives: [
      {
        directiveId: "dir-long-intro",
        sourceSegmentIds: ["seg-hook"],
        sceneType: "hook-kinetic-title",
        timingAnchor: { kind: "explicit_ms", durationMs: 3000 },
        transitionAfter: null,
        props: { headline: "Too Long" },
      },
      {
        directiveId: "dir-overrun-metrics",
        sourceSegmentIds: ["seg-metrics"],
        sceneType: "metric-highlight",
        timingAnchor: { kind: "phrase_range", startSectionKey: "metrics" },
        transitionAfter: null,
        props: { label: "M", value: "1" },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
  };
  const overrunRes = compileProjectTimeline({ spec: overrunSpec, speechAlignment: alignment });
  assert.equal(overrunRes.ok, false);
  if (!overrunRes.ok) assert.equal(overrunRes.errors[0]!.code, "ERR_TIMELINE_COMPILATION_FAILED");
});

test("8. Supports multi-word/negative SFX bounds, trimStartMs > 0, enforces supportedSegmentModes, and emits original_video audio clips", () => {
  const alignment = makeSpeechFixture();

  // Multi-word SFX phrase match ("deterministic reels" starts at "deterministic" = 3450ms)
  const multiSfxSpec = makeBaseSpec();
  multiSfxSpec.audioMix.sfx = [
    {
      id: "sfx-multi-phrase",
      engineAssetId: "ast-sfx-1",
      anchor: { kind: "word_match", phrase: "deterministic reels", offsetMs: 50 },
      gainDb: -4,
    },
    {
      id: "sfx-scene-neg",
      engineAssetId: "ast-sfx-1",
      anchor: { kind: "scene_start", directiveId: "dir-metric-stat", offsetMs: -100 },
      gainDb: -6,
    },
  ];
  const sfxRes = compileProjectTimeline({ spec: multiSfxSpec, speechAlignment: alignment });
  assert.equal(sfxRes.ok, true);
  if (sfxRes.ok) {
    const pClip = sfxRes.ir.audioClips.find((c) => c.clipId.includes("sfx-multi-phrase"));
    assert.equal(pClip?.timelineStartSample, Math.round((3500 * 48000) / 1000));
    const nClip = sfxRes.ir.audioClips.find((c) => c.clipId.includes("sfx-scene-neg"));
    const scene1StartSample = framesToAudioSamples(sfxRes.ir.scenes[1]!.startFrame, sfxRes.ir.video.fps, AUDIO_SAMPLE_RATE_HZ);
    assert.equal(nClip?.timelineStartSample, scene1StartSample - 4800);
  }

  // Negative word_match offset before timeline 0 rejected cleanly
  const negWordSfxSpec = makeBaseSpec();
  negWordSfxSpec.audioMix.sfx = [
    {
      id: "sfx-too-early",
      engineAssetId: "ast-sfx-1",
      anchor: { kind: "word_match", phrase: "Stop", offsetMs: -500 },
      gainDb: -6,
    },
  ];
  const negWordRes = compileProjectTimeline({ spec: negWordSfxSpec, speechAlignment: alignment });
  assert.equal(negWordRes.ok, false);
  if (!negWordRes.ok) assert.equal(negWordRes.errors[0]!.code, "ERR_FRAME_GAP_OR_OVERLAP");

  // trimStartMs > 0 trims narration and shifts captions cleanly onto [0, trimmedDur)
  const trimSpec: EngineProjectSpecV1 = {
    ...makeBaseSpec(),
    narration: {
      ...makeBaseSpec().narration,
      trimStartMs: 1400,
      trimEndMs: 5000,
      scriptSections: [
        { sectionKey: "metrics", sectionType: "body", text: "Measure every frame." },
        { sectionKey: "cta", sectionType: "cta", text: "Ship deterministic reels now." },
      ],
    },
    segments: makeBaseSpec().segments.slice(1).map((s, idx) => ({ ...s, order: idx })),
    sceneDirectives: [
      {
        directiveId: "dir-m",
        sourceSegmentIds: ["seg-metrics"],
        sceneType: "metric-highlight",
        timingAnchor: { kind: "phrase_range", startSectionKey: "metrics" },
        transitionAfter: null,
        props: { label: "M", value: "3600ms" },
      },
      {
        directiveId: "dir-c",
        sourceSegmentIds: ["seg-cta"],
        sceneType: "cta-endcard",
        timingAnchor: { kind: "fill_remaining" },
        transitionAfter: null,
        props: { headline: "End", ctaText: "Go" },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
  };
  const trimRes = compileProjectTimeline({ spec: trimSpec, speechAlignment: alignment });
  assert.equal(trimRes.ok, true);
  if (trimRes.ok) {
    assert.equal(trimRes.ir.video.totalFrames, 108); // (5000 - 1400)ms = 3600ms @ 30fps = 108fr
    const voClip = trimRes.ir.audioClips.find((c) => c.track === "narration");
    assert.equal(voClip?.sourceTrimStartSample, Math.round((1400 * 48000) / 1000));
    assert.equal(trimRes.ir.captions[0]!.words[0]!.text, "Measure");
  }

  // supportedSegmentModes rejection
  const badModeSpec = makeBaseSpec();
  badModeSpec.segments[0]!.mode = "screen_recording";
  const badModeRes = compileProjectTimeline({ spec: badModeSpec, speechAlignment: alignment });
  assert.equal(badModeRes.ok, false);
  if (!badModeRes.ok) assert.equal(badModeRes.errors[0]!.code, "ERR_UNSUPPORTED_SEGMENT_MODE");

  // original_video track emission for unmuted media-asset-showcase video
  const vidBase = makeBaseSpec();
  const makeVideoSpec = (opts: { hasAudio?: boolean; durationMs?: number }): EngineProjectSpecV1 => ({
    ...vidBase,
    narration: { mode: "no_narration", audioAssetId: null, externalTimingAssetId: null, trimStartMs: 0, trimEndMs: null, scriptSections: [] },
    resolvedAssets: {
      vid: {
        engineAssetId: "ast-vid-1",
        sha256: "6".repeat(64),
        kind: "video",
        mimeType: "video/mp4",
        width: 1080,
        height: 1920,
        ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
        ...(opts.hasAudio !== undefined ? { hasAudio: opts.hasAudio } : {}),
        ...(opts.hasAudio === true ? { sampleRateHz: 48000, channels: 2 } : {}),
      },
    },
    segments: [
      {
        segmentId: "seg-vid",
        order: 0,
        mode: "screen_recording",
        scriptSectionKey: null,
        narrationText: null,
        visualDirection: null,
        onScreenText: null,
        estimatedDurationMs: 2000,
        assetRefs: [{ engineAssetId: "ast-vid-1", role: "required_asset" }],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "dir-vid",
        sourceSegmentIds: ["seg-vid"],
        sceneType: "media-asset-showcase",
        timingAnchor: { kind: "explicit_ms", durationMs: 2000 },
        transitionAfter: null,
        props: { assetId: "ast-vid-1", fitMode: "cover", muted: false },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
    captions: { enabled: false, mode: "off", maxWordsPerLine: 4, maxLinesPerCue: 2 },
  });

  const vidOk = compileProjectTimeline({ spec: makeVideoSpec({ hasAudio: true, durationMs: 2500 }), speechAlignment: null });
  assert.equal(vidOk.ok, true);
  if (vidOk.ok) {
    const origClip = vidOk.ir.audioClips.find((c) => c.track === "original_video");
    assert.ok(origClip);
    assert.equal(origClip.timelineStartSample, 0);
    assert.equal(origClip.timelineEndSample, 96000);
  }

  const vidSilent = compileProjectTimeline({ spec: makeVideoSpec({ hasAudio: false, durationMs: 2000 }), speechAlignment: null });
  assert.equal(vidSilent.ok, true);
  if (vidSilent.ok) {
    assert.equal(vidSilent.ir.audioClips.length, 0);
    assert.ok(vidSilent.diagnostics.some((d) => d.code === "UNMUTED_VIDEO_HAS_NO_AUDIO_STREAM"));
  }

  const vidMissingMeta = compileProjectTimeline({ spec: makeVideoSpec({}), speechAlignment: null });
  assert.equal(vidMissingMeta.ok, false);
  if (!vidMissingMeta.ok) assert.equal(vidMissingMeta.errors[0]!.code, "ERR_MEDIA_CORRUPT_FFPROBE");
});
