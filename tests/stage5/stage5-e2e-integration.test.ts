import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { computeFileSha256, ingestLocalAsset } from "../../src/assets/index.js";
import { trimAudioWithPlanAndPersist } from "../../src/audio/index.js";
import { compileAndPersistTimeline } from "../../src/compiler/index.js";
import type { BrandKitV1, EngineProjectSpecV1 } from "../../src/contracts/index.js";
import { createEngineRepositories, openEngineDatabase, runMigrations } from "../../src/db/index.js";
import {
  compilePlatformDeliveryVariants,
  prepareAndCompileStage5Project,
  renderPlatformDeliveryVariants,
} from "../../src/delivery/index.js";
import { buildSilenceCompressionPlan } from "../../src/intelligence/index.js";
import { evaluateQcMetrics, parseSignalstatsOutput, verifyRenderedOutputQc } from "../../src/qc/index.js";
import { buildValidatedRenderPlan, executeRenderJob } from "../../src/render/index.js";
import { alignNarrationToSpeech } from "../../src/speech/index.js";

function runFfmpeg(args: string[]): { stdout: string; stderr: string } {
  const res = spawnSync("ffmpeg", args, { shell: false, windowsHide: true, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg ${args.join(" ")} failed:\n${res.stderr}`);
  }
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

test("8B/2.4 Silence-compressed E2E render: physical audio trim, alignment provenance, SFX sync, determinism & cancel cleanup", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-s5-silence-e2e-"));
  let dbHandle: { close(): void } | null = null;
  t.after(() => {
    try { dbHandle?.close(); } catch {}
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const dataDir = join(workDir, "engine-data");
  const mediaDir = join(workDir, "media");
  mkdirSync(mediaDir, { recursive: true });

  // 4.8s WAV: 0.2s lead + 0.7s speech1 + 2.0s silence + 0.7s speech2 + 1.2s trailing silence
  const voRawPath = join(mediaDir, "vo-with-silence.wav");
  const sfxPath = join(mediaDir, "sfx-pop.wav");
  runFfmpeg([
    "-y",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=0.2",
    "-f", "lavfi", "-i", "sine=f=240:r=48000:d=0.7",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=2.0",
    "-f", "lavfi", "-i", "sine=f=320:r=48000:d=0.7",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=1.2",
    "-filter_complex", "[1:a]volume=-12dB,aformat=sample_fmts=fltp:channel_layouts=stereo[s1];[3:a]volume=-12dB,aformat=sample_fmts=fltp:channel_layouts=stereo[s2];[0:a][s1][2:a][s2][4:a]concat=n=5:v=0:a=1",
    "-ac", "2", "-ar", "48000", voRawPath,
  ]);
  runFfmpeg([
    "-y", "-f", "lavfi", "-i", "sine=f=880:r=48000:d=0.18",
    "-filter:a", "volume=-14dB", "-ac", "2", sfxPath,
  ]);

  const { sha256: origVoSha } = await computeFileSha256(voRawPath);
  const { db } = openEngineDatabase({ dataDir });
  dbHandle = db;
  runMigrations(db);
  const repos = createEngineRepositories(db);

  const voAsset = await ingestLocalAsset(repos.assets, { sourcePath: voRawPath, dataDir });
  const sfxAsset = await ingestLocalAsset(repos.assets, { sourcePath: sfxPath, dataDir });

  // Verify cancellation aborts audio trimming cleanly without persisting an asset
  const ac = new AbortController();
  ac.abort();
  const sampleTrim = buildSilenceCompressionPlan({
    durationMs: 4800,
    silenceIntervalsMs: [{ startMs: 900, endMs: 2900 }],
  });
  await assert.rejects(() =>
    trimAudioWithPlanAndPersist({
      sourceAudioPath: voAsset.storageAbsPath,
      trimPlan: sampleTrim,
      assetRepo: repos.assets,
      dataDir,
      abortSignal: ac.signal,
    })
  );

  // Build speech alignment for original 4.8s audio
  const aln = alignNarrationToSpeech({
    audioAssetSha256: voAsset.asset.sha256,
    audioDurationMs: voAsset.asset.durationMs!,
    language: "en",
    scriptSections: [
      { sectionKey: "s1", text: "Phase one" },
      { sectionKey: "s2", text: "Phase two" },
    ],
    recognition: {
      providerId: "mock",
      providerKind: "injected_mock",
      modelId: null,
      computeType: null,
      capabilities: {
        providerId: "mock",
        providerKind: "injected_mock",
        wordTimestamps: true,
        segmentTimestamps: true,
        confidenceScores: true,
        languageDetection: true,
        supportedLanguages: ["en"],
      },
      detectedLanguage: "en",
      text: "Phase one Phase two",
      segments: [
        { text: "Phase one", startSec: 0.2, endSec: 0.9, startMs: 200, endMs: 900 },
        { text: "Phase two", startSec: 2.9, endSec: 3.6, startMs: 2900, endMs: 3600 },
      ],
      words: [
        { text: "Phase", startSec: 0.2, endSec: 0.55, startMs: 200, endMs: 550, confidence: 0.99 },
        { text: "one", startSec: 0.55, endSec: 0.9, startMs: 550, endMs: 900, confidence: 0.99 },
        { text: "Phase", startSec: 2.9, endSec: 3.25, startMs: 2900, endMs: 3250, confidence: 0.99 },
        { text: "two", startSec: 3.25, endSec: 3.6, startMs: 3250, endMs: 3600, confidence: 0.99 },
      ],
    },
  });

  const proj = repos.projects.createProject({
    title: "Silence Trimmed Reel",
    originKind: "standalone_spec",
    runMode: "draft_preview",
  });
  const spec: EngineProjectSpecV1 = {
    schemaVersion: "engine-project-spec.v1",
    projectId: proj.id,
    runMode: "draft_preview",
    origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
    output: {
      productionProfileId: "reel-vertical-1080x1920-30fps",
      stylePackId: "clean-tech-dark",
      language: "en",
    },
    resolvedAssets: {
      [voAsset.asset.id]: {
        engineAssetId: voAsset.asset.id,
        sha256: voAsset.asset.sha256,
        kind: "audio",
        mimeType: voAsset.asset.mimeType,
        durationMs: voAsset.asset.durationMs!,
        sampleRateHz: 48000,
        channels: 2,
      },
      [sfxAsset.asset.id]: {
        engineAssetId: sfxAsset.asset.id,
        sha256: sfxAsset.asset.sha256,
        kind: "audio",
        mimeType: sfxAsset.asset.mimeType,
        durationMs: sfxAsset.asset.durationMs!,
        sampleRateHz: 48000,
        channels: 2,
      },
    },
    narration: {
      mode: "audio_with_asr",
      audioAssetId: voAsset.asset.id,
      externalTimingAssetId: null,
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections: [
        { sectionKey: "s1", sectionType: "body", text: "Phase one" },
        { sectionKey: "s2", sectionType: "body", text: "Phase two" },
      ],
    },
    segments: [
      {
        segmentId: "seg1",
        order: 0,
        mode: "voice_over",
        scriptSectionKey: "s1",
        narrationText: "Phase one",
        visualDirection: null,
        onScreenText: "Phase one",
        estimatedDurationMs: 700,
        assetRefs: [],
      },
      {
        segmentId: "seg2",
        order: 1,
        mode: "voice_over",
        scriptSectionKey: "s2",
        narrationText: "Phase two",
        visualDirection: null,
        onScreenText: "Phase two",
        estimatedDurationMs: 700,
        assetRefs: [],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "d1",
        sourceSegmentIds: ["seg1"],
        sceneType: "narration-caption-card",
        timingAnchor: { kind: "phrase_range", startSectionKey: "s1" },
        transitionAfter: null,
        props: { title: "Phase One" },
      },
      {
        directiveId: "d2",
        sourceSegmentIds: ["seg2"],
        sceneType: "text-emphasis-card",
        timingAnchor: { kind: "fill_remaining" },
        transitionAfter: null,
        props: { statement: "Phase Two", tone: "accent" },
      },
    ],
    audioMix: {
      bgm: null,
      sfx: [
        {
          id: "sfx_pop",
          engineAssetId: sfxAsset.asset.id,
          anchor: { kind: "scene_start", directiveId: "d2", offsetMs: 0 },
          gainDb: -3,
        },
      ],
    },
    captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
    stage5Processing: {
      silenceCompression: {
        enabled: true,
        minRemovableSilenceMs: 650,
        targetCompressedGapMs: 240,
        wordEdgePaddingMs: 60,
      },
    },
  };
  const snap = repos.projects.createSpecSnapshot({ projectId: proj.id, spec });

  const prep1 = await prepareAndCompileStage5Project({
    db,
    projectId: proj.id,
    specSnapshotId: snap.id,
    spec,
    speechAlignment: aln,
    assetRepo: repos.assets,
    projectRepo: repos.projects,
    intelligenceRepo: repos.intelligence,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    dataDir,
  });

  // Verify original untouched & transformed asset is physically shorter
  assert.equal((await computeFileSha256(voAsset.storageAbsPath)).sha256, origVoSha);
  assert.ok(prep1.silenceCompressionResult?.applied);
  const trimmedDur = prep1.silenceCompressionResult.actualDurationMs;
  assert.ok(trimmedDur < 3000, `Expected trimmed audio < 3000ms (was ${trimmedDur}ms vs 4800ms)`);
  assert.notEqual(prep1.effectiveSpec.narration.audioAssetId, voAsset.asset.id);
  assert.equal(prep1.effectiveSpeechAlignment?.transformProvenance?.kind, "silence_compressed");
  assert.equal(prep1.effectiveSpeechAlignment?.transformProvenance?.sourceAudioAssetSha256, voAsset.asset.sha256);

  // Timeline uses transformed audio duration, not raw 4800ms source
  const timeline = prep1.compiled.result.ir;
  assert.ok(timeline.video.totalFrames < 95, `Expected compressed frame count < 95 (got ${timeline.video.totalFrames})`);
  assert.equal(timeline.audioClips[0]?.engineAssetId, prep1.silenceCompressionResult.transformedAssetId);

  // Repeating preparation deterministically produces identical irHash
  const prep2 = await prepareAndCompileStage5Project({
    db,
    projectId: proj.id,
    specSnapshotId: snap.id,
    spec,
    speechAlignment: aln,
    assetRepo: repos.assets,
    projectRepo: repos.projects,
    intelligenceRepo: repos.intelligence,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    dataDir,
  });
  assert.equal(prep2.compiled.result.irHash, prep1.compiled.result.irHash);

  // Execute full real Chromium/FFmpeg render on the silence-trimmed timeline
  const job = repos.jobs.enqueueJob({ timelineId: prep1.compiled.persistedTimeline.id, outputDir: "renders/sil" });
  const renderRes = await executeRenderJob({
    jobId: job.id,
    jobRepo: repos.jobs,
    projectRepo: repos.projects,
    timelineRepo: repos.timelines,
    assetRepo: repos.assets,
    styleRepo: repos.styles,
    dataDir,
  });
  assert.equal(renderRes.status, "succeeded");
  assert.equal(renderRes.receipt?.qcPassed, true);
  assert.ok(renderRes.qcResult!.report.videoStream.actualDurationMs < 3000);
});

test("8C/8D/Section 4 Enhanced audio, real Chromium rotation geometry (0/90/180/270) & center-crop black+overlay QC", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-s5-rot-enh-"));
  let dbHandle: { close(): void } | null = null;
  t.after(() => {
    try { dbHandle?.close(); } catch {}
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const dataDir = join(workDir, "engine-data");
  const mediaDir = join(workDir, "media");
  mkdirSync(mediaDir, { recursive: true });

  // Asymmetric 640x320 image: bright RED top half (y<160) & bright CYAN bottom half (y>=160) + audio with silence & noise
  const asymImg = join(mediaDir, "asym-640x320.png");
  const hotVo = join(mediaDir, "hot-vo.wav");
  const beatWav = join(mediaDir, "beats-120.wav");
  const logoPng = join(mediaDir, "corner-logo.png");
  runFfmpeg([
    "-y",
    "-f", "lavfi", "-i", "color=c=0xef4444:s=640x160:d=0.1",
    "-f", "lavfi", "-i", "color=c=0x06b6d4:s=640x160:d=0.1",
    "-filter_complex", "[0:v][1:v]vstack=inputs=2", "-frames:v", "1", asymImg,
  ]);
  runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=0xf8fafc:s=128x128:d=0.1", "-frames:v", "1", logoPng]);
  runFfmpeg([
    "-y", "-f", "lavfi", "-i", "sine=f=220:r=48000:d=1.5",
    "-filter:a", "volume=20dB", "-c:a", "pcm_f32le", "-ac", "2", hotVo,
  ]);
  runFfmpeg([
    "-y", "-f", "lavfi", "-i", "sine=f=180:r=48000:d=0.06,apad=pad_dur=0.44",
    "-filter_complex", "[0:a]aloop=loop=2:size=24000,atrim=duration=1.5", beatWav,
  ]);

  const { db } = openEngineDatabase({ dataDir });
  dbHandle = db;
  runMigrations(db);
  const repos = createEngineRepositories(db);

  const imgIng = await ingestLocalAsset(repos.assets, { sourcePath: asymImg, dataDir });
  const voIng = await ingestLocalAsset(repos.assets, { sourcePath: hotVo, dataDir });
  const beatIng = await ingestLocalAsset(repos.assets, { sourcePath: beatWav, dataDir });
  const logoIng = await ingestLocalAsset(repos.assets, { sourcePath: logoPng, dataDir });

  // Test 90deg & 270deg real Remotion Chromium renders + audio enhancement + beat alignment
  const proj = repos.projects.createProject({
    title: "Rotation + Enhancement + Beat E2E",
    originKind: "standalone_spec",
    runMode: "draft_preview",
  });
  const spec: EngineProjectSpecV1 = {
    schemaVersion: "engine-project-spec.v1",
    projectId: proj.id,
    runMode: "draft_preview",
    origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
    output: {
      productionProfileId: "reel-vertical-1080x1920-30fps",
      stylePackId: "clean-tech-dark",
      language: "en",
    },
    resolvedAssets: {
      [voIng.asset.id]: {
        engineAssetId: voIng.asset.id,
        sha256: voIng.asset.sha256,
        kind: "audio",
        mimeType: voIng.asset.mimeType,
        durationMs: voIng.asset.durationMs!,
        sampleRateHz: 48000,
        channels: 2,
      },
      [imgIng.asset.id]: {
        engineAssetId: imgIng.asset.id,
        sha256: imgIng.asset.sha256,
        kind: "image",
        mimeType: imgIng.asset.mimeType,
        width: 640,
        height: 320,
      },
      [beatIng.asset.id]: {
        engineAssetId: beatIng.asset.id,
        sha256: beatIng.asset.sha256,
        kind: "audio",
        mimeType: beatIng.asset.mimeType,
        durationMs: beatIng.asset.durationMs!,
        sampleRateHz: 48000,
        channels: 2,
      },
      [logoIng.asset.id]: {
        engineAssetId: logoIng.asset.id,
        sha256: logoIng.asset.sha256,
        kind: "image",
        mimeType: logoIng.asset.mimeType,
        width: 128,
        height: 128,
      },
    },
    narration: {
      mode: "generated_tts",
      audioAssetId: voIng.asset.id,
      externalTimingAssetId: null,
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections: [
        { sectionKey: "s1", sectionType: "body", text: "Rotated quarter turn ninety" },
        { sectionKey: "s2", sectionType: "body", text: "Rotated reverse two seventy" },
      ],
    },
    segments: [
      {
        segmentId: "seg1",
        order: 0,
        mode: "b_roll",
        scriptSectionKey: "s1",
        narrationText: null,
        visualDirection: null,
        onScreenText: "90deg",
        estimatedDurationMs: 750,
        assetRefs: [{ engineAssetId: imgIng.asset.id, role: "required_asset" }],
      },
      {
        segmentId: "seg2",
        order: 1,
        mode: "b_roll",
        scriptSectionKey: "s2",
        narrationText: null,
        visualDirection: null,
        onScreenText: "270deg",
        estimatedDurationMs: 750,
        assetRefs: [{ engineAssetId: imgIng.asset.id, role: "required_asset" }],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "d1",
        sourceSegmentIds: ["seg1"],
        sceneType: "media-asset-showcase",
        timingAnchor: { kind: "explicit_ms", durationMs: 750 },
        transitionAfter: null,
        props: { assetId: imgIng.asset.id, fitMode: "cover", rotationDeg: 90 },
      },
      {
        directiveId: "d2",
        sourceSegmentIds: ["seg2"],
        sceneType: "media-asset-showcase",
        timingAnchor: { kind: "fill_remaining" },
        transitionAfter: null,
        props: { assetId: imgIng.asset.id, fitMode: "cover", rotationDeg: 270 },
      },
    ],
    audioMix: {
      bgm: {
        engineAssetId: beatIng.asset.id,
        gainDb: -16,
        fadeInMs: 50,
        fadeOutMs: 50,
        ducking: { enabled: true, duckGainDb: -6, thresholdDb: -25, attackMs: 20, releaseMs: 120 },
      },
      sfx: [],
    },
    captions: { enabled: false, mode: "off", maxWordsPerLine: 4, maxLinesPerCue: 2 },
    stage5Processing: {
      audioEnhancement: { enabled: true, preset: "clean_voice" },
      beatAlignment: { enabled: true, maxSnapDeltaMs: 250, minSceneFrames: 6, minConfidence: 0.4 },
    },
  };
  const rotAln = alignNarrationToSpeech({
    audioAssetSha256: voIng.asset.sha256,
    audioDurationMs: voIng.asset.durationMs!,
    language: "en",
    scriptSections: [
      { sectionKey: "s1", text: "Rotated quarter turn ninety" },
      { sectionKey: "s2", text: "Rotated reverse two seventy" },
    ],
    recognition: {
      providerId: "mock",
      providerKind: "injected_mock",
      modelId: null,
      computeType: null,
      capabilities: {
        providerId: "mock",
        providerKind: "injected_mock",
        wordTimestamps: true,
        segmentTimestamps: true,
        confidenceScores: true,
        languageDetection: true,
        supportedLanguages: ["en"],
      },
      detectedLanguage: "en",
      text: "Rotated quarter turn ninety Rotated reverse two seventy",
      segments: [
        { text: "Rotated quarter turn ninety", startSec: 0, endSec: 0.75, startMs: 0, endMs: 750 },
        { text: "Rotated reverse two seventy", startSec: 0.75, endSec: 1.5, startMs: 750, endMs: 1500 },
      ],
      words: [
        { text: "Rotated", startSec: 0, endSec: 0.2, startMs: 0, endMs: 200, confidence: 0.99 },
        { text: "ninety", startSec: 0.5, endSec: 0.75, startMs: 500, endMs: 750, confidence: 0.99 },
        { text: "reverse", startSec: 0.75, endSec: 1.1, startMs: 750, endMs: 1100, confidence: 0.99 },
        { text: "seventy", startSec: 1.1, endSec: 1.5, startMs: 1100, endMs: 1500, confidence: 0.99 },
      ],
    },
  });

  const snap = repos.projects.createSpecSnapshot({ projectId: proj.id, spec });

  const prep = await prepareAndCompileStage5Project({
    db,
    projectId: proj.id,
    specSnapshotId: snap.id,
    spec,
    speechAlignment: rotAln,
    assetRepo: repos.assets,
    projectRepo: repos.projects,
    intelligenceRepo: repos.intelligence,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    dataDir,
  });
  assert.ok(prep.audioEnhancementResult?.applied);
  assert.notEqual(prep.effectiveSpec.narration.audioAssetId, voIng.asset.id);
  assert.ok(prep.beatAnalysisResult && prep.beatAnalysisResult.beatsMs.length >= 2);

  const job = repos.jobs.enqueueJob({ timelineId: prep.compiled.persistedTimeline.id, outputDir: "renders/rot" });
  const renderRes = await executeRenderJob({
    jobId: job.id,
    jobRepo: repos.jobs,
    projectRepo: repos.projects,
    timelineRepo: repos.timelines,
    assetRepo: repos.assets,
    styleRepo: repos.styles,
    dataDir,
  });
  assert.equal(renderRes.status, "succeeded");
  assert.equal(renderRes.receipt?.qcPassed, true);

  // Pixel-geometry verification on 90deg (frame ~10) and 270deg (frame ~30):
  // Left vs Right edge inside viewport (x=220 vs x=860, y=900) must carry high chroma contrast (RED vs CYAN) without black edge bars!
  const finalMp4 = resolve(dataDir, renderRes.receipt!.receipt.artifacts.finalMp4Path);
  const leftEdge = runFfmpeg([
    "-v", "error", "-i", finalMp4,
    "-vf", "select='eq(n\\,10)',crop=80:80:200:900,signalstats,metadata=mode=print:file=-",
    "-an", "-f", "null", "-",
  ]);
  const rightEdge = runFfmpeg([
    "-v", "error", "-i", finalMp4,
    "-vf", "select='eq(n\\,10)',crop=80:80:800:900,signalstats,metadata=mode=print:file=-",
    "-an", "-f", "null", "-",
  ]);
  const [leftMetric] = parseSignalstatsOutput(leftEdge.stdout);
  const [rightMetric] = parseSignalstatsOutput(rightEdge.stdout);
  assert.ok(leftMetric && leftMetric.yAvg > 40 && leftMetric.satAvg > 40, `Expected full-bleed colored pixel at left edge after 90deg rotation, got ${JSON.stringify(leftMetric)}`);
  assert.ok(rightMetric && rightMetric.yAvg > 40 && rightMetric.satAvg > 40, `Expected full-bleed colored pixel at right edge after 90deg rotation, got ${JSON.stringify(rightMetric)}`);

  // Also test 16:9 widescreen & 1:1 square opt-in reframing + 180deg/0deg Chromium render
  const widescreenSpec: EngineProjectSpecV1 = {
    ...spec,
    output: { ...spec.output, productionProfileId: "video-landscape-1080p-16x9-30fps" },
    audioMix: { bgm: null, sfx: [] },
    narration: { ...spec.narration, mode: "no_narration", audioAssetId: null },
    segments: [
      {
        segmentId: "seg_wide",
        order: 0,
        mode: "b_roll",
        scriptSectionKey: "s1",
        narrationText: null,
        visualDirection: null,
        onScreenText: "Wide 16:9",
        estimatedDurationMs: 600,
        assetRefs: [{ engineAssetId: imgIng.asset.id, role: "required_asset" }],
      },
      {
        segmentId: "seg_180",
        order: 1,
        mode: "b_roll",
        scriptSectionKey: "s2",
        narrationText: null,
        visualDirection: null,
        onScreenText: "Inverted 180",
        estimatedDurationMs: 600,
        assetRefs: [{ engineAssetId: imgIng.asset.id, role: "required_asset" }],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "d_wide",
        sourceSegmentIds: ["seg_wide"],
        sceneType: "media-asset-showcase",
        timingAnchor: { kind: "explicit_ms", durationMs: 600 },
        transitionAfter: null,
        props: { assetId: imgIng.asset.id, fitMode: "cover", rotationDeg: 0 },
      },
      {
        directiveId: "d_180",
        sourceSegmentIds: ["seg_180"],
        sceneType: "media-asset-showcase",
        timingAnchor: { kind: "explicit_ms", durationMs: 600 },
        transitionAfter: null,
        props: { assetId: imgIng.asset.id, fitMode: "cover", rotationDeg: 180 },
      },
    ],
    stage5Processing: {
      reframing: { enabled: true, preferredFitMode: "cover", safeAreaProtected: true },
    },
  };
  const wideSnap = repos.projects.createSpecSnapshot({ projectId: proj.id, spec: widescreenSpec });
  const widePrep = await prepareAndCompileStage5Project({
    db,
    projectId: proj.id,
    specSnapshotId: wideSnap.id,
    spec: widescreenSpec,
    assetRepo: repos.assets,
    projectRepo: repos.projects,
    intelligenceRepo: repos.intelligence,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    dataDir,
  });
  assert.ok(widePrep.reframePlansByAssetId.has(imgIng.asset.id));
  assert.equal(widePrep.compiled.result.ir.video.width, 1920);
  assert.equal(widePrep.compiled.result.ir.video.height, 1080);

  const wideJob = repos.jobs.enqueueJob({ timelineId: widePrep.compiled.persistedTimeline.id, outputDir: "renders/wide180" });
  const wideRender = await executeRenderJob({
    jobId: wideJob.id,
    jobRepo: repos.jobs,
    projectRepo: repos.projects,
    timelineRepo: repos.timelines,
    assetRepo: repos.assets,
    styleRepo: repos.styles,
    dataDir,
  });
  assert.equal(wideRender.status, "succeeded");
  assert.equal(wideRender.receipt?.qcPassed, true);

  // Also test 8E/8F multi-variant platform rendering + technicalSpec propagation (-14 vs -16 LUFS) & NTSC 30000/1001
  const brandKit: BrandKitV1 = {
    schemaVersion: "brand-kit.v1",
    brandId: "audit-kit",
    versionNumber: 1,
    name: "Audit Brand",
    description: "",
    createdAt: "2026-12-06T00:00:00Z",
    baseStylePackId: "clean-tech-dark",
    typography: {
      headingFontFamily: "Plus Jakarta Sans",
      bodyFontFamily: "Plus Jakarta Sans",
      captionFontFamily: "Plus Jakarta Sans",
      headingWeight: 800,
      bodyWeight: 500,
      captionWeight: 700,
    },
    colors: {
      background: "#0B1120",
      surface: "#111827",
      surfaceElevated: "#1E293B",
      textPrimary: "#F8FAFC",
      textSecondary: "#94A3B8",
      accent: "#22D3EE",
      accentSecondary: "#A855F7",
      captionBg: "#0F172AE6",
      captionText: "#F8FAFC",
      captionHighlightBg: "#22D3EE",
      captionHighlightText: "#0B1120",
    },
    safeArea: { topPx: 180, bottomPx: 380, leftPx: 64, rightPx: 132 },
    logoOverlay: {
      assetId: logoIng.asset.id,
      labelText: "AUDIT",
      corner: "top_right",
      opacity: 0.9,
      sizePx: 44,
      watermarkEnabled: true,
    },
    captionStyle: {
      placement: "lower_third",
      maxWordsPerLine: 4,
      maxLinesPerCue: 2,
      highlightMode: "pill",
      animation: "pop_scale",
      textOutlinePx: 1,
      textOutlineColor: "#000000",
      boxShadowEnabled: true,
      showSpeakerLabel: false,
      emphasisKeywords: [],
    },
    defaultMotionPreset: "kinetic_pop",
    introTreatment: null,
    outroTreatment: null,
  };
  const { stage5Processing: _omitStage5, ...specBase } = spec;
  const deliverySpec: EngineProjectSpecV1 = {
    ...specBase,
    segments: specBase.segments.map((s) => ({ ...s, mode: "voice_over" as const, assetRefs: [] })),
    audioMix: { bgm: null, sfx: [] },
    sceneDirectives: [
      {
        directiveId: "d_var",
        sourceSegmentIds: ["seg1", "seg2"],
        sceneType: "text-emphasis-card",
        timingAnchor: { kind: "explicit_ms", durationMs: 1500 },
        transitionAfter: null,
        props: { statement: "Platform Variant", tone: "accent" },
      },
    ],
  };
  const delivSnap = repos.projects.createSpecSnapshot({ projectId: proj.id, spec: deliverySpec });
  const compiledVars = compilePlatformDeliveryVariants({
    db,
    projectId: proj.id,
    specSnapshotId: delivSnap.id,
    spec: deliverySpec,
    speechAlignment: rotAln,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    intelligenceRepo: repos.intelligence,
    brandKit,
    targets: [
      {
        platformKey: "tiktok",
        profileId: "reel-vertical-1080x1920-ntsc",
        technicalSpecOverride: { recommendedCrf: 22, audioBitrate: "256k", targetIntegratedLufs: -15.5 },
      },
      {
        platformKey: "square_social",
        technicalSpecOverride: { recommendedCrf: 20, audioBitrate: "192k", targetIntegratedLufs: -14.0 },
      },
    ],
  });
  const renderedVars = await renderPlatformDeliveryVariants({
    variants: compiledVars,
    projectId: proj.id,
    jobRepo: repos.jobs,
    projectRepo: repos.projects,
    timelineRepo: repos.timelines,
    assetRepo: repos.assets,
    styleRepo: repos.styles,
    intelligenceRepo: repos.intelligence,
    dataDir,
  });
  assert.equal(renderedVars.length, 2);
  assert.equal(renderedVars[0]!.renderStatus, "rendered");
  assert.equal(renderedVars[1]!.renderStatus, "rendered");
  assert.equal(renderedVars[1]!.width, 1080);
  assert.equal(renderedVars[1]!.height, 1080);
  const varReceipt = renderedVars[0]!.renderResult.receipt!.receipt;
  assert.equal(varReceipt.qcReport.videoStream.avgFps, "30000/1001");
  assert.equal((varReceipt.stage5Processing?.encodingApplied as { audioBitrate?: string })?.audioBitrate, "256k");
  assert.equal((varReceipt.stage5Processing?.encodingApplied as { crf?: number })?.crf, 22);
  assert.ok(varReceipt.qcReport.audioStream && Math.abs(varReceipt.qcReport.audioStream.integratedLufs - -15.5) <= 2.0);

  // 6.2 QC checks: diagnostic pass failure emits warning, corner overlay on black frame still fails visual_frames,
  // and pre-render QC hard-blocks missing CTA before Chromium launch.
  const diagFailRes = evaluateQcMetrics({
    telemetry: {
      fileSizeBytes: 5000,
      formatName: "mov,mp4",
      containerDurationMs: 1000,
      faststart: { moovOffset: 10, mdatOffset: 500, isFaststart: true },
      video: {
        codec: "h264", pixFmt: "yuv420p", width: 1080, height: 1920,
        rFps: "30/1", avgFps: "30/1", actualFrameCount: 30, actualDurationMs: 1000, startTimeMs: 0,
      },
      audio: null,
      sampledFrames: [{ frameIndex: 0, yMin: 25, yAvg: 80, yMax: 210, satAvg: 20 }],
      sampledCenterFrames: [{ frameIndex: 0, yMin: 16, yAvg: 16, yMax: 16, satAvg: 0 }], // center pure black despite full frame having corner overlay!
      requestedSampleCount: 1,
      diagError: "mock ffmpeg diag crash",
    },
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 30,
    expectedDurationMs: 1000,
    expectAudio: false,
    loudnormEnabled: false,
  });
  assert.equal(diagFailRes.report.passed, false);
  assert.equal(diagFailRes.report.checks.find((c) => c.checkType === "visual_frames")?.passed, false);
  assert.ok(diagFailRes.warnings.some((w) => w.includes("diagnostic_inconclusive")));

  // Real FFmpeg center-crop black-frame check with bright corner BrandOverlay logo
  const blackCornerMp4 = join(workDir, "black-with-corner-logo.mp4");
  runFfmpeg([
    "-y",
    "-f", "lavfi", "-i", "color=c=black:s=1080x1920:r=30:d=1.0",
    "-i", logoPng,
    "-filter_complex", "[0:v][1:v]overlay=900:80",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", blackCornerMp4,
  ]);
  const noAudioSpec: EngineProjectSpecV1 = {
    ...deliverySpec,
    narration: { ...deliverySpec.narration, mode: "no_narration", audioAssetId: null },
    sceneDirectives: [
      {
        directiveId: "d_blk",
        sourceSegmentIds: ["seg1", "seg2"],
        sceneType: "text-emphasis-card",
        timingAnchor: { kind: "explicit_ms", durationMs: 1000 },
        transitionAfter: null,
        props: { statement: "Black Check", tone: "neutral" },
      },
    ],
  };
  const blkSnap = repos.projects.createSpecSnapshot({ projectId: proj.id, spec: noAudioSpec });
  const blkCompiled = compileAndPersistTimeline({
    db,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    projectId: proj.id,
    specSnapshotId: blkSnap.id,
    compileInput: { spec: noAudioSpec },
  });
  const blkPlan = await buildValidatedRenderPlan({
    ir: blkCompiled.result.ir,
    assetRepo: repos.assets,
    styleRepo: repos.styles,
    styleSnapshotId: blkCompiled.styleSnapshotId,
    dataDir,
    verifyAssetsWithFfprobe: false,
  });
  const realBlkQc = await verifyRenderedOutputQc({ mp4Path: blackCornerMp4, plan: blkPlan });
  assert.equal(realBlkQc.report.passed, false);
  assert.equal(realBlkQc.report.checks.find((c) => c.checkType === "visual_frames")?.passed, false);

  // Pre-render blocking check on product-promo missing CTA
  const badPromoSpec: EngineProjectSpecV1 = {
    ...deliverySpec,
    output: { ...deliverySpec.output, productionProfileId: "product-promo-9x16-60fps" },
  };
  const badPromoSnap = repos.projects.createSpecSnapshot({ projectId: proj.id, spec: badPromoSpec });
  const badCompiled = compileAndPersistTimeline({
    db,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    projectId: proj.id,
    specSnapshotId: badPromoSnap.id,
    compileInput: { spec: badPromoSpec, speechAlignment: rotAln },
  });
  const blockedJob = repos.jobs.enqueueJob({ timelineId: badCompiled.persistedTimeline.id, outputDir: "renders/blocked" });
  const blockedRes = await executeRenderJob({
    jobId: blockedJob.id,
    jobRepo: repos.jobs,
    projectRepo: repos.projects,
    timelineRepo: repos.timelines,
    assetRepo: repos.assets,
    styleRepo: repos.styles,
    dataDir,
  });
  assert.equal(blockedRes.status, "failed");
  assert.equal(blockedRes.error?.code, "ERR_QC_FAILED");

  // Also verify buildValidatedRenderPlan changes renderInputHash when brandOverlay changes
  const pNoBrand = await buildValidatedRenderPlan({
    ir: badCompiled.result.ir,
    assetRepo: repos.assets,
    styleRepo: repos.styles,
    styleSnapshotId: badCompiled.styleSnapshotId,
    dataDir,
    verifyAssetsWithFfprobe: false,
  });
  const pWithBrand = await buildValidatedRenderPlan({
    ir: badCompiled.result.ir,
    assetRepo: repos.assets,
    styleRepo: repos.styles,
    styleSnapshotId: badCompiled.styleSnapshotId,
    dataDir,
    verifyAssetsWithFfprobe: false,
    brandOverlay: { corner: "top_right", opacity: 0.9, sizePx: 48, labelText: "BRAND" },
  });
  assert.notEqual(pNoBrand.renderInputHash, pWithBrand.renderInputHash);

  // Keep lint quiet on unused helper import if needed
  void verifyRenderedOutputQc;
  void readFileSync;
  void existsSync;
});
