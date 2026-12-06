import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ingestLocalAsset } from "../../src/assets/index.js";
import { compileAndPersistTimeline } from "../../src/compiler/index.js";
import type { BrandKitV1, EngineProjectSpecV1, SpeechAlignmentV1 } from "../../src/contracts/index.js";
import { createEngineRepositories, openEngineDatabase, runMigrations } from "../../src/db/index.js";
import {
  buildProfileStyleOverrides,
  compilePlatformDeliveryVariants,
} from "../../src/delivery/index.js";
import { analyzeAndCacheMediaAsset } from "../../src/intelligence/index.js";
import { evaluateTimelineContentQc, verifyRenderedOutputQc } from "../../src/qc/index.js";
import { resolveProductionProfile } from "../../src/registry/index.js";
import {
  buildDeterministicVttFromTimeline,
  executeRenderJob,
} from "../../src/render/index.js";
import { alignNarrationToSpeech } from "../../src/speech/index.js";

function runFfmpeg(args: string[]): void {
  const res = spawnSync("ffmpeg", args, { shell: false, windowsHide: true, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg ${args.join(" ")} failed:\n${res.stderr}`);
  }
}

test("BrandKit immutability, multi-variant platform compilation & pre-render timeline/content QC", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-s5-brand-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = join(workDir, "data");
  const imgPath = join(workDir, "slide.png");
  runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x0ea5e9:s=1080x1080:d=0.1",
    "-frames:v",
    "1",
    imgPath,
  ]);

  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  t.after(() => db.close());
  runMigrations(db);
  const repos = createEngineRepositories(db);

  const imgAsset = await ingestLocalAsset(repos.assets, { sourcePath: imgPath, dataDir });
  const proj = repos.projects.createProject({
    title: "Multi-Variant Brand Test",
    originKind: "standalone_spec",
    runMode: "draft_preview",
  });

  const brandKit: BrandKitV1 = {
    schemaVersion: "brand-kit.v1",
    brandId: "gagan-studio-brand",
    versionNumber: 1,
    name: "Gagan Studio Dark",
    description: "Consistent studio brand kit",
    createdAt: "2026-12-06T00:00:00.000Z",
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
    safeArea: { topPx: 200, bottomPx: 360, leftPx: 64, rightPx: 140 },
    logoOverlay: null,
    captionStyle: {
      placement: "lower_third",
      maxWordsPerLine: 4,
      maxLinesPerCue: 2,
      highlightMode: "pill",
      animation: "pop_scale",
      textOutlinePx: 0,
      textOutlineColor: "#000000",
      boxShadowEnabled: true,
      showSpeakerLabel: false,
      emphasisKeywords: ["verified"],
    },
    defaultMotionPreset: "editorial_smooth",
    introTreatment: null,
    outroTreatment: null,
  };

  const savedKit = repos.intelligence.saveOrGetBrandKit({ kit: brandKit });
  assert.equal(savedKit.deduplicated, false);
  assert.equal(repos.intelligence.saveOrGetBrandKit({ kit: brandKit }).deduplicated, true);
  // Trigger prevents mutation on immutable brand_kits row
  assert.throws(() =>
    db.prepare("UPDATE brand_kits SET name = 'hacked' WHERE id = ?").run(savedKit.record.id)
  );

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
      [imgAsset.asset.id]: {
        engineAssetId: imgAsset.asset.id,
        sha256: imgAsset.asset.sha256,
        kind: "image",
        mimeType: imgAsset.asset.mimeType,
        width: 1080,
        height: 1080,
      },
    },
    narration: {
      mode: "no_narration",
      audioAssetId: null,
      externalTimingAssetId: null,
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections: [{ sectionKey: "s1", sectionType: "body", text: "Multi-format test" }],
    },
    segments: [
      {
        segmentId: "seg_1",
        order: 0,
        mode: "text_card",
        scriptSectionKey: "s1",
        narrationText: null,
        visualDirection: null,
        onScreenText: "Growth Chart",
        estimatedDurationMs: 1200,
        assetRefs: [{ engineAssetId: imgAsset.asset.id, role: "required_asset" }],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "d1",
        sourceSegmentIds: ["seg_1"],
        sceneType: "data-chart-scene",
        timingAnchor: { kind: "explicit_ms", durationMs: 1200 },
        transitionAfter: null,
        props: {
          chartType: "bar",
          heading: "Stage 5 Adoption",
          unit: "%",
          points: [
            { label: "Speed", value: 92, highlight: true },
            { label: "Clarity", value: 88 },
          ],
          motionPreset: "data_reveal",
        },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
    captions: { enabled: false, mode: "off", maxWordsPerLine: 4, maxLinesPerCue: 2 },
  };
  const specSnap = repos.projects.createSpecSnapshot({ projectId: proj.id, spec });

  // Compile across distinct roles, FPS (30/1 vs 30000/1001 NTSC), aspect ratios & safe areas
  const variants = compilePlatformDeliveryVariants({
    db,
    projectId: proj.id,
    specSnapshotId: specSnap.id,
    spec,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    intelligenceRepo: repos.intelligence,
    brandKit,
    brandKitDbId: savedKit.record.id,
    targets: [
      { platformKey: "instagram_reels" },
      { platformKey: "tiktok", profileId: "reel-vertical-1080x1920-ntsc" },
      { platformKey: "square_social" },
      { platformKey: "landscape_widescreen" },
    ],
  });
  assert.equal(variants.length, 4);
  assert.equal(variants[0]!.width, 1080);
  assert.equal(variants[0]!.height, 1920);
  assert.equal(variants[0]!.status, "compiled");
  assert.equal(variants[1]!.ir.video.fps.numerator, 30000);
  assert.equal(variants[1]!.ir.video.fps.denominator, 1001);
  assert.equal(variants[2]!.width, 1080);
  assert.equal(variants[2]!.height, 1080);
  assert.equal(variants[3]!.width, 1920);
  assert.equal(variants[3]!.height, 1080);
  assert.equal(repos.intelligence.listPlatformVariantsByProject(proj.id).length, 4);

  // Adversarial identity checks: same dimensions/FPS with distinct roles (talking-head vs educational-explainer),
  // distinct motion preset, brand overlay, caption animation, bitrate, CRF, LUFS must NOT collide;
  // identical inputs must reuse cleanly.
  const roleVariants = compilePlatformDeliveryVariants({
    db,
    projectId: proj.id,
    specSnapshotId: specSnap.id,
    spec,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    intelligenceRepo: repos.intelligence,
    brandKit,
    targets: [
      { platformKey: "instagram_reels", profileId: "talking-head-9x16-30fps" },
      { platformKey: "instagram_reels", profileId: "educational-explainer-9x16-30fps" },
      { platformKey: "instagram_reels", profileId: "talking-head-9x16-30fps", technicalSpecOverride: { recommendedCrf: 21, audioBitrate: "256k", targetIntegratedLufs: -16 } },
      { platformKey: "instagram_reels", profileId: "talking-head-9x16-30fps" }, // exact duplicate of [0] -> reuses!
    ],
  });
  assert.notEqual(roleVariants[0]!.timelineId, roleVariants[1]!.timelineId, "talking-head vs educational-explainer must not share timeline");
  assert.notEqual(roleVariants[0]!.irHash, roleVariants[1]!.irHash);
  assert.notEqual(roleVariants[0]!.timelineId, roleVariants[2]!.timelineId, "changed CRF/bitrate/LUFS must not share timeline");
  assert.equal(roleVariants[0]!.timelineId, roleVariants[3]!.timelineId, "identical inputs must reuse cleanly");
  assert.equal(roleVariants[3]!.reusedTimeline, true);

  // Pre-render timeline QC detects missing required CTA on product-promo-9x16-60fps & unused required asset
  const promoProfile = resolveProductionProfile("product-promo-9x16-60fps");
  const qc = evaluateTimelineContentQc({
    ir: variants[0]!.ir,
    spec,
    profile: promoProfile,
  });
  assert.equal(qc.passed, false);
  assert.ok(qc.errors.some((e) => e.includes("cta-endcard missing")));
  assert.ok(qc.warnings.some((w) => w.includes("unused")));
});

test("Real Stage 5 CPU-only Integration Render & Benchmark: 4:5 Portrait 30/1 FPS / Brand Logo / New 3 Scenes / Rich Captions / WebVTT / FFmpeg QC", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-s5-e2e-"));
  let dbHandle: { close(): void } | null = null;
  t.after(() => {
    try { dbHandle?.close(); } catch {}
    rmSync(workDir, { recursive: true, force: true });
  });

  const dataDir = join(workDir, "engine-data");
  const mediaDir = join(workDir, "media");
  mkdirSync(mediaDir, { recursive: true });

  const voPath = join(mediaDir, "vo.wav");
  const logoPath = join(mediaDir, "logo.png");
  const tileAPath = join(mediaDir, "tile-a.png");
  const tileBPath = join(mediaDir, "tile-b.png");

  // 3.6s 48kHz stereo narration audio
  runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=240:sample_rate=48000:duration=3.6",
    "-filter:a",
    "volume=-14dB",
    "-ac",
    "2",
    voPath,
  ]);
  runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x22d3ee:s=256x256:d=0.1",
    "-frames:v",
    "1",
    logoPath,
  ]);
  runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x1d4ed8:s=1080x1080:d=0.1",
    "-frames:v",
    "1",
    tileAPath,
  ]);
  runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x9333ea:s=1080x1080:d=0.1",
    "-frames:v",
    "1",
    tileBPath,
  ]);

  const { db } = openEngineDatabase({ dataDir });
  dbHandle = db;
  runMigrations(db);
  const repos = createEngineRepositories(db);

  const voIng = await ingestLocalAsset(repos.assets, { sourcePath: voPath, dataDir });
  const logoIng = await ingestLocalAsset(repos.assets, { sourcePath: logoPath, dataDir });
  const tileAIng = await ingestLocalAsset(repos.assets, { sourcePath: tileAPath, dataDir });
  const tileBIng = await ingestLocalAsset(repos.assets, { sourcePath: tileBPath, dataDir });

  // Measure real media analysis timing
  const tAnalysis0 = performance.now();
  const voAnalysis = await analyzeAndCacheMediaAsset({
    assetRepo: repos.assets,
    intelligenceRepo: repos.intelligence,
    assetId: voIng.asset.id,
    dataDir,
  });
  const tileAAnalysis = await analyzeAndCacheMediaAsset({
    assetRepo: repos.assets,
    intelligenceRepo: repos.intelligence,
    assetId: tileAIng.asset.id,
    dataDir,
  });
  const analysisMs = Math.round(performance.now() - tAnalysis0);
  assert.ok(voAnalysis.analysis.audio);
  assert.ok(tileAAnalysis.analysis.visual);

  const proj = repos.projects.createProject({
    title: "Stage 5 Real Benchmark Reel",
    originKind: "standalone_spec",
    runMode: "draft_preview",
  });

  // Align speech deterministically
  const aln = alignNarrationToSpeech({
    audioAssetSha256: voIng.asset.sha256,
    audioDurationMs: voIng.asset.durationMs!,
    language: "en",
    scriptSections: [
      { sectionKey: "s_chart", text: "Stage five verified metrics" },
      { sectionKey: "s_collage", text: "Multi frame collage grid" },
      { sectionKey: "s_loc", text: "Local deterministic studio" },
    ],
    recognition: {
      providerId: "test-injected",
      providerKind: "injected_mock",
      modelId: null,
      computeType: null,
      capabilities: {
        providerId: "test-injected",
        providerKind: "injected_mock",
        wordTimestamps: true,
        segmentTimestamps: true,
        confidenceScores: true,
        languageDetection: true,
        supportedLanguages: ["en"],
      },
      detectedLanguage: "en",
      text: "Stage five verified metrics Multi frame collage grid Local deterministic studio",
      segments: [
        { text: "Stage five verified metrics", startSec: 0, endSec: 1.2, startMs: 0, endMs: 1200 },
        { text: "Multi frame collage grid", startSec: 1.2, endSec: 2.4, startMs: 1200, endMs: 2400 },
        { text: "Local deterministic studio", startSec: 2.4, endSec: 3.6, startMs: 2400, endMs: 3600 },
      ],
      words: [
        { text: "Stage", startSec: 0.0, endSec: 0.3, startMs: 0, endMs: 300, confidence: 0.99 },
        { text: "five", startSec: 0.3, endSec: 0.6, startMs: 300, endMs: 600, confidence: 0.99 },
        { text: "verified", startSec: 0.6, endSec: 0.9, startMs: 600, endMs: 900, confidence: 0.99 },
        { text: "metrics", startSec: 0.9, endSec: 1.2, startMs: 900, endMs: 1200, confidence: 0.99 },
        { text: "Multi", startSec: 1.2, endSec: 1.5, startMs: 1200, endMs: 1500, confidence: 0.99 },
        { text: "frame", startSec: 1.5, endSec: 1.8, startMs: 1500, endMs: 1800, confidence: 0.99 },
        { text: "collage", startSec: 1.8, endSec: 2.1, startMs: 1800, endMs: 2100, confidence: 0.99 },
        { text: "grid", startSec: 2.1, endSec: 2.4, startMs: 2100, endMs: 2400, confidence: 0.99 },
        { text: "Local", startSec: 2.4, endSec: 2.8, startMs: 2400, endMs: 2800, confidence: 0.99 },
        { text: "deterministic", startSec: 2.8, endSec: 3.2, startMs: 2800, endMs: 3200, confidence: 0.99 },
        { text: "studio", startSec: 3.2, endSec: 3.6, startMs: 3200, endMs: 3600, confidence: 0.99 },
      ],
    },
  });
  const savedAln = repos.timelines.saveSpeechAlignment({
    audioAssetId: voIng.asset.id,
    scriptHash: aln.scriptHash,
    providerKind: "injected_mock",
    language: "en",
    alignmentJson: JSON.stringify(aln),
    wordCount: aln.words.length,
    meanConfidence: 0.99,
    alignmentInputHash: aln.alignmentInputHash,
  });

  // Use 4:5 Portrait profile (1080x1350 @ 30fps) with Brand Kit style overrides + logoOverlay
  const portraitProfile = resolveProductionProfile("reel-portrait-4x5-1080x1350-30fps");
  const spec: EngineProjectSpecV1 = {
    schemaVersion: "engine-project-spec.v1",
    projectId: proj.id,
    runMode: "draft_preview",
    origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
    output: {
      productionProfileId: portraitProfile.id,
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
      [tileAIng.asset.id]: {
        engineAssetId: tileAIng.asset.id,
        sha256: tileAIng.asset.sha256,
        kind: "image",
        mimeType: tileAIng.asset.mimeType,
        width: 1080,
        height: 1080,
      },
      [tileBIng.asset.id]: {
        engineAssetId: tileBIng.asset.id,
        sha256: tileBIng.asset.sha256,
        kind: "image",
        mimeType: tileBIng.asset.mimeType,
        width: 1080,
        height: 1080,
      },
    },
    narration: {
      mode: "audio_with_asr",
      audioAssetId: voIng.asset.id,
      externalTimingAssetId: null,
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections: [
        { sectionKey: "s_chart", sectionType: "body", text: "Stage five verified metrics" },
        { sectionKey: "s_collage", sectionType: "body", text: "Multi frame collage grid" },
        { sectionKey: "s_loc", sectionType: "body", text: "Local deterministic studio" },
      ],
    },
    segments: [
      {
        segmentId: "seg_1",
        order: 0,
        mode: "text_card",
        scriptSectionKey: "s_chart",
        narrationText: "Stage five verified metrics",
        visualDirection: null,
        onScreenText: "Metrics Chart",
        estimatedDurationMs: 1200,
        assetRefs: [],
      },
      {
        segmentId: "seg_2",
        order: 1,
        mode: "carousel_slide",
        scriptSectionKey: "s_collage",
        narrationText: "Multi frame collage grid",
        visualDirection: null,
        onScreenText: "Collage Grid",
        estimatedDurationMs: 1200,
        assetRefs: [
          { engineAssetId: tileAIng.asset.id, role: "required_asset" },
          { engineAssetId: tileBIng.asset.id, role: "required_asset" },
        ],
      },
      {
        segmentId: "seg_3",
        order: 2,
        mode: "text_card",
        scriptSectionKey: "s_loc",
        narrationText: "Local deterministic studio",
        visualDirection: null,
        onScreenText: "Studio Location",
        estimatedDurationMs: 1200,
        assetRefs: [],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "dir_chart",
        sourceSegmentIds: ["seg_1"],
        sceneType: "data-chart-scene",
        timingAnchor: { kind: "phrase_range", startSectionKey: "s_chart" },
        transitionAfter: null,
        props: {
          chartType: "progress_ring",
          heading: "Stage 5 Pipeline Readiness",
          unit: "%",
          points: [
            { label: "Quality", value: 98, highlight: true },
            { label: "Determinism", value: 100 },
          ],
          motionPreset: "data_reveal",
        },
      },
      {
        directiveId: "dir_collage",
        sourceSegmentIds: ["seg_2"],
        sceneType: "collage-grid-scene",
        timingAnchor: { kind: "phrase_range", startSectionKey: "s_collage" },
        transitionAfter: null,
        props: {
          layout: "2up_horizontal",
          heading: "Split Framing Comparison",
          tiles: [
            { assetId: tileAIng.asset.id, label: "Primary", fitMode: "cover" },
            { assetId: tileBIng.asset.id, label: "Secondary", fitMode: "cover" },
          ],
          motionPreset: "kinetic_pop",
        },
      },
      {
        directiveId: "dir_loc",
        sourceSegmentIds: ["seg_3"],
        sceneType: "location-badge-card",
        timingAnchor: { kind: "fill_remaining" },
        transitionAfter: null,
        props: {
          placeName: "Local Workstation Engine",
          regionLabel: "Stage 5 Render",
          coordinatesLabel: "CPU 48kHz / Rational FPS",
          calloutText: "Verified on disk without cloud dependencies",
          motionPreset: "editorial_smooth",
        },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
    captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
  };

  const specSnap = repos.projects.createSpecSnapshot({ projectId: proj.id, spec });
  const compiled = compileAndPersistTimeline({
    db,
    styleRepo: repos.styles,
    timelineRepo: repos.timelines,
    projectId: proj.id,
    specSnapshotId: specSnap.id,
    speechAlignmentId: savedAln.id,
    compileInput: {
      spec,
      speechAlignment: aln,
      styleOverrides: buildProfileStyleOverrides({ profile: portraitProfile }),
    },
  });

  // Verify VTT sidecar export
  const vtt = buildDeterministicVttFromTimeline(compiled.result.ir);
  assert.ok(vtt && vtt.startsWith("WEBVTT"));

  // Pre-render QC passes with zero errors
  const preQc = evaluateTimelineContentQc({
    ir: compiled.result.ir,
    spec,
    profile: portraitProfile,
  });
  assert.equal(preQc.passed, true);

  const job = repos.jobs.enqueueJob({
    timelineId: compiled.persistedTimeline.id,
    outputDir: `renders/${proj.id}`,
  });

  const tRender0 = performance.now();
  const execRes = await executeRenderJob({
    jobId: job.id,
    jobRepo: repos.jobs,
    projectRepo: repos.projects,
    timelineRepo: repos.timelines,
    assetRepo: repos.assets,
    styleRepo: repos.styles,
    dataDir,
    brandOverlay: {
      logoAssetId: logoIng.asset.id,
      labelText: "GAGAN STUDIO",
      corner: "top_right",
      opacity: 0.92,
      sizePx: 44,
    },
    captionStyleExtended: {
      animation: "karaoke_fill",
      textOutlinePx: 1,
      textOutlineColor: "#000000",
      emphasisKeywords: ["verified"],
    },
  });
  const totalRenderMs = Math.round(performance.now() - tRender0);

  assert.equal(execRes.status, "succeeded");
  assert.ok(execRes.receipt);
  assert.equal(execRes.receipt.qcPassed, true);

  const finalMp4 = resolve(dataDir, execRes.receipt.receipt.artifacts.finalMp4Path);
  assert.ok(existsSync(finalMp4), `Expected final MP4 at '${finalMp4}'`);

  const qcReport = execRes.receipt.receipt.qcReport;
  assert.equal(qcReport.videoStream.width, 1080);
  assert.equal(qcReport.videoStream.height, 1350);
  assert.ok(qcReport.checks.some((c) => c.checkType === "audio_clipping" && c.passed));
  assert.ok(qcReport.checks.some((c) => c.checkType === "freeze_frames"));
  assert.ok(qcReport.checks.some((c) => c.checkType === "letterbox_bars"));

  // Emit exact observed CPU benchmark JSON to test info log
  const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  t.diagnostic(
    `BENCHMARK ${JSON.stringify({
      profileId: portraitProfile.id,
      width: qcReport.videoStream.width,
      height: qcReport.videoStream.height,
      avgFps: qcReport.videoStream.avgFps,
      totalFrames: qcReport.videoStream.actualFrameCount,
      actualDurationMs: qcReport.videoStream.actualDurationMs,
      analysisMs,
      totalRenderMs,
      fileSizeBytes: execRes.receipt.receipt.metrics.fileSizeBytes,
      integratedLufs: qcReport.audioStream?.integratedLufs,
      truePeakDbtp: qcReport.audioStream?.truePeakDbtp,
      qcPassed: qcReport.passed,
      rssMb,
    })}`
  );
});
