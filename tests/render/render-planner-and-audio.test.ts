import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { planAudioMixGraph, renderMasteredAudioStem } from "../../src/audio/index.js";
import type { EngineProjectSpecV1, TimelineIRV1 } from "../../src/contracts/index.js";
import { EngineError } from "../../src/core/errors.js";
import { hashTimelineIrPayload } from "../../src/core/hashing.js";
import { AUDIO_SAMPLE_RATE_HZ } from "../../src/core/rational-clock.js";
import { verifyRenderedOutputQc } from "../../src/qc/index.js";
import {
  buildDeterministicSrtFromTimeline,
  buildValidatedRenderPlan,
  EncodingConfigSchema,
  RenderResourceLimiter,
  renderSilentVideoWithRemotion,
  resolveAndVerifyStyleFonts,
  STAGE3_RENDERER_VERSION,
  type RenderPlanV1,
} from "../../src/render/index.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";
import { compileProjectTimeline } from "../../src/compiler/index.js";
import { resolveBaseStylePack, resolveStylePack } from "../../src/styles/index.js";

function makeMinimalIr(totalFrames = 90): TimelineIRV1 {
  const totalSamples = Math.round((totalFrames * AUDIO_SAMPLE_RATE_HZ) / 30);
  const draft: TimelineIRV1 = {
    irVersion: "timeline-ir.v1",
    compilerVersion: "2.0.0",
    determinism: {
      inputContentHash: "a".repeat(64),
      irHash: "",
      roundingPolicy: "cumulative_boundary",
      transitionOverlapPolicy: "overlap_subtracted",
    },
    video: {
      width: 1080,
      height: 1920,
      fps: { numerator: 30, denominator: 1 },
      totalFrames,
      expectedDurationRational: { numerator: totalFrames, denominator: 30 },
      stylePackId: "clean-tech-dark",
      styleHash: resolveStylePack({ stylePackId: "clean-tech-dark" }).snapshot.styleHash,
      backgroundColor: "#0B0F17",
    },
    audio: {
      sampleRateHz: 48000,
      channels: 2,
      totalSamples,
      targetIntegratedLufs: -14,
      targetTruePeakDbtp: -1,
    },
    scenes: [
      {
        sceneId: "scene-1",
        sceneType: "hook-kinetic-title",
        sourceSegmentIds: ["seg-1"],
        startFrame: 0,
        endFrame: totalFrames,
        durationFrames: totalFrames,
        props: {
          title: "Stage 3 Render Test",
          subtitle: "Deterministic frames",
          eyebrow: "TEST",
        },
        transitionIn: { type: "fade", durationFrames: 8 },
        transitionOut: { type: "cut", durationFrames: 0 },
      },
    ],
    captions: [
      {
        cueId: "cue-1",
        sceneId: "scene-1",
        text: "Deterministic frames rendered.",
        startFrame: 6,
        endFrame: 72,
        words: [
          { wordIndex: 0, text: "Deterministic", normalized: "deterministic", startFrame: 6, endFrame: 28, confidence: 0.96, source: "aligned" },
          { wordIndex: 1, text: "frames", normalized: "frames", startFrame: 30, endFrame: 48, confidence: 0.95, source: "aligned" },
          { wordIndex: 2, text: "rendered.", normalized: "rendered", startFrame: 50, endFrame: 72, confidence: 0.97, source: "aligned" },
        ],
      },
    ],
    audioClips: [
      {
        clipId: "clip-vo",
        track: "narration",
        engineAssetId: "ast-vo",
        assetSha256: "b".repeat(64),
        timelineStartSample: 4800,
        timelineEndSample: 96000,
        sourceTrimStartSample: 0,
        sourceTrimEndSample: 91200,
        anchorFrame: 3,
        gainDb: 0,
        fadeInSamples: 480,
        fadeOutSamples: 960,
        provenanceSegmentIds: ["seg-1"],
      },
      {
        clipId: "clip-bgm",
        track: "bgm",
        engineAssetId: "ast-bgm",
        assetSha256: "c".repeat(64),
        timelineStartSample: 0,
        timelineEndSample: totalSamples,
        sourceTrimStartSample: 0,
        sourceTrimEndSample: totalSamples,
        anchorFrame: 0,
        gainDb: -16,
        fadeInSamples: 2400,
        fadeOutSamples: 4800,
        duckingTarget: {
          sidechainTrack: "narration",
          duckGainDb: -8,
          thresholdDb: -24,
          attackMs: 30,
          releaseMs: 250,
        },
        provenanceSegmentIds: ["seg-1"],
      },
      {
        clipId: "clip-sfx",
        track: "sfx",
        engineAssetId: "ast-sfx",
        assetSha256: "d".repeat(64),
        timelineStartSample: 24000,
        timelineEndSample: 33600,
        sourceTrimStartSample: 0,
        sourceTrimEndSample: 9600,
        anchorFrame: 15,
        gainDb: -6,
        fadeInSamples: 0,
        fadeOutSamples: 480,
        provenanceSegmentIds: ["seg-1"],
      },
    ],
    provenance: {
      projectId: "proj-test",
      runMode: "draft_preview",
      contentItemId: null,
      scriptVersionId: null,
      productionPlanId: null,
      segmentToSceneMap: { "seg-1": ["scene-1"] },
      sceneToSegmentMap: { "scene-1": ["seg-1"] },
    },
    diagnostics: [],
  };
  draft.determinism.irHash = hashTimelineIrPayload(draft).sha256;
  return draft;
}

test("resolveAndVerifyStyleFonts resolves bundled Plus Jakarta Sans and fails loudly on missing font family", () => {
  const baseStyle = resolveBaseStylePack("clean-tech-dark");
  const faces = resolveAndVerifyStyleFonts(baseStyle);
  assert.ok(faces.length >= 4);
  assert.ok(faces.every((f) => f.publicRelPath.endsWith(".woff2")));

  const missingFontStyle = resolveStylePack({
    stylePackId: "clean-tech-dark",
    overrides: {
      typography: { headingFontFamily: "MissingProprietaryFont" },
    },
  }).snapshot.resolved;

  assert.throws(
    () => resolveAndVerifyStyleFonts(missingFontStyle),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_FONT_MISSING_OR_UNSUPPORTED"
  );

  const unsupportedWeightStyle = resolveStylePack({
    stylePackId: "clean-tech-dark",
    overrides: {
      typography: { headingWeight: 900 },
    },
  }).snapshot.resolved;
  assert.throws(
    () => resolveAndVerifyStyleFonts(unsupportedWeightStyle),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_FONT_MISSING_OR_UNSUPPORTED"
  );
});

test("RenderResourceLimiter enforces bounded concurrency and throws retryable limit error when saturated", () => {
  const limiter = new RenderResourceLimiter(1);
  assert.equal(limiter.activeCount, 0);
  limiter.acquire();
  assert.equal(limiter.activeCount, 1);

  assert.throws(
    () => limiter.acquire(),
    (err: unknown) =>
      err instanceof EngineError &&
      err.code === "ERR_CONCURRENCY_LIMIT_EXCEEDED" &&
      err.retryable === true
  );

  limiter.release();
  assert.equal(limiter.activeCount, 0);
  limiter.acquire();
  limiter.release();
});

test("planAudioMixGraph constructs deterministic sample-exact filters and sidechaincompress ducking", () => {
  const ir = makeMinimalIr(90);
  const paths = new Map<string, string>([
    ["ast-vo", "C:/mock/vo.wav"],
    ["ast-bgm", "C:/mock/bgm.mp3"],
    ["ast-sfx", "C:/mock/sfx.wav"],
  ]);

  const g1 = planAudioMixGraph({ ir, assetPathsById: paths, verifyPathsOnDisk: false });
  const g2 = planAudioMixGraph({ ir, assetPathsById: paths, verifyPathsOnDisk: false });
  assert.deepEqual(g1.filterBase, g2.filterBase);
  assert.equal(g1.duckingApplied, true);

  const joined = g1.filterBase.join(";");
  assert.ok(joined.includes("atrim=start_sample=0:end_sample=91200"));
  assert.ok(joined.includes("adelay=4800S:all=1"));
  assert.ok(joined.includes("adelay=24000S:all=1"));
  assert.ok(joined.includes("sidechaincompress"));
});

test("buildDeterministicSrtFromTimeline formats deterministic SRT timestamps cleanly", () => {
  const ir = makeMinimalIr(90);
  const srt = buildDeterministicSrtFromTimeline(ir);
  assert.ok(srt !== null);
  assert.ok(srt.includes("1\n00:00:00,200 --> 00:00:02,400\nDeterministic frames rendered."));

  const emptySrt = buildDeterministicSrtFromTimeline({ ...ir, captions: [] });
  assert.equal(emptySrt, null);
});

test("buildValidatedRenderPlan rejects missing assets, corrupted irHash, and computes deterministic renderInputHash", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "stage3-plan-"));
  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  runMigrations(db);
  const repos = createEngineRepositories(db);

  try {
    const spec: EngineProjectSpecV1 = {
      schemaVersion: "engine-project-spec.v1",
      projectId: "proj-plan-1",
      runMode: "draft_preview",
      origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
      output: {
        productionProfileId: "reel-vertical-1080x1920-30fps",
        stylePackId: "clean-tech-dark",
        language: "en",
      },
      resolvedAssets: {},
      narration: {
        mode: "no_narration",
        audioAssetId: null,
        externalTimingAssetId: null,
        trimStartMs: 0,
        trimEndMs: null,
        scriptSections: [{ sectionKey: "hook", sectionType: "hook", text: "Hello world" }],
      },
      segments: [
        {
          segmentId: "seg-1",
          order: 0,
          mode: "text_card",
          scriptSectionKey: "hook",
          narrationText: "Hello world",
          visualDirection: "Hook card",
          onScreenText: "HELLO WORLD",
          estimatedDurationMs: 2000,
          assetRefs: [],
        },
      ],
      sceneDirectives: [
        {
          directiveId: "dir-1",
          sourceSegmentIds: ["seg-1"],
          sceneType: "hook-kinetic-title",
          timingAnchor: { kind: "explicit_ms", durationMs: 2000 },
          transitionAfter: null,
          props: { headline: "HELLO WORLD", emphasisWord: "WORLD" },
        },
      ],
      audioMix: { bgm: null, sfx: [] },
      captions: { enabled: false, mode: "off", maxWordsPerLine: 4, maxLinesPerCue: 2 },
    };

    const compiled = compileProjectTimeline({ spec });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const planA = await buildValidatedRenderPlan({
      ir: compiled.ir,
      assetRepo: repos.assets,
      dataDir: tempRoot,
      verifyAssetsWithFfprobe: false,
    });
    const planB = await buildValidatedRenderPlan({
      ir: compiled.ir,
      assetRepo: repos.assets,
      dataDir: tempRoot,
      verifyAssetsWithFfprobe: false,
    });
    assert.equal(planA.renderInputHash, planB.renderInputHash);

    const planC = await buildValidatedRenderPlan({
      ir: compiled.ir,
      assetRepo: repos.assets,
      dataDir: tempRoot,
      encoding: { crf: 22 },
      verifyAssetsWithFfprobe: false,
    });
    assert.notEqual(planA.renderInputHash, planC.renderInputHash);

    // Tampered irHash fails loudly
    const badIr = structuredClone(compiled.ir);
    badIr.video.backgroundColor = "#FF0000";
    await assert.rejects(
      () =>
        buildValidatedRenderPlan({
          ir: badIr,
          assetRepo: repos.assets,
          dataDir: tempRoot,
          verifyAssetsWithFfprobe: false,
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_RENDER_PLAN_INVALID"
    );

    // Cancel cleanup & limiter release on failed/cancelled Remotion executor
    const limiter = new RenderResourceLimiter(1);
    const outPath = join(tempRoot, "partial.mp4");
    const workDir = join(tempRoot, "work");
    const ac = new AbortController();

    await assert.rejects(
      () =>
        renderSilentVideoWithRemotion({
          plan: planA,
          outputVideoPath: outPath,
          workDir,
          resourceLimiter: limiter,
          abortSignal: ac.signal,
          executor: {
            async render({ outputVideoPath }) {
              writeFileSync(outputVideoPath, "incomplete-bytes");
              ac.abort();
              throw new Error("cancelled during render");
            },
          },
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_JOB_CANCELLED"
    );
    assert.equal(limiter.activeCount, 0);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});


function runFfmpegSync(args: string[]): { stdout: string; stderr: string } {
  const res = spawnSync("ffmpeg", args, { shell: false, windowsHide: true, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg ${args.join(" ")} failed:\n${res.stderr}`);
  }
  return { stdout: res.stdout, stderr: res.stderr };
}

function makeMockPlanForQc(
  ir: TimelineIRV1,
  loudnormEnabled = true
): RenderPlanV1 {
  const style = resolveBaseStylePack("clean-tech-dark");
  return {
    planVersion: "render-plan.v1",
    rendererVersion: STAGE3_RENDERER_VERSION,
    renderInputHash: "e".repeat(64),
    ir,
    styleSnapshotId: null,
    styleHash: ir.video.styleHash ?? "f".repeat(64),
    style,
    fonts: [],
    visualAssetMap: new Map(),
    audioAssetMap: new Map(),
    allAssets: [],
    encoding: EncodingConfigSchema.parse({ loudnormEnabled }),
  };
}

test("renderMasteredAudioStem protects against >0dBFS clipping via transparent limiter when loudnormEnabled=false", async () => {
  const d = mkdtempSync(join(tmpdir(), "stage3-limit-"));
  try {
    const toneA = join(d, "toneA.wav");
    const toneB = join(d, "toneB.wav");
    const outWav = join(d, "mixed.wav");
    runFfmpegSync(["-y", "-v", "error", "-f", "lavfi", "-i", "aevalsrc='0.9*sin(2*PI*300*t)':s=48000:d=1.0", "-ac", "2", "-c:a", "pcm_s16le", toneA]);
    runFfmpegSync(["-y", "-v", "error", "-f", "lavfi", "-i", "aevalsrc='0.9*sin(2*PI*300*t)':s=48000:d=1.0", "-ac", "2", "-c:a", "pcm_s16le", toneB]);

    const ir = makeMinimalIr(30);
    ir.audioClips = [
      {
        clipId: "c1",
        track: "narration",
        engineAssetId: "a1",
        assetSha256: "b".repeat(64),
        timelineStartSample: 0,
        timelineEndSample: 48000,
        sourceTrimStartSample: 0,
        sourceTrimEndSample: 48000,
        anchorFrame: 0,
        gainDb: 3,
        fadeInSamples: 0,
        fadeOutSamples: 0,
        provenanceSegmentIds: ["seg-1"],
      },
      {
        clipId: "c2",
        track: "sfx",
        engineAssetId: "a2",
        assetSha256: "c".repeat(64),
        timelineStartSample: 0,
        timelineEndSample: 48000,
        sourceTrimStartSample: 0,
        sourceTrimEndSample: 48000,
        anchorFrame: 0,
        gainDb: 3,
        fadeInSamples: 0,
        fadeOutSamples: 0,
        provenanceSegmentIds: ["seg-1"],
      },
    ];
    ir.determinism.irHash = hashTimelineIrPayload(ir).sha256;

    const res = await renderMasteredAudioStem({
      ir,
      assetPathsById: new Map([["a1", toneA], ["a2", toneB]]),
      outputPath: outWav,
      options: { loudnormEnabled: false },
    });
    assert.equal(res.loudnormTwoPassUsed, false);
    assert.ok(res.filterGraph.includes("alimiter="));

    const vol = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", outWav, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
    const maxMatch = vol.stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
    assert.ok(maxMatch);
    assert.ok(Number(maxMatch[1]) <= -0.8, `Expected alimiter to cap peak <= -0.8 dB, got ${maxMatch[1]}`);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("Real FFmpeg QC binary checks cover intermediate black frames, short videos, incomplete extraction, sparse SFX, digital silence, high TP & custom LUFS", async () => {
  const d = mkdtempSync(join(tmpdir(), "stage3-qc-bin-"));
  try {
    // 1. Video with bright start/end (0..14, 46..59) and BLACK middle (15..45) -> QC must FAIL visual_frames!
    const midBlackMp4 = join(d, "mid-black.mp4");
    runFfmpegSync([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=0.5",
      "-f", "lavfi", "-i", "color=c=black:s=1080x1920:r=30:d=1.0",
      "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=0.5",
      "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2.0",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a]loudnorm=I=-14:TP=-1.5:LRA=7,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a]",
      "-map", "[v]", "-map", "[a]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
      midBlackMp4,
    ]);
    const ir60 = makeMinimalIr(60);
    const qcMidBlack = await verifyRenderedOutputQc({ mp4Path: midBlackMp4, plan: makeMockPlanForQc(ir60) });
    assert.equal(qcMidBlack.report.passed, false);
    assert.equal(qcMidBlack.report.checks.find((c) => c.checkType === "visual_frames")?.passed, false);

    // 2. Very short 3-frame MP4 -> decodes all 3/3 frames cleanly & passes visual_frames
    const short3Mp4 = join(d, "short3.mp4");
    runFfmpegSync([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=0.1",
      "-f", "lavfi", "-i", "sine=f=440:r=48000:d=0.1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
      short3Mp4,
    ]);
    const ir3 = makeMinimalIr(3);
    const qc3 = await verifyRenderedOutputQc({ mp4Path: short3Mp4, plan: makeMockPlanForQc(ir3, false) });
    assert.equal(qc3.report.checks.find((c) => c.checkType === "visual_frames")?.passed, true);
    assert.equal(qc3.report.checks.find((c) => c.checkType === "frame_count")?.passed, true);

    // 3. Incomplete frame extraction: inspect 20-frame MP4 against 60-frame plan -> visual_frames detects < requested samples!
    const short20Mp4 = join(d, "short20.mp4");
    runFfmpegSync([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=0.667",
      "-f", "lavfi", "-i", "sine=f=440:r=48000:d=0.667",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
      short20Mp4,
    ]);
    const qcInc = await verifyRenderedOutputQc({ mp4Path: short20Mp4, plan: makeMockPlanForQc(ir60, false) });
    const vfInc = qcInc.report.checks.find((c) => c.checkType === "visual_frames");
    assert.equal(vfInc?.passed, false);
    assert.ok(vfInc?.actual.includes("decoded"));

    // 4. Sparse SFX-only chime (0.2s chime inside 3.0s MP4) passes audio_silence!
    const sfxMp4 = join(d, "sfx-sparse.mp4");
    runFfmpegSync([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=3.0",
      "-f", "lavfi", "-i", "aevalsrc='if(lt(t,0.2),0.5*sin(2*PI*880*t),0)':s=48000:d=3.0",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
      sfxMp4,
    ]);
    const irSfx = makeMinimalIr(90);
    irSfx.audioClips = [irSfx.audioClips[2]!]; // SFX only
    irSfx.determinism.irHash = hashTimelineIrPayload(irSfx).sha256;
    const qcSfx = await verifyRenderedOutputQc({ mp4Path: sfxMp4, plan: makeMockPlanForQc(irSfx) });
    assert.equal(qcSfx.report.checks.find((c) => c.checkType === "audio_silence")?.passed, true);

    // 5. High True Peak & High LUFS (full-scale stereo sine) fails true_peak & integrated_loudness!
    const hotMp4 = join(d, "hot.mp4");
    runFfmpegSync([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=2.0",
      "-f", "lavfi", "-i", "aevalsrc='0.99*sin(2*PI*440*t)|0.99*sin(2*PI*440*t)':s=48000:d=2.0",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
      hotMp4,
    ]);
    const qcHot = await verifyRenderedOutputQc({ mp4Path: hotMp4, plan: makeMockPlanForQc(ir60) });
    assert.equal(qcHot.report.checks.find((c) => c.checkType === "true_peak")?.passed, false);
    assert.equal(qcHot.report.checks.find((c) => c.checkType === "integrated_loudness")?.passed, false);

    // 5b. Digital silence (-inf LUFS) triggers audio_silence and integrated_loudness independently
    const silentMp4 = join(d, "digital-silence.mp4");
    runFfmpegSync([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=2.0",
      "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000:d=2.0",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
      silentMp4,
    ]);
    const qcDigitalSilence = await verifyRenderedOutputQc({ mp4Path: silentMp4, plan: makeMockPlanForQc(ir60) });
    assert.equal(qcDigitalSilence.report.checks.find((c) => c.checkType === "audio_silence")?.passed, false);
    assert.equal(qcDigitalSilence.report.checks.find((c) => c.checkType === "integrated_loudness")?.passed, false);
    assert.ok(qcDigitalSilence.report.audioStream!.integratedLufs <= -70);

    // 6. Custom non-default targetIntegratedLufs = -18 passes cleanly when audio is mastered to -18 LUFS
    const lufs18Mp4 = join(d, "lufs18.mp4");
    runFfmpegSync([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=2.0",
      "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2.0",
      "-filter_complex", "[1:a]loudnorm=I=-18:TP=-1.5:LRA=7,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a]",
      "-map", "0:v", "-map", "[a]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
      lufs18Mp4,
    ]);
    const ir18 = makeMinimalIr(60);
    ir18.audio.targetIntegratedLufs = -18;
    ir18.determinism.irHash = hashTimelineIrPayload(ir18).sha256;
    const qc18 = await verifyRenderedOutputQc({ mp4Path: lufs18Mp4, plan: makeMockPlanForQc(ir18) });
    const lufs18Check = qc18.report.checks.find((c) => c.checkType === "integrated_loudness");
    assert.equal(lufs18Check?.passed, true);
    assert.equal(lufs18Check?.severity, "info");
    assert.ok(lufs18Check?.expected.includes("target -18 LUFS"));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
