import assert from "node:assert/strict";
import test from "node:test";
import {
  computeVisualSampleIndices,
  evaluateQcMetrics,
  parseAudioAnalysisOutput,
  parseSignalstatsOutput,
  type ExtractedOutputTelemetry,
} from "../../src/qc/index.js";

function makePassingTelemetry(): ExtractedOutputTelemetry {
  return {
    fileSizeBytes: 512_000,
    formatName: "mov,mp4,m4a,3gp,3g2,mj2",
    containerDurationMs: 3000,
    faststart: {
      moovOffset: 32,
      mdatOffset: 8192,
      isFaststart: true,
    },
    video: {
      codec: "h264",
      pixFmt: "yuv420p",
      width: 1080,
      height: 1920,
      rFps: "30/1",
      avgFps: "30/1",
      actualFrameCount: 90,
      actualDurationMs: 3000,
      startTimeMs: 0,
    },
    audio: {
      codec: "aac",
      sampleRateHz: 48_000,
      channels: 2,
      initialPadding: 1024,
      actualDurationMs: 3005,
      startTimeMs: 0,
      analysis: {
        integratedLufs: -14.1,
        truePeakDbtp: -1.15,
        meanVolumeDb: -18.5,
        maxVolumeDb: -2.0,
        silenceTotalSec: 0.25,
      },
    },
    sampledFrames: [
      { frameIndex: 0, yMin: 16, yAvg: 42.5, yMax: 235, satAvg: 32.1 },
      { frameIndex: 22, yMin: 18, yAvg: 60.0, yMax: 238, satAvg: 36.0 },
      { frameIndex: 44, yMin: 18, yAvg: 68.4, yMax: 240, satAvg: 41.2 },
      { frameIndex: 66, yMin: 17, yAvg: 61.1, yMax: 236, satAvg: 35.0 },
      { frameIndex: 89, yMin: 16, yAvg: 55.0, yMax: 230, satAvg: 29.0 },
    ],
    requestedSampleCount: 5,
  };
}

test("computeVisualSampleIndices returns all frames for <=5 and >=5 evenly spaced indices up to 12", () => {
  assert.deepEqual(computeVisualSampleIndices(3), [0, 1, 2]);
  assert.deepEqual(computeVisualSampleIndices(5), [0, 1, 2, 3, 4]);
  const mid = computeVisualSampleIndices(90);
  assert.ok(mid.length >= 5);
  assert.equal(mid[0], 0);
  assert.equal(mid[mid.length - 1], 89);
  const long = computeVisualSampleIndices(1800);
  assert.equal(long.length, 12);
  assert.equal(long[0], 0);
  assert.equal(long[long.length - 1], 1799);
});

test("parseAudioAnalysisOutput extracts LUFS, true peak, mean/max volume, silence, and handles -inf cleanly", () => {
  const sampleStderr = `
[Parsed_ebur128_0 @ 000001] Summary:
  Integrated loudness:
    I:         -14.2 LUFS
    Threshold: -24.3 LUFS
  Loudness range:
    LRA:         3.1 LU
  True peak:
    Peak:      -1.3 dBFS
[Parsed_volumedetect_1 @ 000002] n_samples: 144000
[Parsed_volumedetect_1 @ 000002] mean_volume: -17.4 dB
[Parsed_volumedetect_1 @ 000002] max_volume: -1.3 dB
[Parsed_silencedetect_2 @ 000003] silence_end: 0.90 | silence_duration: 0.45
[Parsed_silencedetect_2 @ 000003] silence_end: 2.50 | silence_duration: 0.30
`;

  const parsed = parseAudioAnalysisOutput(sampleStderr);
  assert.equal(parsed.integratedLufs, -14.2);
  assert.equal(parsed.truePeakDbtp, -1.3);
  assert.equal(parsed.meanVolumeDb, -17.4);
  assert.equal(parsed.maxVolumeDb, -1.3);
  assert.ok(Math.abs(parsed.silenceTotalSec - 0.75) < 1e-6);

  const digitalSilence = `
[Parsed_ebur128_0 @ 000001] Summary:
  Integrated loudness:
    I:         -inf LUFS
  True peak:
    Peak:      -inf dBFS
[Parsed_volumedetect_1 @ 000002] mean_volume: -inf dB
[Parsed_volumedetect_1 @ 000002] max_volume: -inf dB
`;
  const silentParsed = parseAudioAnalysisOutput(digitalSilence);
  assert.equal(silentParsed.integratedLufs, -120);
  assert.equal(silentParsed.truePeakDbtp, -120);
  assert.equal(silentParsed.meanVolumeDb, -120);
  assert.equal(silentParsed.maxVolumeDb, -120);
});

test("parseSignalstatsOutput extracts per-frame luma & saturation metrics", () => {
  const sampleStdout = [
    "frame:0    pts:0   pts_time:0",
    "lavfi.signalstats.YMIN=16",
    "lavfi.signalstats.YAVG=48.5",
    "lavfi.signalstats.YMAX=230",
    "lavfi.signalstats.SATAVG=28.2",
    "frame:45   pts:1500 pts_time:1.5",
    "lavfi.signalstats.YMIN=20",
    "lavfi.signalstats.YAVG=91",
    "lavfi.signalstats.YMAX=238",
    "lavfi.signalstats.SATAVG=45",
  ].join("\n");

  const frames = parseSignalstatsOutput(sampleStdout);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], { frameIndex: 0, yMin: 16, yAvg: 48.5, yMax: 230, satAvg: 28.2 });
  assert.deepEqual(frames[1], { frameIndex: 45, yMin: 20, yAvg: 91, yMax: 238, satAvg: 45 });
});

test("evaluateQcMetrics passes compliant output and separates PTS from edit-list initial_padding", () => {
  const res = evaluateQcMetrics({
    telemetry: makePassingTelemetry(),
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    audioTrackTypes: ["narration", "bgm"],
    loudnormEnabled: true,
  });

  assert.equal(res.report.passed, true);
  assert.equal(res.errors.length, 0);
  assert.equal(res.report.checks.length, 9);
  assert.ok(res.report.checks.some((c) => c.checkType === "audio_clipping" && c.passed));
  assert.ok(res.report.checks.every((c) => c.passed));
  assert.equal(res.report.avSyncOffsetMs, 0);
  assert.equal(res.report.audioStream?.initialPadding, 1024);
  const avCheck = res.report.checks.find((c) => c.checkType === "av_sync_offset");
  assert.ok(avCheck?.actual.includes("encoderInitialPadding=1024"));
  assert.ok(avCheck?.actual.includes("telemetry_only_not_perceptual_lipsync"));
});

test("evaluateQcMetrics catches single intermediate black frame and incomplete frame extraction", () => {
  const singleBlack = makePassingTelemetry();
  singleBlack.sampledFrames[2] = { frameIndex: 44, yMin: 16, yAvg: 16, yMax: 16, satAvg: 0 };
  const rMidBlack = evaluateQcMetrics({
    telemetry: singleBlack,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    loudnormEnabled: true,
  });
  assert.equal(rMidBlack.report.passed, false);
  const vfBlack = rMidBlack.report.checks.find((c) => c.checkType === "visual_frames");
  assert.equal(vfBlack?.passed, false);
  assert.ok(vfBlack?.actual.includes("blackFrames=[44]"));

  const incomplete = makePassingTelemetry();
  incomplete.sampledFrames = incomplete.sampledFrames.slice(0, 3);
  incomplete.requestedSampleCount = 5;
  const rInc = evaluateQcMetrics({
    telemetry: incomplete,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    loudnormEnabled: true,
  });
  assert.equal(rInc.report.passed, false);
  const vfInc = rInc.report.checks.find((c) => c.checkType === "visual_frames");
  assert.equal(vfInc?.passed, false);
  assert.ok(vfInc?.actual.includes("3/5 decoded"));
});

test("evaluateQcMetrics distinguishes continuous vs sparse-SFX audio_silence correctly", () => {
  // Sparse SFX-only track: 99% silent timeline with audible -6dB transient passes
  const sparseSfx = makePassingTelemetry();
  sparseSfx.audio!.analysis = {
    integratedLufs: -26.5,
    truePeakDbtp: -6.0,
    meanVolumeDb: -48.0,
    maxVolumeDb: -6.0,
    silenceTotalSec: 2.97,
  };
  const rSfxPass = evaluateQcMetrics({
    telemetry: sparseSfx,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    audioTrackTypes: ["sfx"],
    loudnormEnabled: true,
    targetLufs: -14,
  });
  assert.equal(rSfxPass.report.checks.find((c) => c.checkType === "audio_silence")?.passed, true);

  // Sparse SFX-only that is actually dead/inaudible still fails
  const deadSfx = makePassingTelemetry();
  deadSfx.audio!.analysis = {
    integratedLufs: -120,
    truePeakDbtp: -120,
    meanVolumeDb: -91,
    maxVolumeDb: -55,
    silenceTotalSec: 3.0,
  };
  const rSfxFail = evaluateQcMetrics({
    telemetry: deadSfx,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    audioTrackTypes: ["sfx"],
    loudnormEnabled: true,
  });
  assert.equal(rSfxFail.report.checks.find((c) => c.checkType === "audio_silence")?.passed, false);

  // Continuous narration with 99% silence still fails
  const silentNarr = makePassingTelemetry();
  silentNarr.audio!.analysis.silenceTotalSec = 2.97;
  const rNarrFail = evaluateQcMetrics({
    telemetry: silentNarr,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    audioTrackTypes: ["narration"],
    loudnormEnabled: true,
  });
  assert.equal(rNarrFail.report.checks.find((c) => c.checkType === "audio_silence")?.passed, false);
});

test("evaluateQcMetrics strictly enforces rational FPS (24 vs 24000/1001, 30 vs 30000/1001) and detects VFR", () => {
  // 29.97 fails when 30/1 expected
  const ntscActual = makePassingTelemetry();
  ntscActual.video!.avgFps = "30000/1001";
  ntscActual.video!.rFps = "30000/1001";
  const r30vs2997 = evaluateQcMetrics({
    telemetry: ntscActual,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    loudnormEnabled: true,
  });
  assert.equal(r30vs2997.report.checks.find((c) => c.checkType === "stream_format")?.passed, false);

  // 29.97 passes when 30000/1001 expected
  const r2997Match = evaluateQcMetrics({
    telemetry: ntscActual,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30000, denominator: 1001 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3003,
    expectAudio: true,
    loudnormEnabled: true,
  });
  assert.equal(r2997Match.report.checks.find((c) => c.checkType === "stream_format")?.passed, true);

  // 23.976 fails 24/1 and passes 24000/1001
  const filmNtsc = makePassingTelemetry();
  filmNtsc.video!.avgFps = "24000/1001";
  filmNtsc.video!.rFps = "24000/1001";
  filmNtsc.video!.actualFrameCount = 72;
  filmNtsc.video!.actualDurationMs = 3003;
  assert.equal(
    evaluateQcMetrics({
      telemetry: filmNtsc,
      expectedWidth: 1080,
      expectedHeight: 1920,
      expectedFps: { numerator: 24, denominator: 1 },
      expectedPixelFormat: "yuv420p",
      expectedTotalFrames: 72,
      expectedDurationMs: 3000,
      expectAudio: true,
      loudnormEnabled: true,
    }).report.checks.find((c) => c.checkType === "stream_format")?.passed,
    false
  );
  assert.equal(
    evaluateQcMetrics({
      telemetry: filmNtsc,
      expectedWidth: 1080,
      expectedHeight: 1920,
      expectedFps: { numerator: 24000, denominator: 1001 },
      expectedPixelFormat: "yuv420p",
      expectedTotalFrames: 72,
      expectedDurationMs: 3003,
      expectAudio: true,
      loudnormEnabled: true,
    }).report.checks.find((c) => c.checkType === "stream_format")?.passed,
    true
  );

  // VFR mismatch caught explicitly
  const vfr = makePassingTelemetry();
  vfr.video!.avgFps = "30/1";
  vfr.video!.rFps = "24/1";
  const rVfr = evaluateQcMetrics({
    telemetry: vfr,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    loudnormEnabled: true,
  });
  const sfVfr = rVfr.report.checks.find((c) => c.checkType === "stream_format");
  assert.equal(sfVfr?.passed, false);
  assert.ok(sfVfr?.actual.includes("VFR_MISMATCH"));
});

test("evaluateQcMetrics respects non-default targetLufs, rejects out-of-range LUFS, and allows silent no-audio timelines", () => {
  const customLufs = makePassingTelemetry();
  customLufs.audio!.analysis.integratedLufs = -18.2;
  const rCustomPass = evaluateQcMetrics({
    telemetry: customLufs,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    loudnormEnabled: true,
    targetLufs: -18,
  });
  const lufsCheckPass = rCustomPass.report.checks.find((c) => c.checkType === "integrated_loudness");
  assert.equal(lufsCheckPass?.passed, true);
  assert.equal(lufsCheckPass?.severity, "info");

  const tooHot = makePassingTelemetry();
  tooHot.audio!.analysis.integratedLufs = -5.5;
  tooHot.audio!.analysis.truePeakDbtp = -0.1;
  const rHot = evaluateQcMetrics({
    telemetry: tooHot,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: true,
    loudnormEnabled: true,
  });
  assert.equal(rHot.report.checks.find((c) => c.checkType === "integrated_loudness")?.passed, false);
  assert.equal(rHot.report.checks.find((c) => c.checkType === "true_peak")?.passed, false);

  const noAudio = makePassingTelemetry();
  noAudio.audio = null;
  const rSilent = evaluateQcMetrics({
    telemetry: noAudio,
    expectedWidth: 1080,
    expectedHeight: 1920,
    expectedFps: { numerator: 30, denominator: 1 },
    expectedPixelFormat: "yuv420p",
    expectedTotalFrames: 90,
    expectedDurationMs: 3000,
    expectAudio: false,
    loudnormEnabled: true,
  });
  assert.equal(rSilent.report.passed, true);
  assert.equal(rSilent.report.audioStream, null);
});
