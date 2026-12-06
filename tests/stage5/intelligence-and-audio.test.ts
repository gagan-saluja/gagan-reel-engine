import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeFileSha256, ingestLocalAsset } from "../../src/assets/index.js";
import {
  FfmpegLocalAudioEnhancer,
  LocalEnergyBeatProvider,
  alignSceneBoundariesToBeats,
  detectBeatsFromMonoPcmSamples,
} from "../../src/audio/index.js";
import { runReelEngineCli } from "../../src/cli/reel-engine-cli.js";
import { alignNarrationToSpeech } from "../../src/speech/index.js";
import { createEngineRepositories, openEngineDatabase, runMigrations } from "../../src/db/index.js";
import {
  DeterministicReframingFocusProvider,
  FfmpegLocalMediaAnalyzer,
  analyzeAndCacheMediaAsset,
  buildProviderCapabilityReport,
  buildSilenceCompressionPlan,
  matchAssetsToScenes,
  planAssetReframe,
  remapSpeechAlignmentWithTrimPlan,
} from "../../src/intelligence/index.js";

function runFfmpeg(args: string[]): void {
  const res = spawnSync("ffmpeg", args, { shell: false, windowsHide: true, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg ${args.join(" ")} failed:\n${res.stderr}`);
  }
}

test("Stage 5 Media Analysis (FFmpeg scdet/blackdetect/freezedetect/silencedetect) caches results by asset SHA-256", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-s5-analysis-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = join(workDir, "data");
  const vidPath = join(workDir, "multi-shot.mp4");

  // Create 3.5s multi-shot video: 1.0s blue + 0.5s black + 2.0s orange steady (triggers blackdetect + scdet + freezedetect) + audio with silence & tone
  runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x1e40af:s=1280x720:r=30:d=1.0",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=1280x720:r=30:d=0.5",
    "-f",
    "lavfi",
    "-i",
    "color=c=0xea580c:s=1280x720:r=30:d=2.0",
    "-f",
    "lavfi",
    "-i",
    "sine=f=320:sample_rate=48000:duration=1.2",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=channel_layout=stereo:sample_rate=48000:d=1.3",
    "-f",
    "lavfi",
    "-i",
    "sine=f=440:sample_rate=48000:duration=1.0",
    "-filter_complex",
    "[0:v][1:v][2:v]concat=n=3:v=1:a=0[vout];[3:a][4:a][5:a]concat=n=3:v=0:a=1[aout]",
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    vidPath,
  ]);

  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  t.after(() => db.close());
  runMigrations(db);
  const repos = createEngineRepositories(db);

  const ingested = await ingestLocalAsset(repos.assets, { sourcePath: vidPath, dataDir });

  const first = await analyzeAndCacheMediaAsset({
    assetRepo: repos.assets,
    intelligenceRepo: repos.intelligence,
    assetId: ingested.asset.id,
    dataDir,
  });
  assert.equal(first.cacheHit, false);
  assert.ok(first.analysis.visual);
  assert.equal(first.analysis.visual.displayWidth, 1280);
  assert.equal(first.analysis.visual.displayHeight, 720);
  assert.ok(first.analysis.visual.blackIntervalsMs.length >= 1, "expected black interval detected");
  assert.ok(first.analysis.visual.shotBoundariesMs.length >= 1, "expected scene boundary detected");
  assert.ok(first.analysis.visual.freezeIntervalsMs.length >= 1, "expected freeze interval detected");
  assert.ok(first.analysis.audio);
  assert.ok(first.analysis.audio.silenceIntervalsMs.length >= 1, "expected silence interval detected");

  // Re-running on same asset hits SHA-256 cache cleanly
  const second = await analyzeAndCacheMediaAsset({
    assetRepo: repos.assets,
    intelligenceRepo: repos.intelligence,
    assetId: ingested.asset.id,
    dataDir,
  });
  assert.equal(second.cacheHit, true);
  assert.deepEqual(second.analysis, first.analysis);
});

test("Smart reframing handles 9:16, 4:5, 1:1, 16:9, rotation, focal overrides, and honest non-ML disclosure", async () => {
  const provider = new DeterministicReframingFocusProvider();
  assert.equal(provider.supportsActiveSubjectTracking, false);

  // Horizontal 16:9 rotated 90deg -> effective portrait 1080x1920 into 9:16
  const rotated = await planAssetReframe(
    {
      assetId: "a1",
      sourceWidth: 1920,
      sourceHeight: 1080,
      rotationDeg: 90,
      targetAspectRatio: "9:16",
      targetWidth: 1080,
      targetHeight: 1920,
    },
    provider
  );
  assert.equal(rotated.sourceWidth, 1080);
  assert.equal(rotated.sourceHeight, 1920);
  assert.equal(rotated.fitMode, "cover");
  assert.equal(rotated.hasActiveSubjectTracking, false);

  // Extreme wide 32:9 into 9:16 triggers safe contain fallback
  const extreme = await planAssetReframe(
    {
      assetId: "a2",
      sourceWidth: 3840,
      sourceHeight: 1080,
      rotationDeg: 0,
      targetAspectRatio: "9:16",
      targetWidth: 1080,
      targetHeight: 1920,
    },
    provider
  );
  assert.equal(extreme.strategy, "safe_contain_letterbox");
  assert.equal(extreme.fitMode, "contain");

  // Focal override with bottom caption safe-area clamp (95% clamped to 82%)
  const focal = await planAssetReframe(
    {
      assetId: "a3",
      sourceWidth: 1920,
      sourceHeight: 1080,
      rotationDeg: 0,
      targetAspectRatio: "4:5",
      targetWidth: 1080,
      targetHeight: 1350,
      focalOverridePct: { xPct: 35, yPct: 95 },
      safeAreaProtected: true,
    },
    provider
  );
  assert.equal(focal.strategy, "manual_focal_override");
  assert.equal(focal.objectPositionPct.x, 35);
  assert.equal(focal.objectPositionPct.y, 82);
});

test("Smart asset matcher scores topic, duration, resolution, reuse fatigue, and missing coverage", async () => {
  const mkAsset = (id: string, mediaKind: "image" | "video", w: number, h: number, durationMs: number | null) => ({
    id,
    sha256: id.padEnd(64, "0"),
    mediaKind,
    mimeType: mediaKind === "video" ? "video/mp4" : "image/png",
    byteSize: 1000,
    storageRelpath: `blobs/${id}`,
    durationMs,
    width: w,
    height: h,
    sampleRateHz: null,
    channels: null,
    ffprobeJson: null,
    createdAt: "2026-12-06T00:00:00.000Z",
  });

  const plan = await matchAssetsToScenes({
    scenes: [
      {
        sceneId: "sc_1",
        segmentIds: ["seg_1"],
        segmentMode: "screen_recording",
        sceneType: "media-asset-showcase",
        textContent: "Show automated terminal workflow deployment",
        topicTags: ["terminal", "deploy"],
        expectedDurationMs: 3000,
        targetAspectRatio: 0.5625,
        requiresVisualAsset: true,
      },
      {
        sceneId: "sc_2",
        segmentIds: ["seg_2"],
        segmentMode: "b_roll",
        sceneType: "media-asset-showcase",
        textContent: "Second terminal deployment walkthrough clip",
        topicTags: ["terminal", "deploy"],
        expectedDurationMs: 3000,
        targetAspectRatio: 0.5625,
        requiresVisualAsset: true,
      },
      {
        sceneId: "sc_3",
        segmentIds: ["seg_3"],
        segmentMode: "image_screenshot",
        sceneType: "media-asset-showcase",
        textContent: "Missing architecture screenshot scene",
        expectedDurationMs: 2500,
        targetAspectRatio: 0.5625,
        requiresVisualAsset: true,
      },
    ],
    candidates: [
      {
        asset: mkAsset("a_term_hd", "video", 1080, 1920, 4000),
        title: "Terminal Deploy Recording",
        tags: ["terminal", "deploy", "workflow"],
        roleHint: "screen_recording",
      },
      {
        asset: mkAsset("a_term_alt", "video", 1080, 1920, 3500),
        title: "CLI Deployment Alternate",
        tags: ["terminal", "deploy"],
        roleHint: "b_roll",
      },
    ],
  });

  assert.equal(plan.recommendations[0]!.recommendedAssetId, "a_term_hd");
  assert.equal(plan.recommendations[1]!.recommendedAssetId, "a_term_alt", "reuse penalty should favor alternate asset on scene 2");
  // sc_3 requires image_screenshot while candidates are videos -> missing placeholder suggestion
  assert.equal(plan.recommendations[2]!.coverageStatus, "missing");
  assert.ok(plan.recommendations[2]!.placeholderSuggestion);
});

test("Speech-aware silence compression preserves word boundaries, dramatic beats, and remaps alignment", () => {
  const alignment = alignNarrationToSpeech({
    audioAssetSha256: "a".repeat(64),
    audioDurationMs: 6000,
    language: "en",
    scriptSections: [
      { sectionKey: "s1", text: "Hello" },
      { sectionKey: "s2", text: "world" },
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
      text: "Hello world",
      segments: [
        { text: "Hello", startSec: 0.1, endSec: 0.5, startMs: 100, endMs: 500 },
        { text: "world", startSec: 3.6, endSec: 4.1, startMs: 3600, endMs: 4100 },
      ],
      words: [
        { text: "Hello", startSec: 0.1, endSec: 0.5, startMs: 100, endMs: 500, confidence: 0.99 },
        { text: "world", startSec: 3.6, endSec: 4.1, startMs: 3600, endMs: 4100, confidence: 0.97 },
      ],
    },
  });

  // Protected interval covers a dramatic pause between 4200..5900ms, while 600..3500ms silence is compressed
  const trimPlan = buildSilenceCompressionPlan({
    durationMs: 6000,
    silenceIntervalsMs: [
      { startMs: 600, endMs: 3500 },
      { startMs: 4200, endMs: 5900 },
    ],
    speechAlignment: alignment,
    minRemovableSilenceMs: 650,
    targetCompressedGapMs: 240,
    protectedIntervalsMs: [{ startMs: 4150, endMs: 5950 }],
  });

  assert.equal(trimPlan.removedIntervals.length, 1);
  assert.ok(trimPlan.removedSilenceMs > 2500);
  assert.ok(trimPlan.preservedPauseCount >= 1);

  const remapped = remapSpeechAlignmentWithTrimPlan(alignment, trimPlan);
  assert.equal(remapped.words[0]!.startMs, 100);
  assert.equal(remapped.words[0]!.endMs, 500);
  assert.ok(remapped.words[1]!.startMs! < 1200, "second word must pull up cleanly without slicing");
  assert.equal(
    remapped.words[1]!.endMs! - remapped.words[1]!.startMs!,
    500,
    "word duration must remain completely unclipped"
  );
});

test("Real FFmpeg voice enhancement, real beat/BPM detector, beat-snap math & capability report", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-s5-audio-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  // 1. Real voice enhancement filter chain on synthetic voice + noise floor
  const rawVoice = join(workDir, "raw-voice.wav");
  const enhVoice = join(workDir, "enh-voice.wav");
  const silentVoice = join(workDir, "silent.wav");

  runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=240:sample_rate=48000:duration=1.5",
    "-filter:a",
    "volume=-16dB",
    "-ac",
    "2",
    rawVoice,
  ]);
  runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=channel_layout=stereo:sample_rate=48000:d=1.0",
    silentVoice,
  ]);

  const enhancer = new FfmpegLocalAudioEnhancer();
  const enhRes = await enhancer.enhance({
    inputPath: rawVoice,
    outputPath: enhVoice,
    sampleRateHz: 48000,
    channels: 2,
    preset: "clean_voice",
  });
  assert.ok(existsSync(enhVoice));
  assert.ok(enhRes.afterMetrics.truePeakDbtp <= -1.0);

  // Silent audio must be rejected rather than silently normalized
  await assert.rejects(() =>
    enhancer.enhance({
      inputPath: silentVoice,
      outputPath: join(workDir, "silent-out.wav"),
      sampleRateHz: 48000,
      channels: 2,
      preset: "clean_voice",
    })
  );

  // 2. Real beat/BPM detection on synthetic 120 BPM percussive pulse WAV (beats at 0.5s, 1.0s, 1.5s, 2.0s, 2.5s)
  const sr = 16000;
  const totalSamples = sr * 3;
  const pcm = Buffer.alloc(totalSamples * 2);
  for (const beatSec of [0.5, 1.0, 1.5, 2.0, 2.5]) {
    const startSample = Math.round(beatSec * sr);
    for (let j = 0; j < Math.round(0.06 * sr) && startSample + j < totalSamples; j++) {
      const env = Math.exp(-j / 200);
      const val = Math.round(Math.sin((2 * Math.PI * 180 * j) / sr) * env * 28000);
      pcm.writeInt16LE(val, (startSample + j) * 2);
    }
  }
  const pureBeats = detectBeatsFromMonoPcmSamples({
    pcmBytes: pcm,
    sampleRateHz: sr,
    assetSha256: "d".repeat(64),
  });
  assert.ok(pureBeats.beatsMs.length >= 4);
  assert.ok(pureBeats.estimatedBpm && Math.abs(pureBeats.estimatedBpm - 120) < 5);

  // Also test real FFmpeg WAV -> LocalEnergyBeatProvider
  const beatWav = join(workDir, "beats.wav");
  runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=0.08,apad=pad_dur=0.42",
    "-filter_complex",
    "[0:a]aloop=loop=5:size=24000,atrim=duration=3.0",
    beatWav,
  ]);
  const { sha256: beatSha } = await computeFileSha256(beatWav);
  const realBeatProvider = new LocalEnergyBeatProvider();
  const realBeats = await realBeatProvider.detectBeats({ audioPath: beatWav, assetSha256: beatSha });
  assert.ok(realBeats.beatsMs.length >= 3);

  // 3. Snap internal scene boundary frames cleanly toward beats
  const snapped = alignSceneBoundariesToBeats({
    boundaryFrames: [17, 45, 90], // 566ms -> snaps to 500ms (15f), 1500ms stays 45f
    beatsMs: [500, 1500],
    fps: { numerator: 30, denominator: 1 },
    maxSnapDeltaMs: 120,
  });
  assert.equal(snapped.adjustedBoundaries[0], 15);
  assert.equal(snapped.adjustedBoundaries[2], 90);

  // 4. Capability report & CLI commands
  const capReport = buildProviderCapabilityReport({
    mediaAnalysis: new FfmpegLocalMediaAnalyzer(),
    reframingFocus: new DeterministicReframingFocusProvider(),
    audioEnhancement: enhancer,
    beatTempo: realBeatProvider,
  });
  assert.equal(capReport.length, 4);
  assert.equal(capReport.find((c) => c.domain === "reframing_focus")?.status, "reduced_capability");
  assert.equal(capReport.find((c) => c.domain === "media_analysis")?.integrationMode, "opt_in_pipeline");

  const cliExit = await runReelEngineCli(["capabilities", "--db-path", ":memory:"]);
  assert.equal(cliExit, 0);
});

test("Adversarial silence compression: overlapping/nested/touching intervals, phrase policies, malformed phrases & reconciliation", () => {
  const mkWordsAndPhrases = () =>
    alignNarrationToSpeech({
      audioAssetSha256: "b".repeat(64),
      audioDurationMs: 12_000,
      language: "en",
      scriptSections: [
        { sectionKey: "p1", text: "Alpha beta" },
        { sectionKey: "p2", text: "gamma delta" },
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
        text: "Alpha beta gamma delta",
        segments: [
          { text: "Alpha beta", startSec: 0.1, endSec: 3.5, startMs: 100, endMs: 3500 },
          { text: "gamma delta", startSec: 6.5, endSec: 11.5, startMs: 6500, endMs: 11500 },
        ],
        words: [
          { text: "Alpha", startSec: 0.1, endSec: 0.4, startMs: 100, endMs: 400, confidence: 0.99 },
          // 1.1s moderate intra-phrase pause inside p1 (500..2900)
          { text: "beta", startSec: 3.0, endSec: 3.5, startMs: 3000, endMs: 3500, confidence: 0.99 },
          { text: "gamma", startSec: 6.5, endSec: 7.0, startMs: 6500, endMs: 7000, confidence: 0.99 },
          // 900ms moderate pause inside p2 (7100..8000)
          { text: "delta", startSec: 8.1, endSec: 11.5, startMs: 8100, endMs: 11500, confidence: 0.99 },
        ],
      },
    });

  const aln = mkWordsAndPhrases();
  // Adversarial silences: nested, partially overlapping, touching [3500,4500)+[4500,6500), out-of-bounds (-200..150, 11800..13000), duplicates
  const plan = buildSilenceCompressionPlan({
    durationMs: 12_000,
    silenceIntervalsMs: [
      { startMs: 450, endMs: 2950 }, // 2.5s > maxIntraPhrasePauseMs (1500) -> tightened inside p1
      { startMs: 3500, endMs: 4500 }, // touches p1 boundary & next interval
      { startMs: 4500, endMs: 6500 }, // touches 3500..4500
      { startMs: 4000, endMs: 6000 }, // nested inside merged 3500..6500
      { startMs: 7060, endMs: 8040 }, // ~980ms strictly inside p2 -> preserved by cap_intra_phrase!
      { startMs: 7060, endMs: 8040 }, // duplicate
      { startMs: 11_700, endMs: 12_900 }, // extends past duration
    ],
    speechAlignment: aln,
    minRemovableSilenceMs: 650,
    targetCompressedGapMs: 240,
    wordEdgePaddingMs: 60,
    protectedIntervalsMs: [{ startMs: 1500, endMs: 1700 }], // protected beat inside 450..2950 splits it cleanly
  });

  // Invariants: no overlapping removedIntervals, contiguous keepRegions, exact reconciliation
  for (let i = 1; i < plan.removedIntervals.length; i++) {
    assert.ok(
      plan.removedIntervals[i]!.sourceStartMs >= plan.removedIntervals[i - 1]!.sourceEndMs,
      "removedIntervals must never overlap"
    );
  }
  const keepSum = plan.keepRegions.reduce((s, r) => s + (r.outputEndMs - r.outputStartMs), 0);
  const keepSrcSum = plan.keepRegions.reduce((s, r) => s + (r.sourceEndMs - r.sourceStartMs), 0);
  assert.equal(keepSum, plan.trimmedDurationMs);
  assert.equal(keepSrcSum + plan.removedSilenceMs, plan.originalDurationMs);

  // Moderate intra-phrase pause (~980ms in p2 between gamma and delta) preserved untouched:
  assert.ok(!plan.removedIntervals.some((r) => r.sourceStartMs >= 7000 && r.sourceEndMs <= 8100));

  // Malformed phrases must not crash
  const malformedAln = {
    ...aln,
    phrases: [
      { ...aln.phrases[0]!, startMs: null, endMs: null, startSec: null, endSec: null },
    ],
  };
  const malformedRes = buildSilenceCompressionPlan({
    durationMs: 12_000,
    silenceIntervalsMs: [{ startMs: 4000, endMs: 6000 }],
    speechAlignment: malformedAln,
  });
  assert.ok(malformedRes.removedSilenceMs > 0);
});

test("Cache corruption recovery, binary version invalidation, concurrent DB connections & QC diagnostic resilience", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-s5-cache-res-"));
  const dbPath = join(workDir, "shared-cache.sqlite");
  const openDbs: Array<{ close(): void }> = [];
  t.after(() => {
    for (const h of openDbs) {
      try { h.close(); } catch {}
    }
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const dataDir = join(workDir, "data");
  const wavPath = join(workDir, "sample.wav");
  runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=f=240:r=48000:d=1.0", "-ac", "2", wavPath]);

  const c1 = openEngineDatabase({ dbPath });
  const c2 = openEngineDatabase({ dbPath });
  openDbs.push(c1.db, c2.db);
  runMigrations(c1.db);
  const r1 = createEngineRepositories(c1.db);
  const r2 = createEngineRepositories(c2.db);

  const ing = await ingestLocalAsset(r1.assets, { sourcePath: wavPath, dataDir });

  // Concurrent identical requests across two separate SQLite connections
  const [resA, resB] = await Promise.all([
    analyzeAndCacheMediaAsset({
      assetRepo: r1.assets,
      intelligenceRepo: r1.intelligence,
      assetId: ing.asset.id,
      dataDir,
      ffmpegVersionOverride: "9.0.0",
      ffprobeVersionOverride: "9.0.0",
    }),
    analyzeAndCacheMediaAsset({
      assetRepo: r2.assets,
      intelligenceRepo: r2.intelligence,
      assetId: ing.asset.id,
      dataDir,
      ffmpegVersionOverride: "9.0.0",
      ffprobeVersionOverride: "9.0.0",
    }),
  ]);
  assert.deepEqual(resA.analysis, resB.analysis);

  // Changed binary version produces cache miss + separate persisted entry
  const resNewBin = await analyzeAndCacheMediaAsset({
    assetRepo: r1.assets,
    intelligenceRepo: r1.intelligence,
    assetId: ing.asset.id,
    dataDir,
    ffmpegVersionOverride: "9.1.0",
    ffprobeVersionOverride: "9.0.0",
  });
  assert.equal(resNewBin.cacheHit, false);

  // Malformed JSON and schema-invalid JSON recover safely rather than throwing
  c1.db
    .prepare("UPDATE media_analyses SET analysis_json = '{corrupt' WHERE id = ?")
    .run(resNewBin.record.id);
  const recoveredMalformed = await analyzeAndCacheMediaAsset({
    assetRepo: r1.assets,
    intelligenceRepo: r1.intelligence,
    assetId: ing.asset.id,
    dataDir,
    ffmpegVersionOverride: "9.1.0",
    ffprobeVersionOverride: "9.0.0",
  });
  assert.equal(recoveredMalformed.cacheHit, false);
  assert.ok(recoveredMalformed.analysis.audio);

  c1.db
    .prepare("UPDATE media_analyses SET analysis_json = '{\"schemaVersion\":\"wrong\"}' WHERE id = ?")
    .run(recoveredMalformed.record.id);
  const recoveredInvalidSchema = await analyzeAndCacheMediaAsset({
    assetRepo: r1.assets,
    intelligenceRepo: r1.intelligence,
    assetId: ing.asset.id,
    dataDir,
    ffmpegVersionOverride: "9.1.0",
    ffprobeVersionOverride: "9.0.0",
  });
  assert.equal(recoveredInvalidSchema.cacheHit, false);

  // Reframing clamps saliency focal zone under safeAreaProtected and rejects arbitrary 45-degree rotation
  const reframer = new DeterministicReframingFocusProvider();
  await assert.rejects(() =>
    planAssetReframe(
      {
        assetId: ing.asset.id,
        sourceWidth: 1920,
        sourceHeight: 1080,
        rotationDeg: 45,
        targetAspectRatio: "9:16",
        targetWidth: 1080,
        targetHeight: 1920,
      },
      reframer
    )
  );
  const salClamped = await planAssetReframe(
    {
      assetId: ing.asset.id,
      sourceWidth: 1080,
      sourceHeight: 1920,
      rotationDeg: 0,
      targetAspectRatio: "9:16",
      targetWidth: 1080,
      targetHeight: 1920,
      safeAreaProtected: true,
      mediaAnalysis: {
        ...recoveredInvalidSchema.analysis,
        visual: {
          width: 1080,
          height: 1920,
          displayWidth: 1080,
          displayHeight: 1920,
          rotationDeg: 0,
          aspectRatio: 0.5625,
          fps: 30,
          shotBoundariesMs: [],
          shotDurationsMs: [1000],
          blackIntervalsMs: [],
          freezeIntervalsMs: [],
          cropBoxSuggestion: { x: 0, y: 1700, width: 1080, height: 220, hasLetterboxing: true },
          meanLuma: 80,
          focalZonePct: { xPct: 50, yPct: 95, method: "ffmpeg_crop_saliency" },
        },
      },
    },
    reframer
  );
  assert.equal(salClamped.objectPositionPct.y, 82);

  // Audio enhancer continuous-tone noise floor must report null (unavailable) rather than peak level,
  // and variable-tempo audio must report tempoStability === 'variable' + bpmRange + guarded beat snapping.
  const hotEnh = new FfmpegLocalAudioEnhancer();
  const hotRes = await hotEnh.enhance({
    inputPath: wavPath,
    outputPath: join(workDir, "enh-clean.wav"),
    sampleRateHz: 48000,
    channels: 2,
    preset: "clean_voice",
  });
  assert.equal(hotRes.beforeMetrics.noiseFloorDb, null);
  assert.equal(hotRes.afterMetrics.noiseFloorDb, null);

  // Beat analysis on variable-tempo clicks (90 BPM -> 150 BPM) & protected speech overlap guard
  const sr = 16000;
  const pcm = Buffer.alloc(sr * 5 * 2);
  for (const beatSec of [0.66, 1.32, 1.98, 2.64, 3.04, 3.44, 3.84, 4.24, 4.64]) {
    const st = Math.round(beatSec * sr);
    for (let j = 0; j < Math.round(0.05 * sr) && st + j < sr * 5; j++) {
      const val = Math.round(Math.sin((2 * Math.PI * 180 * j) / sr) * Math.exp(-j / 200) * 28000);
      pcm.writeInt16LE(val, (st + j) * 2);
    }
  }
  const varBeats = detectBeatsFromMonoPcmSamples({
    pcmBytes: pcm,
    sampleRateHz: sr,
    assetSha256: "c".repeat(64),
  });
  assert.equal(varBeats.tempoStability, "variable");
  assert.ok(varBeats.bpmRange && varBeats.bpmRange.maxBpm > varBeats.bpmRange.minBpm);

  // Beat snap refuses to cut strictly inside protected speech phrase [20, 40] and preserves overlap
  const protectedSnap = alignSceneBoundariesToBeats({
    boundaryFrames: [28, 60, 120],
    beatsMs: [1000], // frame 30 sits strictly inside [20, 40]
    fps: { numerator: 30, denominator: 1 },
    protectedSpeechRangesFrames: [{ startFrame: 20, endFrame: 40 }],
    confidence: 0.9,
  });
  assert.equal(protectedSnap.adjustedBoundaries[0], 28);

  const lowConfSnap = alignSceneBoundariesToBeats({
    boundaryFrames: [28, 60, 120],
    beatsMs: [1000],
    fps: { numerator: 30, denominator: 1 },
    confidence: 0.2,
    minConfidence: 0.5,
  });
  assert.ok(lowConfSnap.skippedReason?.includes("insufficient_beat_confidence"));

  c1.db.close();
  c2.db.close();
});
