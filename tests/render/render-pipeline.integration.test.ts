import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { ingestLocalAsset } from "../../src/assets/index.js";
import { compileAndPersistTimeline } from "../../src/compiler/index.js";
import type { EngineProjectSpecV1, SpeechAlignmentV1 } from "../../src/contracts/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";
import { parseSignalstatsOutput, verifyRenderedOutputQc } from "../../src/qc/index.js";
import {
  buildValidatedRenderPlan,
  cleanupOrQuarantineAttemptArtifacts,
  executeRenderJob,
  promoteStagingArtifactAtomic,
  recoverInterruptedRenderJobs,
  RenderResourceLimiter,
  resolveJobAttemptPaths,
  type LocalFontFaceSpec,
} from "../../src/render/index.js";
import { alignNarrationToSpeech } from "../../src/speech/index.js";

function runFfmpegFixture(args: string[]): { stdout: string; stderr: string } {
  const res = spawnSync("ffmpeg", args, { shell: false, windowsHide: true, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg ${args.join(" ")} failed:\n${res.stderr}`);
  }
  return { stdout: res.stdout, stderr: res.stderr };
}

function generateTestMediaFixtures(dir: string) {
  mkdirSync(dir, { recursive: true });
  const voPath = join(dir, "vo.wav");
  const vo44MonoPath = join(dir, "vo44-mono.wav");
  const bgmPath = join(dir, "bgm.wav");
  const sfxPath = join(dir, "sfx.wav");
  const imgPath = join(dir, "chart.png");
  const clipMp4Path = join(dir, "showcase-clip.mp4");
  const shortClipMp4Path = join(dir, "short-clip.mp4");

  // 2.6s 48kHz stereo narration
  runFfmpegFixture([
    "-y", "-v", "error", "-f", "lavfi",
    "-i", "aevalsrc='0.35*sin(2*PI*240*t)*(0.5+0.5*sin(2*PI*3*t))+0.18*sin(2*PI*480*t)':s=48000:d=2.6",
    "-ac", "2", "-c:a", "pcm_s16le", voPath,
  ]);

  // 2.4s 44.1kHz mono narration for sample-clock conversion test
  runFfmpegFixture([
    "-y", "-v", "error", "-f", "lavfi",
    "-i", "aevalsrc='0.35*sin(2*PI*260*t)*(0.5+0.5*sin(2*PI*4*t))':s=44100:d=2.4",
    "-ac", "1", "-c:a", "pcm_s16le", vo44MonoPath,
  ]);

  // 4.0s BGM harmonic pad @ 48kHz stereo
  runFfmpegFixture([
    "-y", "-v", "error", "-f", "lavfi",
    "-i", "aevalsrc='0.22*sin(2*PI*110*t)+0.15*sin(2*PI*165*t)':s=48000:d=4.0",
    "-ac", "2", "-c:a", "pcm_s16le", bgmPath,
  ]);

  // 0.25s chime SFX @ 48kHz stereo
  runFfmpegFixture([
    "-y", "-v", "error", "-f", "lavfi",
    "-i", "aevalsrc='0.4*sin(2*PI*880*t)*exp(-10*t)':s=48000:d=0.25",
    "-ac", "2", "-c:a", "pcm_s16le", sfxPath,
  ]);

  // High-contrast 1080x1080 graphic card PNG
  runFfmpegFixture([
    "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=#1E293B:s=1080x1080:d=1",
    "-vf", "drawbox=x=120:y=160:w=840:h=760:color=#38BDF8@0.9:t=fill,drawbox=x=240:y=320:w=600:h=420:color=#F8FAFC@0.95:t=fill",
    "-frames:v", "1", imgPath,
  ]);

  // 1.5s video + audio showcase MP4 @ 30fps (longer than 1.25s scene)
  runFfmpegFixture([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=size=720x720:rate=30:duration=1.5",
    "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*330*t)':s=48000:d=1.5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-movflags", "+faststart",
    clipMp4Path,
  ]);

  // 0.6s short video + audio MP4 @ 30fps (shorter than 1.4s scene -> exercises Freeze tail hold)
  runFfmpegFixture([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=size=720x720:rate=30:duration=0.6",
    "-f", "lavfi", "-i", "aevalsrc='0.28*sin(2*PI*392*t)':s=48000:d=0.6",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-movflags", "+faststart",
    shortClipMp4Path,
  ]);

  return { voPath, vo44MonoPath, bgmPath, sfxPath, imgPath, clipMp4Path, shortClipMp4Path };
}

function makeAlignment(shaVo: string, durationMs = 2600): SpeechAlignmentV1 {
  const words = [
    { text: "Build", startSec: 0.08, endSec: 0.35, confidence: 0.96 },
    { text: "real", startSec: 0.4, endSec: 0.65, confidence: 0.95 },
    { text: "reels.", startSec: 0.7, endSec: 1.0, confidence: 0.94 },
    { text: "Every", startSec: 1.1, endSec: 1.38, confidence: 0.92 },
    { text: "frame", startSec: 1.42, endSec: 1.72, confidence: 0.95 },
    { text: "verified.", startSec: 1.8, endSec: durationMs === 2400 ? 2.25 : 2.35, confidence: 0.97 },
  ];

  return alignNarrationToSpeech({
    audioAssetSha256: shaVo,
    audioDurationMs: durationMs,
    language: "en",
    scriptSections: [
      { sectionKey: "hook", text: "Build real reels." },
      { sectionKey: "body", text: "Every frame verified." },
    ],
    recognition: {
      providerId: "stage3-it-asr",
      providerKind: "injected_mock",
      modelId: "small",
      computeType: "int8",
      capabilities: {
        providerId: "stage3-it-asr",
        providerKind: "injected_mock",
        wordTimestamps: true,
        segmentTimestamps: true,
        confidenceScores: true,
        languageDetection: true,
        supportedLanguages: ["en", "hi", "hinglish"],
      },
      detectedLanguage: "en",
      text: words.map((w) => w.text).join(" "),
      segments: [{ text: "all", startSec: 0.08, endSec: durationMs === 2400 ? 2.25 : 2.35 }],
      words,
    },
  });
}

function inspectSpecificFrames(mp4Path: string, indices: number[]) {
  const unique = [...new Set(indices)].sort((a, b) => a - b);
  const selectExpr = unique.map((i) => `eq(n\\,${i})`).join("+");
  const { stdout } = runFfmpegFixture([
    "-v", "error", "-i", mp4Path,
    "-vf", `select='${selectExpr}',signalstats,metadata=mode=print:file=-`,
    "-an", "-sn", "-dn", "-f", "null", "-",
  ]);
  return parseSignalstatsOutput(stdout);
}

test(
  "Stage 3 Hardened Real Integration: All 9 Scenes, Captions, Custom Font, Transitions, Short Video, 44.1kHz Audio & Atomic Crash Recovery",
  async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "stage3-it-hardened-"));
    const dataDir = join(tempRoot, "engine-data");
    const dbPath = join(dataDir, "engine.sqlite");
    const fixtures = generateTestMediaFixtures(join(tempRoot, "fixtures"));

    const { db } = openEngineDatabase({ dbPath });
    runMigrations(db);
    const repos = createEngineRepositories(db);

    try {
      // 1. Ingest media fixtures via Stage 1.4 pipeline
      const voIngest = await ingestLocalAsset(repos.assets, { sourcePath: fixtures.voPath, expectedMediaKind: "audio", dataDir });
      const vo44Ingest = await ingestLocalAsset(repos.assets, { sourcePath: fixtures.vo44MonoPath, expectedMediaKind: "audio", dataDir });
      const bgmIngest = await ingestLocalAsset(repos.assets, { sourcePath: fixtures.bgmPath, expectedMediaKind: "audio", dataDir });
      const sfxIngest = await ingestLocalAsset(repos.assets, { sourcePath: fixtures.sfxPath, expectedMediaKind: "audio", dataDir });
      const imgIngest = await ingestLocalAsset(repos.assets, { sourcePath: fixtures.imgPath, expectedMediaKind: "image", dataDir });
      const clipIngest = await ingestLocalAsset(repos.assets, { sourcePath: fixtures.clipMp4Path, expectedMediaKind: "video", dataDir });
      const shortClipIngest = await ingestLocalAsset(repos.assets, { sourcePath: fixtures.shortClipMp4Path, expectedMediaKind: "video", dataDir });

      const project = repos.projects.createProject({
        id: "proj-stage3-hardened",
        title: "Stage 3 Hardened Integration",
        originKind: "standalone_spec",
        runMode: "draft_preview",
      });

      // 2. Job 1: hook-kinetic-title + media-asset-showcase + cta-endcard with fade+slide transitions & lower_third pill captions
      const alignment = makeAlignment(voIngest.asset.sha256, 2600);
      const spec1: EngineProjectSpecV1 = {
        schemaVersion: "engine-project-spec.v1",
        projectId: project.id,
        runMode: "draft_preview",
        origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
        output: {
          productionProfileId: "reel-vertical-1080x1920-30fps",
          stylePackId: "clean-tech-dark",
          language: "en",
        },
        resolvedAssets: {
          vo: { engineAssetId: voIngest.asset.id, sha256: voIngest.asset.sha256, kind: "audio", mimeType: voIngest.asset.mimeType, durationMs: 2600, sampleRateHz: 48000, channels: 2 },
          bgm: { engineAssetId: bgmIngest.asset.id, sha256: bgmIngest.asset.sha256, kind: "audio", mimeType: bgmIngest.asset.mimeType, durationMs: 4000, sampleRateHz: 48000, channels: 2 },
          sfx: { engineAssetId: sfxIngest.asset.id, sha256: sfxIngest.asset.sha256, kind: "audio", mimeType: sfxIngest.asset.mimeType, durationMs: 250, sampleRateHz: 48000, channels: 2 },
          chart: { engineAssetId: imgIngest.asset.id, sha256: imgIngest.asset.sha256, kind: "image", mimeType: imgIngest.asset.mimeType, width: 1080, height: 1080 },
        },
        narration: {
          mode: "audio_with_asr",
          audioAssetId: voIngest.asset.id,
          externalTimingAssetId: null,
          trimStartMs: 0,
          trimEndMs: null,
          scriptSections: [
            { sectionKey: "hook", sectionType: "hook", text: "Build real reels." },
            { sectionKey: "body", sectionType: "body", text: "Every frame verified." },
          ],
        },
        segments: [
          { segmentId: "seg-hook", order: 0, mode: "voice_over", scriptSectionKey: "hook", narrationText: "Build real reels.", visualDirection: "Hook", onScreenText: "BUILD REAL REELS", estimatedDurationMs: 1100, assetRefs: [] },
          { segmentId: "seg-showcase", order: 1, mode: "carousel_slide", scriptSectionKey: "body", narrationText: "Every frame verified.", visualDirection: "Chart", onScreenText: "FRAME EXACT", estimatedDurationMs: 800, assetRefs: [{ engineAssetId: imgIngest.asset.id, role: "brand_visual" }] },
          { segmentId: "seg-cta", order: 2, mode: "text_card", scriptSectionKey: "body", narrationText: "Every frame verified.", visualDirection: "CTA", onScreenText: "STAGE 3", estimatedDurationMs: 700, assetRefs: [] },
        ],
        sceneDirectives: [
          { directiveId: "dir-hook", sourceSegmentIds: ["seg-hook"], sceneType: "hook-kinetic-title", timingAnchor: { kind: "phrase_range", startSectionKey: "hook" }, transitionAfter: { type: "fade", durationMs: 200 }, props: { headline: "Build Real Reels", emphasisWord: "Real" } },
          { directiveId: "dir-showcase", sourceSegmentIds: ["seg-showcase"], sceneType: "media-asset-showcase", timingAnchor: { kind: "explicit_ms", durationMs: 800 }, transitionAfter: { type: "slide", durationMs: 200 }, props: { assetId: imgIngest.asset.id, overlayTitle: "Local Asset Verified", fitMode: "contain", muted: true } },
          { directiveId: "dir-cta", sourceSegmentIds: ["seg-cta"], sceneType: "cta-endcard", timingAnchor: { kind: "fill_remaining" }, transitionAfter: null, props: { headline: "Zero Drift Rendering", ctaText: "Stage 3 Complete" } },
        ],
        audioMix: {
          bgm: { engineAssetId: bgmIngest.asset.id, gainDb: -16, fadeInMs: 150, fadeOutMs: 250, ducking: { enabled: true, duckGainDb: -10, thresholdDb: -24, attackMs: 20, releaseMs: 200 } },
          sfx: [{ id: "sfx-hit", engineAssetId: sfxIngest.asset.id, anchor: { kind: "absolute_ms", timelineMs: 120 }, gainDb: -6 }],
        },
        captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
      };

      const spec1Rec = repos.projects.createSpecSnapshot({ projectId: project.id, spec: spec1, activate: true });
      const compiled1 = compileAndPersistTimeline({
        db, styleRepo: repos.styles, timelineRepo: repos.timelines,
        projectId: project.id, specSnapshotId: spec1Rec.id,
        compileInput: { spec: spec1, speechAlignment: alignment },
      });

      const job1 = repos.jobs.enqueueJob({ timelineId: compiled1.persistedTimeline.id, outputDir: join(dataDir, "renders", project.id) });
      const limiter = new RenderResourceLimiter(1);
      const run1 = await executeRenderJob({
        jobId: job1.id, jobRepo: repos.jobs, projectRepo: repos.projects, timelineRepo: repos.timelines,
        assetRepo: repos.assets, styleRepo: repos.styles, dataDir, resourceLimiter: limiter, keepIntermediateTracks: true,
      });

      assert.equal(run1.status, "succeeded", `Job1 failed: ${run1.error?.code} ${run1.error?.message}`);
      assert.ok(run1.receipt && run1.qcResult?.report.passed);
      assert.equal(run1.qcResult.report.avSyncOffsetMs, 0);
      assert.equal(run1.qcResult.report.audioStream?.initialPadding, 1024);

      // Verify all render_artifacts storage_relpath values are normalized POSIX paths relative to dataDir
      const job1Arts = repos.jobs.listRenderArtifactsByJobId(job1.id);
      const committedArts = job1Arts.filter((a) => a.status === "committed");
      assert.ok(committedArts.length >= 4);
      for (const art of committedArts) {
        assert.equal(isAbsolute(art.storageRelpath), false, `Expected relative storage_relpath, got ${art.storageRelpath}`);
        assert.ok(!art.storageRelpath.includes("\\"), `Expected POSIX slashes in ${art.storageRelpath}`);
        assert.ok(existsSync(resolve(dataDir, art.storageRelpath)));
      }

      // Inspect M1 frames explicitly on Job 1 MP4: frame 0 foreground visible, fade midpoint, slide midpoint, outgoing last/incoming first
      const s0 = compiled1.result.ir.scenes[0]!;
      const s1 = compiled1.result.ir.scenes[1]!;
      const s2 = compiled1.result.ir.scenes[2]!;
      const m1Frames = inspectSpecificFrames(run1.receipt.receipt.artifacts.finalMp4Path, [
        0,
        Math.floor((s1.startFrame + s0.endFrame) / 2),
        Math.max(0, s0.endFrame - 1),
        s1.startFrame,
        Math.floor((s2.startFrame + s1.endFrame) / 2),
        s2.startFrame,
      ]);
      assert.ok(m1Frames.length >= 5);
      // Frame 0 of hook-kinetic-title must have visible bright text foreground (Ymax >> background 22)
      assert.ok(m1Frames[0]!.yMax > 120, `Frame 0 foreground appeared missing/dim: Ymax=${m1Frames[0]!.yMax}`);
      // Every inspected boundary & transition midpoint frame must remain clearly non-blank
      for (const mf of m1Frames) {
        assert.ok(mf.yMax > 80, `Transition/boundary frame ${mf.frameIndex} dimmed or blank: Ymax=${mf.yMax}`);
      }

      // 3. Job 2: Render ALL 6 remaining scenes + top_safe/underline captions + customFont WOFF2 + 44.1kHz mono audio!
      const fontCopyDir = join(tempRoot, "custom-fonts");
      mkdirSync(fontCopyDir, { recursive: true });
      const fontsourceDir = resolve(process.cwd(), "node_modules/@fontsource/plus-jakarta-sans/files");
      const customFont500 = join(fontCopyDir, "custom-500.woff2");
      const customFont700 = join(fontCopyDir, "custom-700.woff2");
      const customFont800 = join(fontCopyDir, "custom-800.woff2");
      copyFileSync(join(fontsourceDir, "plus-jakarta-sans-latin-500-normal.woff2"), customFont500);
      copyFileSync(join(fontsourceDir, "plus-jakarta-sans-latin-700-normal.woff2"), customFont700);
      copyFileSync(join(fontsourceDir, "plus-jakarta-sans-latin-800-normal.woff2"), customFont800);
      const customFonts = new Map<string, readonly Omit<LocalFontFaceSpec, "publicRelPath">[]>([
        [
          "AuditCustomSans",
          [
            { family: "AuditCustomSans", weight: "500", style: "normal", sourcePath: customFont500, format: "woff2" },
            { family: "AuditCustomSans", weight: "700", style: "normal", sourcePath: customFont700, format: "woff2" },
            { family: "AuditCustomSans", weight: "800", style: "normal", sourcePath: customFont800, format: "woff2" },
          ],
        ],
      ]);

      const align44 = makeAlignment(vo44Ingest.asset.sha256, 2400);
      const specAll6: EngineProjectSpecV1 = {
        schemaVersion: "engine-project-spec.v1",
        projectId: project.id,
        runMode: "draft_preview",
        origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
        output: {
          productionProfileId: "reel-vertical-1080x1920-30fps",
          stylePackId: "clean-tech-dark",
          language: "en",
        },
        resolvedAssets: {
          vo44: { engineAssetId: vo44Ingest.asset.id, sha256: vo44Ingest.asset.sha256, kind: "audio", mimeType: vo44Ingest.asset.mimeType, durationMs: 2400, sampleRateHz: 44100, channels: 1 },
        },
        narration: {
          mode: "audio_with_asr",
          audioAssetId: vo44Ingest.asset.id,
          externalTimingAssetId: null,
          trimStartMs: 0,
          trimEndMs: null,
          scriptSections: [
            { sectionKey: "hook", sectionType: "hook", text: "Build real reels." },
            { sectionKey: "body", sectionType: "body", text: "Every frame verified." },
          ],
        },
        segments: [
          { segmentId: "s-1", order: 0, mode: "voice_over", scriptSectionKey: "hook", narrationText: "Build real reels.", visualDirection: "Caption card", onScreenText: "CAPTION CARD", estimatedDurationMs: 400, assetRefs: [] },
          { segmentId: "s-2", order: 1, mode: "carousel_slide", scriptSectionKey: "body", narrationText: "Every frame verified.", visualDirection: "Process steps", onScreenText: "STEPS", estimatedDurationMs: 400, assetRefs: [] },
          { segmentId: "s-3", order: 2, mode: "text_card", scriptSectionKey: "body", narrationText: "Metric", visualDirection: "Metric", onScreenText: "METRIC", estimatedDurationMs: 400, assetRefs: [] },
          { segmentId: "s-4", order: 3, mode: "carousel_slide", scriptSectionKey: "body", narrationText: "Comparison", visualDirection: "Comparison", onScreenText: "COMPARE", estimatedDurationMs: 400, assetRefs: [] },
          { segmentId: "s-5", order: 4, mode: "text_card", scriptSectionKey: "body", narrationText: "Emphasis", visualDirection: "Emphasis", onScreenText: "EMPHASIS", estimatedDurationMs: 400, assetRefs: [] },
          { segmentId: "s-6", order: 5, mode: "voice_over", scriptSectionKey: "body", narrationText: "Pause", visualDirection: "Pause", onScreenText: "PAUSE", estimatedDurationMs: 400, assetRefs: [] },
        ],
        sceneDirectives: [
          { directiveId: "d-card", sourceSegmentIds: ["s-1"], sceneType: "narration-caption-card", timingAnchor: { kind: "explicit_ms", durationMs: 400 }, transitionAfter: { type: "fade", durationMs: 100 }, props: { title: "Caption Card Scene", body: "Stage 3 test", badge: "01", highlightPhrase: "Verified" } },
          { directiveId: "d-steps", sourceSegmentIds: ["s-2"], sceneType: "infographic-process-steps", timingAnchor: { kind: "explicit_ms", durationMs: 400 }, transitionAfter: null, props: { heading: "Process", steps: [{ label: "Plan" }, { label: "Render", detail: "Chromium" }], activeStepIndex: 1 } },
          { directiveId: "d-metric", sourceSegmentIds: ["s-3"], sceneType: "metric-highlight", timingAnchor: { kind: "explicit_ms", durationMs: 400 }, transitionAfter: null, props: { label: "Sample Clock", value: "48k", unit: "Hz", delta: "0 drift" } },
          { directiveId: "d-cmp", sourceSegmentIds: ["s-4"], sceneType: "data-stat-comparison", timingAnchor: { kind: "explicit_ms", durationMs: 400 }, transitionAfter: null, props: { heading: "Clock Comparison", leftLabel: "Before", leftValue: "100ms", rightLabel: "After", rightValue: "0ms", highlightSide: "right" } },
          { directiveId: "d-emp", sourceSegmentIds: ["s-5"], sceneType: "text-emphasis-card", timingAnchor: { kind: "explicit_ms", durationMs: 400 }, transitionAfter: null, props: { statement: "Sample exact output.", supportingLine: "No silent fallback.", tone: "success" } },
          { directiveId: "d-pause", sourceSegmentIds: ["s-6"], sceneType: "pause-beat", timingAnchor: { kind: "fill_remaining" }, transitionAfter: null, props: { label: "HOLD", visualHold: "ambient" } },
        ],
        audioMix: { bgm: null, sfx: [] },
        captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
      };

      const specAll6Rec = repos.projects.createSpecSnapshot({ projectId: project.id, spec: specAll6, activate: true });
      const compiledAll6 = compileAndPersistTimeline({
        db, styleRepo: repos.styles, timelineRepo: repos.timelines,
        projectId: project.id, specSnapshotId: specAll6Rec.id,
        compileInput: {
          spec: specAll6,
          speechAlignment: align44,
          styleOverrides: {
            typography: {
              headingFontFamily: "AuditCustomSans",
              bodyFontFamily: "AuditCustomSans",
              captionFontFamily: "AuditCustomSans",
            },
            captions: {
              placement: "top_safe",
              highlightMode: "underline",
            },
          },
        },
      });
      const jobAll6 = repos.jobs.enqueueJob({ timelineId: compiledAll6.persistedTimeline.id, outputDir: join(dataDir, "renders", project.id) });
      const runAll6 = await executeRenderJob({
        jobId: jobAll6.id, jobRepo: repos.jobs, projectRepo: repos.projects, timelineRepo: repos.timelines,
        assetRepo: repos.assets, styleRepo: repos.styles, dataDir, resourceLimiter: limiter, customFonts,
      });

      assert.equal(runAll6.status, "succeeded", `6-scene custom-font render failed: ${runAll6.error?.code} ${runAll6.error?.message}`);
      assert.ok(runAll6.qcResult?.report.passed);
      assert.equal(runAll6.qcResult.report.videoStream.actualFrameCount, 72);
      // Sample midpoints of ALL 6 scenes explicitly to confirm none rendered blank
      const midpoints = compiledAll6.result.ir.scenes.map((scn) => Math.floor((scn.startFrame + scn.endFrame) / 2));
      const all6FrameStats = inspectSpecificFrames(runAll6.receipt!.receipt.artifacts.finalMp4Path, [0, ...midpoints]);
      assert.equal(all6FrameStats.length, 7);
      for (const f of all6FrameStats) {
        assert.ok(f.yMax > 60, `Scene midpoint frame ${f.frameIndex} looked blank/dark: Ymax=${f.yMax}`);
      }

      // 4. Short video asset (< scene duration) deterministic <Freeze> final-frame hold + longer video showcase
      const shortVidSpec: EngineProjectSpecV1 = {
        schemaVersion: "engine-project-spec.v1",
        projectId: project.id,
        runMode: "draft_preview",
        origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
        output: { productionProfileId: "reel-vertical-1080x1920-24fps", stylePackId: "clean-tech-dark", language: "en" },
        resolvedAssets: {
          shortv: { engineAssetId: shortClipIngest.asset.id, sha256: shortClipIngest.asset.sha256, kind: "video", mimeType: shortClipIngest.asset.mimeType, durationMs: 600, width: 720, height: 720, hasAudio: true, sampleRateHz: 48000, channels: 2 },
        },
        narration: { mode: "no_narration", audioAssetId: null, externalTimingAssetId: null, trimStartMs: 0, trimEndMs: null, scriptSections: [] },
        segments: [
          { segmentId: "sv-1", order: 0, mode: "existing_footage", scriptSectionKey: null, narrationText: null, visualDirection: "Hold final frame after 0.6s", onScreenText: "SHORT", estimatedDurationMs: 1400, assetRefs: [{ engineAssetId: shortClipIngest.asset.id, role: "required_asset" }] },
        ],
        sceneDirectives: [
          { directiveId: "dv-1", sourceSegmentIds: ["sv-1"], sceneType: "media-asset-showcase", timingAnchor: { kind: "explicit_ms", durationMs: 1400 }, transitionAfter: null, props: { assetId: shortClipIngest.asset.id, overlayTitle: "Short Source Held", fitMode: "cover", muted: false } },
        ],
        audioMix: { bgm: null, sfx: [] },
        captions: { enabled: false, mode: "off", maxWordsPerLine: 4, maxLinesPerCue: 2 },
      };
      const specShortVid = repos.projects.createSpecSnapshot({ projectId: project.id, spec: shortVidSpec, activate: true });
      const compiledShortVid = compileAndPersistTimeline({
        db, styleRepo: repos.styles, timelineRepo: repos.timelines,
        projectId: project.id, specSnapshotId: specShortVid.id,
        compileInput: { spec: shortVidSpec },
      });
      const jobShortVid = repos.jobs.enqueueJob({ timelineId: compiledShortVid.persistedTimeline.id, outputDir: join(dataDir, "renders", project.id) });
      const runShortVid = await executeRenderJob({
        jobId: jobShortVid.id, jobRepo: repos.jobs, projectRepo: repos.projects, timelineRepo: repos.timelines,
        assetRepo: repos.assets, styleRepo: repos.styles, dataDir, resourceLimiter: limiter,
      });
      assert.equal(runShortVid.status, "succeeded", `Short video showcase failed: ${runShortVid.error?.code} ${runShortVid.error?.message}`);
      assert.equal(runShortVid.qcResult?.report.passed, true);
      const tailFrames = inspectSpecificFrames(runShortVid.receipt!.receipt.artifacts.finalMp4Path, [0, 15, 28, runShortVid.qcResult!.report.videoStream.actualFrameCount - 1]);
      for (const tf of tailFrames) {
        assert.ok(tf.yMax > 100, `Short video tail frame ${tf.frameIndex} blanked instead of holding: Ymax=${tf.yMax}`);
      }

      // Also exercise longer video (1.5s source in 1.25s scene)
      const longVidSpec: EngineProjectSpecV1 = {
        ...shortVidSpec,
        resolvedAssets: {
          showcase: { engineAssetId: clipIngest.asset.id, sha256: clipIngest.asset.sha256, kind: "video", mimeType: clipIngest.asset.mimeType, durationMs: 1500, width: 720, height: 720, hasAudio: true, sampleRateHz: 48000, channels: 2 },
        },
        segments: [
          { segmentId: "sv-2", order: 0, mode: "existing_footage", scriptSectionKey: null, narrationText: null, visualDirection: "Trim", onScreenText: "LONG", estimatedDurationMs: 1250, assetRefs: [{ engineAssetId: clipIngest.asset.id, role: "required_asset" }] },
        ],
        sceneDirectives: [
          { directiveId: "dv-2", sourceSegmentIds: ["sv-2"], sceneType: "media-asset-showcase", timingAnchor: { kind: "explicit_ms", durationMs: 1250 }, transitionAfter: null, props: { assetId: clipIngest.asset.id, overlayTitle: "Longer Source Trimmed", fitMode: "contain", muted: true } },
        ],
      };
      const specLongVid = repos.projects.createSpecSnapshot({ projectId: project.id, spec: longVidSpec, activate: true });
      const compiledLongVid = compileAndPersistTimeline({
        db, styleRepo: repos.styles, timelineRepo: repos.timelines,
        projectId: project.id, specSnapshotId: specLongVid.id,
        compileInput: { spec: longVidSpec },
      });
      const jobLongVid = repos.jobs.enqueueJob({ timelineId: compiledLongVid.persistedTimeline.id, outputDir: join(dataDir, "renders", project.id) });
      const runLongVid = await executeRenderJob({
        jobId: jobLongVid.id, jobRepo: repos.jobs, projectRepo: repos.projects, timelineRepo: repos.timelines,
        assetRepo: repos.assets, styleRepo: repos.styles, dataDir, resourceLimiter: limiter,
      });
      assert.equal(runLongVid.status, "succeeded");
      assert.equal(runLongVid.qcResult?.report.videoStream.actualFrameCount, 30);

      // 5. Post-Promotion Crash Consistency & Atomic SQLite Rollback (C1)
      // A) Stale worker lease rollback inside commitSucceededRender rolls back receipt, qc_checks, committed artifacts & status
      const rollbackJob = repos.jobs.enqueueJob({ timelineId: compiledLongVid.persistedTimeline.id, outputDir: join(dataDir, "renders", project.id) });
      repos.jobs.claimQueuedJob({ jobId: rollbackJob.id, workerRunId: "real-wkr", workerPid: 111, leaseDurationMs: 30000 });
      for (const s of ["aligning_speech", "compiling_timeline", "mixing_audio", "rendering_video", "muxing_av", "verifying_qc"] as const) {
        repos.jobs.transitionJobStatus({ jobId: rollbackJob.id, workerRunId: "real-wkr", toStatus: s });
      }
      const fakeReceipt = structuredClone(runLongVid.receipt!.receipt);
      fakeReceipt.jobId = rollbackJob.id;
      assert.throws(
        () =>
          repos.jobs.commitSucceededRender({
            jobId: rollbackJob.id,
            workerRunId: "stale-hijack-wkr",
            receipt: fakeReceipt,
            committedArtifacts: [{ artifactRole: "final_mp4", storageRelpath: "renders/fake/final.mp4", sha256: "a".repeat(64), byteSize: 123 }],
          }),
        (e: unknown) => e instanceof EngineError && e.code === "ERR_DB_STALE_WORKER_LEASE"
      );
      assert.equal(repos.jobs.getReceiptByJobId(rollbackJob.id), null);
      assert.equal(repos.jobs.listRenderArtifactsByJobId(rollbackJob.id).length, 0);
      assert.equal(repos.jobs.getJobById(rollbackJob.id)?.status, "verifying_qc");

      // B) Simulated crash AFTER filesystem promotion to attempt-1/final.mp4 BEFORE commitSucceededRender:
      const postPromoCrashJob = repos.jobs.enqueueJob({ timelineId: compiledLongVid.persistedTimeline.id, outputDir: join(dataDir, "renders", project.id) });
      repos.jobs.claimQueuedJob({ jobId: postPromoCrashJob.id, workerRunId: "crashed-promo-wkr", workerPid: 99998, leaseDurationMs: 1, nowIso: "2025-01-01T00:00:00.000Z" });
      for (const s of ["aligning_speech", "compiling_timeline", "mixing_audio", "rendering_video", "muxing_av", "verifying_qc"] as const) {
        repos.jobs.transitionJobStatus({ jobId: postPromoCrashJob.id, workerRunId: "crashed-promo-wkr", toStatus: s, nowIso: "2025-01-01T00:00:00.000Z" });
      }
      const crashPaths = resolveJobAttemptPaths({ dataDir, projectId: project.id, jobId: postPromoCrashJob.id, attemptNumber: postPromoCrashJob.attemptNumber });
      mkdirSync(crashPaths.stagingDir, { recursive: true });
      writeFileSync(crashPaths.finalMp4TmpPath, "promoted-orphan-mp4");
      writeFileSync(crashPaths.timelineIrTmpPath, "{}");
      await promoteStagingArtifactAtomic(crashPaths.finalMp4TmpPath, crashPaths.finalMp4Path);
      await promoteStagingArtifactAtomic(crashPaths.timelineIrTmpPath, crashPaths.timelineIrPath);
      assert.equal(existsSync(crashPaths.finalMp4Path), true);

      const rec1 = recoverInterruptedRenderJobs({ jobRepo: repos.jobs, currentWorkerRunId: "boot-recovery-1", dataDir, nowIso: "2026-12-06T04:00:00.000Z" });
      assert.ok(rec1.recoveredJobs.some((j) => j.id === postPromoCrashJob.id));
      assert.equal(repos.jobs.getJobById(postPromoCrashJob.id)?.status, "failed");
      assert.equal(repos.jobs.getJobById(postPromoCrashJob.id)?.errorCode, "ERR_PROCESS_INTERRUPTED");
      assert.equal(existsSync(crashPaths.finalMp4Path), false, "Post-promotion orphan final.mp4 must be quarantined");
      assert.equal(existsSync(crashPaths.timelineIrPath), false, "Post-promotion orphan timeline.ir.json must be quarantined");
      assert.equal(existsSync(run1.receipt.receipt.artifacts.finalMp4Path), true, "Committed receipt final.mp4 must NEVER be touched");

      // Idempotent second recovery call
      const rec2 = recoverInterruptedRenderJobs({ jobRepo: repos.jobs, currentWorkerRunId: "boot-recovery-2", dataDir, nowIso: "2026-12-06T04:01:00.000Z" });
      assert.equal(rec2.recoveredJobs.length, 0);
      assert.equal(rec2.reconciled.reconciledJobIds.length, 0);
      assert.equal(existsSync(run1.receipt.receipt.artifacts.finalMp4Path), true);

      // Fail rollbackJob if still active (or already recovered), then actually EXECUTE a retry attempt to succeeded!
      if (repos.jobs.getJobById(rollbackJob.id)?.status !== "failed") {
        repos.jobs.failJob({ jobId: rollbackJob.id, workerRunId: "real-wkr", errorCode: "ERR_PROCESS_INTERRUPTED", errorMessage: "Simulated crash" });
      }
      const retryJob = repos.jobs.createRetryAttempt({ parentJobId: rollbackJob.id, outputDir: join(dataDir, "renders", project.id) });
      assert.ok(retryJob.attemptNumber > rollbackJob.attemptNumber);
      const runRetry = await executeRenderJob({
        jobId: retryJob.id, jobRepo: repos.jobs, projectRepo: repos.projects, timelineRepo: repos.timelines,
        assetRepo: repos.assets, styleRepo: repos.styles, dataDir, resourceLimiter: limiter,
      });
      assert.equal(runRetry.status, "succeeded");
      assert.equal(existsSync(runRetry.receipt!.receipt.artifacts.finalMp4Path), true);
      assert.equal(existsSync(run1.receipt.receipt.artifacts.finalMp4Path), true);

      // 6. Real Mid-Render Cancellation & Asset SHA-256 Tamper Rejection
      const jobCancel = repos.jobs.enqueueJob({ timelineId: compiledLongVid.persistedTimeline.id, outputDir: join(dataDir, "renders", project.id) });
      const ac = new AbortController();
      const cancelTimer = setTimeout(() => {
        try { repos.jobs.requestCancellation({ jobId: jobCancel.id, reason: "Cancel audit" }); } catch {}
        ac.abort();
      }, 450);
      const runCancel = await executeRenderJob({
        jobId: jobCancel.id, jobRepo: repos.jobs, projectRepo: repos.projects, timelineRepo: repos.timelines,
        assetRepo: repos.assets, styleRepo: repos.styles, dataDir, resourceLimiter: limiter, abortSignal: ac.signal,
      });
      clearTimeout(cancelTimer);
      assert.equal(runCancel.status, "cancelled");
      assert.equal(repos.jobs.getReceiptByJobId(jobCancel.id), null);
      assert.equal(limiter.activeCount, 0);

      // Corrupt img blob 1 byte -> ERR_ASSET_SHA256_MISMATCH
      const origPng = readFileSync(imgIngest.storageAbsPath);
      origPng[origPng.length - 1] = origPng[origPng.length - 1]! ^ 0xff;
      writeFileSync(imgIngest.storageAbsPath, origPng);
      const corruptJob = repos.jobs.enqueueJob({ timelineId: compiled1.persistedTimeline.id, outputDir: join(dataDir, "renders", project.id) });
      const runCorrupt = await executeRenderJob({
        jobId: corruptJob.id, jobRepo: repos.jobs, projectRepo: repos.projects, timelineRepo: repos.timelines,
        assetRepo: repos.assets, styleRepo: repos.styles, dataDir, resourceLimiter: limiter,
      });
      assert.equal(runCorrupt.status, "failed");
      assert.equal(runCorrupt.job.errorCode, "ERR_ASSET_SHA256_MISMATCH");
      cleanupOrQuarantineAttemptArtifacts({
        jobRepo: repos.jobs, dataDir,
        attemptDir: resolveJobAttemptPaths({ dataDir, projectId: project.id, jobId: job1.id, attemptNumber: job1.attemptNumber }).attemptDir,
        jobId: job1.id, mode: "cleanup_failed",
      });
      assert.equal(existsSync(run1.receipt.receipt.artifacts.finalMp4Path), true);

      // Verify clean bad-QC check still triggers on black 15-frame silent MP4
      const badMp4 = join(tempRoot, "bad-qc.mp4");
      runFfmpegFixture([
        "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=1080x1920:r=30:d=0.5",
        "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000:d=0.5",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", badMp4,
      ]);
      const cleanPlanForQc = await buildValidatedRenderPlan({
        ir: compiledLongVid.result.ir, assetRepo: repos.assets, styleRepo: repos.styles,
        dataDir, styleSnapshotId: compiledLongVid.styleSnapshotId, verifyAssetsWithFfprobe: false,
      });
      const badQc = await verifyRenderedOutputQc({ mp4Path: badMp4, plan: cleanPlanForQc });
      assert.equal(badQc.report.passed, false);
      assert.equal(badQc.report.checks.find((c) => c.checkType === "frame_count")?.passed, false);
      assert.equal(badQc.report.checks.find((c) => c.checkType === "audio_silence")?.passed, false);
      assert.equal(badQc.report.checks.find((c) => c.checkType === "visual_frames")?.passed, false);
    } finally {
      db.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
);
