import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ingestLocalAsset } from "../../src/assets/index.js";
import { compileProjectTimeline } from "../../src/compiler/index.js";
import type { EngineProjectSpecV1 } from "../../src/contracts/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";
import {
  ExternalTimingSpeechProvider,
  FasterWhisperSpeechProvider,
  InjectedSpeechGenerationProvider,
  InjectedSpeechProvider,
  alignAndPersistNarrationAsset,
  alignNarrationToSpeech,
  generateAndPersistNarration,
  parseExternalSrt,
  parseExternalTimingJson,
  parseExternalVtt,
} from "../../src/speech/index.js";

const SAMPLE_SHA = "a".repeat(64);

test("1. Aligns recorded audio asset end-to-end via InjectedSpeechProvider, persists speech_alignments, and reuses cache", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-stage2-speech-"));
  const dataDir = join(tempRoot, "engine-data");
  const { db } = openEngineDatabase({ dataDir });

  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);
    const voPath = resolve(process.cwd(), "fixtures/audio/vo-1.wav");
    const ingested = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: voPath });
    assert.equal(ingested.asset.mediaKind, "audio");
    assert.ok((ingested.asset.durationMs ?? 0) > 1000);

    const provider = new InjectedSpeechProvider({
      modelId: "mock-model-v1",
      computeType: "cpu-test",
      detectedLanguage: "en",
      text: "Stop fixing broken captions Build deterministic timelines",
      segments: [
        { text: "Stop fixing broken captions", startSec: 0.1, endSec: 1.5 },
        { text: "Build deterministic timelines", startSec: 2.0, endSec: 3.4 },
      ],
      words: [
        { text: "Stop", startSec: 0.1, endSec: 0.35, confidence: 0.96 },
        { text: "fixing", startSec: 0.36, endSec: 0.7, confidence: 0.94 },
        { text: "broken", startSec: 0.72, endSec: 1.05, confidence: 0.91 },
        { text: "captions", startSec: 1.08, endSec: 1.5, confidence: 0.95 },
        { text: "Build", startSec: 2.0, endSec: 2.3, confidence: 0.92 },
        { text: "deterministic", startSec: 2.32, endSec: 2.85, confidence: 0.89 },
        { text: "timelines", startSec: 2.88, endSec: 3.4, confidence: 0.97 },
      ],
    });

    const scriptSections = [
      { sectionKey: "hook", text: "Stop fixing broken captions." },
      { sectionKey: "body", text: "Build deterministic timelines." },
    ];

    const first = await alignAndPersistNarrationAsset({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      audioAssetId: ingested.asset.id,
      language: "en",
      scriptSections,
      provider,
      pauseThresholdMs: 300,
    });

    assert.equal(first.cacheHit, false);
    assert.equal(first.alignment.schemaVersion, "speech-alignment.v1");
    assert.equal(first.alignment.quality.exactMatches, 7);
    assert.equal(first.alignment.pauses.length, 1);
    assert.equal(first.alignment.pauses[0]!.durationMs, 500);
    assert.equal(first.alignment.phrases.length, 2);
    assert.equal(first.alignment.phrases[0]!.sectionKey, "hook");
    assert.equal(first.alignment.phrases[1]!.sectionKey, "body");

    // Repeating with identical asset + script + provider returns cached DB row cleanly
    const second = await alignAndPersistNarrationAsset({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      audioAssetId: ingested.asset.id,
      language: "en",
      scriptSections,
      provider,
    });
    assert.equal(second.cacheHit, true);
    assert.equal(second.record.id, first.record.id);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("2. ExternalTimingSpeechProvider respects capabilities: cue-only SRT never fabricates word timestamps while JSON words align", async () => {
  const srt = [
    "1",
    "00:00:00,200 --> 00:00:01,800",
    "पहला नियम, स्टेज टू शुरू।",
    "",
    "2",
    "00:00:02,300 --> 00:00:03,900",
    "Deterministic timing is mandatory.",
  ].join("\n");

  const srtProvider = new ExternalTimingSpeechProvider({
    rawContent: srt,
    format: "srt",
    sourceLabel: "creator-srt",
  });
  assert.equal(srtProvider.capabilities.wordTimestamps, false);

  const srtOut = await srtProvider.recognize({
    audioPath: "ignored.wav",
    audioDurationMs: 5000,
    language: "hinglish",
  });

  const srtAligned = alignNarrationToSpeech({
    audioAssetSha256: SAMPLE_SHA,
    audioDurationMs: 5000,
    language: "hinglish",
    scriptSections: [
      { sectionKey: "s1", text: "पहला नियम, स्टेज टू शुरू।" },
      { sectionKey: "s2", text: "Deterministic timing is mandatory." },
    ],
    recognition: srtOut,
  });

  assert.equal(srtAligned.quality.method, "external_cue_alignment");
  assert.equal(srtAligned.phrases[0]!.timingProvenance, "external_cue");
  assert.equal(srtAligned.phrases[0]!.startMs, 200);
  assert.equal(srtAligned.phrases[1]!.endMs, 3900);
  // Words remain unaligned (null timestamps), never fabricated
  assert.ok(srtAligned.words.every((w) => w.timingProvenance === "unaligned" && w.startMs === null));
  assert.ok(
    srtAligned.warnings.some((w) => w.code === "CUE_ONLY_TIMING_NO_WORD_TIMESTAMPS")
  );

  // Word-level JSON provider aligns words cleanly with external_word provenance
  const jsonPayload = JSON.stringify({
    language: "en",
    words: [
      { word: "Build", startSec: 0.1, endSec: 0.4, confidence: 0.99 },
      { word: "reels", startSec: 0.45, endSec: 0.9, confidence: 0.98 },
    ],
  });
  const jsonProvider = new ExternalTimingSpeechProvider({
    rawContent: jsonPayload,
    format: "json",
    sourceLabel: "word-json",
  });
  assert.equal(jsonProvider.capabilities.wordTimestamps, true);
  const jsonOut = await jsonProvider.recognize({
    audioPath: "ignored.wav",
    audioDurationMs: 2000,
    language: "en",
  });
  const jsonAligned = alignNarrationToSpeech({
    audioAssetSha256: SAMPLE_SHA,
    audioDurationMs: 2000,
    language: "en",
    scriptSections: [{ sectionKey: "hook", text: "Build reels!" }],
    recognition: jsonOut,
  });
  assert.equal(jsonAligned.words[0]!.timingProvenance, "external_word");
  assert.equal(jsonAligned.words[1]!.displayWord, "reels!");
});

test("3. Rejects invalid, empty, overflowing, non-monotonic, and malformed alignment/external timing inputs", async () => {
  // Overlapping/non-monotonic SRT rejected
  const overlappingSrt = parseExternalSrt(
    "1\n00:00:01,000 --> 00:00:03,000\nOne\n\n2\n00:00:02,000 --> 00:00:04,000\nTwo\n"
  );
  assert.equal(overlappingSrt.valid, false);
  assert.ok(overlappingSrt.errors.some((e) => e.code === "OVERLAPPING_ENTRY"));

  // Malformed JSON timing fails explicitly
  const badJson = parseExternalTimingJson("{bad");
  assert.equal(badJson.valid, false);

  // Empty recognition rejected
  const emptyRec = await new InjectedSpeechProvider({
    modelId: null,
    computeType: null,
    detectedLanguage: "en",
    text: "",
    segments: [],
    words: [],
  }).recognize({ audioPath: "x.wav", audioDurationMs: 2000, language: "en" });

  assert.throws(
    () =>
      alignNarrationToSpeech({
        audioAssetSha256: SAMPLE_SHA,
        audioDurationMs: 2000,
        language: "en",
        scriptSections: [{ sectionKey: "h", text: "Hello" }],
        recognition: emptyRec,
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_EMPTY_NARRATION_FOR_REQUIRED_MODE"
  );

  // Non-monotonic / audio-overflowing word timestamps rejected
  const overflowRec = await new InjectedSpeechProvider({
    modelId: null,
    computeType: null,
    detectedLanguage: "en",
    text: "Hello world",
    segments: [{ text: "Hello world", startSec: 0.1, endSec: 5.5 }],
    words: [
      { text: "Hello", startSec: 1.5, endSec: 1.8, confidence: 0.9 },
      { text: "world", startSec: 1.2, endSec: 1.9, confidence: 0.9 },
    ],
  }).recognize({ audioPath: "x.wav", audioDurationMs: 2000, language: "en" });

  assert.throws(
    () =>
      alignNarrationToSpeech({
        audioAssetSha256: SAMPLE_SHA,
        audioDurationMs: 2000,
        language: "en",
        scriptSections: [{ sectionKey: "h", text: "Hello world" }],
        recognition: overflowRec,
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_SPEECH_ALIGNMENT_INVALID"
  );
});

test("4. Handles low-confidence warnings, omitted script words without inventing times, and FasterWhisper failure/timeout modes", async () => {
  const lowConfRec = await new InjectedSpeechProvider({
    modelId: "tiny",
    computeType: "int8",
    detectedLanguage: "en",
    text: "Build quick reels",
    segments: [{ text: "Build quick reels", startSec: 0.1, endSec: 1.8 }],
    words: [
      { text: "Build", startSec: 0.1, endSec: 0.4, confidence: 0.3 },
      { text: "reels", startSec: 0.8, endSec: 1.4, confidence: 0.35 },
    ],
  }).recognize({ audioPath: "x.wav", audioDurationMs: 2000, language: "en" });

  const aligned = alignNarrationToSpeech({
    audioAssetSha256: SAMPLE_SHA,
    audioDurationMs: 2000,
    language: "en",
    scriptSections: [{ sectionKey: "hook", text: "Build automated reels." }],
    recognition: lowConfRec,
    lowConfidenceThreshold: 0.45,
    lowMeanConfidenceThreshold: 0.55,
  });

  assert.equal(aligned.words[1]!.matchKind, "omitted_script");
  assert.equal(aligned.words[1]!.startMs, null);
  assert.ok(aligned.warnings.some((w) => w.code === "OMITTED_SCRIPT_WORD"));
  assert.ok(aligned.warnings.some((w) => w.code === "LOW_CONFIDENCE_WORD"));
  assert.ok(aligned.warnings.some((w) => w.code === "LOW_MEAN_CONFIDENCE"));

  // FasterWhisperSpeechProvider worker error/timeout/offline-flag checks via injected executor
  let capturedArgs: string[] = [];
  const timeoutProvider = new FasterWhisperSpeechProvider({
    modelName: "base",
    computeType: "int8",
    executor: async (_bin, args) => {
      capturedArgs = args;
      return { exitCode: null, stdout: "", stderr: "", timedOut: true };
    },
  });

  await assert.rejects(
    () =>
      timeoutProvider.recognize({
        audioPath: "sample.wav",
        audioDurationMs: 1000,
        language: "en",
        timeoutMs: 250,
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_SPEECH_TIMEOUT"
  );
  assert.equal(capturedArgs.includes("--allow-network-download"), false);

  const crashProvider = new FasterWhisperSpeechProvider({
    executor: async () => ({ exitCode: 1, stdout: "", stderr: "Model missing in local cache" }),
  });
  await assert.rejects(
    () => crashProvider.recognize({ audioPath: "sample.wav", audioDurationMs: 1000, language: "en" }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_SPEECH_WORKER_FAILED"
  );

  // Worker writes malformed JSON
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-fw-badjson-"));
  try {
    const badJsonProvider = new FasterWhisperSpeechProvider({
      workDir: tempRoot,
      executor: async (_bin, args) => {
        const outIdx = args.indexOf("--out");
        writeFileSync(args[outIdx + 1]!, "{corrupt", "utf8");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await assert.rejects(
      () => badJsonProvider.recognize({ audioPath: "sample.wav", audioDurationMs: 1000, language: "en" }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_SPEECH_WORKER_FAILED"
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("5. Preserves integer ms for VTT/SRT, handles cue mismatches explicitly, and invalidates cache on option/file changes", async () => {
  // Exact integer ms preserved from VTT/SRT & HTML tags stripped
  const vttParsed = parseExternalVtt(
    "WEBVTT\n\n00:01.125 --> 00:02.375 align:start\n<b>Hello</b> world.\n\n00:02.500 --> 00:04.000\nSecond cue.\n",
    { audioDurationSec: 5 }
  );
  assert.equal(vttParsed.valid, true);
  assert.equal(vttParsed.entries[0]!.startMs, 1125);
  assert.equal(vttParsed.entries[0]!.endMs, 2375);
  assert.equal(vttParsed.entries[0]!.text, "Hello world.");

  // 3 short SRT cues for 2 script sentences: all 3 preserved with CUE_SCRIPT_COUNT_MISMATCH warning
  const multiCueSrt = [
    "1\n00:00:00,100 --> 00:00:00,900\nStop guessing.",
    "2\n00:00:01,000 --> 00:00:01,800\nMeasure every",
    "3\n00:00:01,850 --> 00:00:02,600\nframe now.",
  ].join("\n\n");
  const multiRec = await new ExternalTimingSpeechProvider({
    rawContent: multiCueSrt,
    format: "srt",
  }).recognize({ audioPath: "ignored.wav", audioDurationMs: 4000, language: "en" });

  const multiAligned = alignNarrationToSpeech({
    audioAssetSha256: SAMPLE_SHA,
    audioDurationMs: 4000,
    language: "en",
    scriptSections: [
      { sectionKey: "hook", text: "Stop guessing." },
      { sectionKey: "body", text: "Measure every frame now." },
    ],
    recognition: multiRec,
  });
  assert.equal(multiAligned.phrases.length, 3);
  assert.equal(multiAligned.phrases[0]!.sectionKey, "hook");
  assert.equal(multiAligned.phrases[1]!.sectionKey, "body");
  assert.equal(multiAligned.phrases[2]!.sectionKey, "body");
  assert.ok(multiAligned.warnings.some((w) => w.code === "CUE_SCRIPT_COUNT_MISMATCH"));

  // Unrelated cue content emits CUE_CONTENT_MISMATCH & leaves sectionKey null + UNANCHORED_PHRASE
  const unrelatedRec = await new ExternalTimingSpeechProvider({
    rawContent: "1\n00:00:00,100 --> 00:00:01,500\nBananas apples oranges\n",
    format: "srt",
  }).recognize({ audioPath: "ignored.wav", audioDurationMs: 3000, language: "en" });
  const unrelatedAligned = alignNarrationToSpeech({
    audioAssetSha256: SAMPLE_SHA,
    audioDurationMs: 3000,
    language: "en",
    scriptSections: [{ sectionKey: "hook", text: "Deterministic timeline compiler" }],
    recognition: unrelatedRec,
  });
  assert.equal(unrelatedAligned.phrases[0]!.sectionKey, null);
  assert.ok(unrelatedAligned.warnings.some((w) => w.code === "CUE_CONTENT_MISMATCH"));
  assert.ok(unrelatedAligned.warnings.some((w) => w.code === "UNANCHORED_PHRASE"));

  // SQLite cache invalidation for glossary, thresholds, and changed SRT content
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-cache-inv-"));
  const dataDir = join(tempRoot, "engine-data");
  const srtFile = join(tempRoot, "subs.srt");
  const { db } = openEngineDatabase({ dataDir });
  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);
    const voPath = resolve(process.cwd(), "fixtures/audio/vo-1.wav");
    const ingested = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: voPath });

    const provider = new InjectedSpeechProvider({
      modelId: "m1",
      computeType: "int8",
      detectedLanguage: "en",
      text: "hello kuber engine",
      segments: [{ text: "hello kuber engine", startSec: 0.1, endSec: 2.0 }],
      words: [
        { text: "hello", startSec: 0.1, endSec: 0.4, confidence: 0.6 },
        { text: "kuber", startSec: 0.5, endSec: 0.9, confidence: 0.6 },
        { text: "engine", startSec: 1.0, endSec: 1.8, confidence: 0.6 },
      ],
    });
    const scriptSections = [{ sectionKey: "h", text: "hello KuberEngine" }];

    const baseRun = await alignAndPersistNarrationAsset({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      audioAssetId: ingested.asset.id,
      language: "en",
      scriptSections,
      provider,
      glossary: [],
      pauseThresholdMs: 300,
      lowConfidenceThreshold: 0.45,
      lowMeanConfidenceThreshold: 0.55,
    });
    assert.equal(baseRun.cacheHit, false);

    // Same normalized inputs -> cache hit
    const hitRun = await alignAndPersistNarrationAsset({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      audioAssetId: ingested.asset.id,
      language: "en",
      scriptSections,
      provider,
      glossary: [],
      pauseThresholdMs: 300,
      lowConfidenceThreshold: 0.45,
      lowMeanConfidenceThreshold: 0.55,
    });
    assert.equal(hitRun.cacheHit, true);

    // Changed glossary -> cache miss & merges split tokens cleanly
    const glossaryMiss = await alignAndPersistNarrationAsset({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      audioAssetId: ingested.asset.id,
      language: "en",
      scriptSections,
      provider,
      glossary: ["KuberEngine"],
    });
    assert.equal(glossaryMiss.cacheHit, false);
    assert.equal(glossaryMiss.alignment.words[1]!.matchKind, "glossary");

    // Changed lowMeanConfidenceThreshold -> cache miss & forwards warning threshold
    const meanConfMiss = await alignAndPersistNarrationAsset({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      audioAssetId: ingested.asset.id,
      language: "en",
      scriptSections,
      provider,
      glossary: ["KuberEngine"],
      lowMeanConfidenceThreshold: 0.75,
    });
    assert.equal(meanConfMiss.cacheHit, false);
    assert.ok(meanConfMiss.alignment.warnings.some((w) => w.code === "LOW_MEAN_CONFIDENCE"));

    // Edited external SRT file with same default sourceLabel -> cache miss
    writeFileSync(srtFile, "1\n00:00:00,100 --> 00:00:01,000\nhello KuberEngine\n", "utf8");
    const srt1 = await alignAndPersistNarrationAsset({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      audioAssetId: ingested.asset.id,
      language: "en",
      scriptSections,
      provider: new ExternalTimingSpeechProvider({ timingFilePath: srtFile, format: "srt" }),
    });
    assert.equal(srt1.cacheHit, false);

    writeFileSync(srtFile, "1\n00:00:00,250 --> 00:00:01,500\nhello KuberEngine\n", "utf8");
    const srt2 = await alignAndPersistNarrationAsset({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      audioAssetId: ingested.asset.id,
      language: "en",
      scriptSections,
      provider: new ExternalTimingSpeechProvider({ timingFilePath: srtFile, format: "srt" }),
    });
    assert.equal(srt2.cacheHit, false);
    assert.equal(srt2.alignment.phrases[0]!.startMs, 250);
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("6. Glossary-assisted DP handles split/Devanagari terms without false matches and FasterWhisper validates schemas + AbortSignal", async () => {
  const glossaryRec = await new InjectedSpeechProvider({
    modelId: "small",
    computeType: "int8",
    detectedLanguage: "hinglish",
    text: "यह kuber engine कंटेनर चलाता है",
    segments: [{ text: "all", startSec: 0.1, endSec: 2.8 }],
    words: [
      { text: "यह", startSec: 0.1, endSec: 0.4, confidence: 0.9 },
      { text: "kuber", startSec: 0.5, endSec: 0.85, confidence: 0.82 },
      { text: "engine", startSec: 0.9, endSec: 1.3, confidence: 0.88 },
      { text: "कंटेनर", startSec: 1.4, endSec: 1.9, confidence: 0.79 },
      { text: "चलाता", startSec: 2.0, endSec: 2.4, confidence: 0.91 },
    ],
  }).recognize({ audioPath: "x.wav", audioDurationMs: 3000, language: "hinglish" });

  const aligned = alignNarrationToSpeech({
    audioAssetSha256: SAMPLE_SHA,
    audioDurationMs: 3000,
    language: "hinglish",
    scriptSections: [
      { sectionKey: "h", text: "यह KuberEngine कन्टेनर चलाता गुप्तशब्दावली।" },
    ],
    recognition: glossaryRec,
    glossary: ["KuberEngine", "कन्टेनर"],
  });

  const kuber = aligned.words.find((w) => w.displayWord === "KuberEngine");
  assert.equal(kuber?.matchKind, "glossary");
  assert.equal(kuber?.startMs, 500);
  assert.equal(kuber?.endMs, 1300);

  const devGlossary = aligned.words.find((w) => w.displayWord === "कन्टेनर");
  assert.equal(devGlossary?.matchKind, "glossary");
  assert.equal(devGlossary?.startMs, 1400);

  // Unmatched ordinary/extra word must stay omitted with null timestamps
  const omitted = aligned.words.find((w) => w.displayWord.includes("गुप्तशब्दावली"));
  assert.equal(omitted?.matchKind, "omitted_script");
  assert.equal(omitted?.startMs, null);

  // FasterWhisper schema guard rejects non-finite, inverted, and out-of-range worker timestamps
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-fw-schema-"));
  try {
    const nanProvider = new FasterWhisperSpeechProvider({
      workDir: tempRoot,
      executor: async (_bin, args) => {
        const outPath = args[args.indexOf("--out") + 1]!;
        writeFileSync(
          outPath,
          JSON.stringify({
            segments: [{ text: "hi", startSec: 0.1, endSec: 0.5 }],
            words: [{ text: "hi", startSec: 0.5, endSec: 0.3 }],
          }),
          "utf8"
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await assert.rejects(
      () => nanProvider.recognize({ audioPath: "x.wav", audioDurationMs: 2000, language: "en" }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_SPEECH_WORKER_FAILED"
    );

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () =>
        nanProvider.recognize({
          audioPath: "x.wav",
          audioDurationMs: 2000,
          language: "en",
          abortSignal: ac.signal,
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_PROCESS_INTERRUPTED"
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("7. Generated-narration orchestration executes end-to-end (precomputed & ASR fallback paths -> SQLite -> TimelineIRV1)", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-stage2-tts-e2e-"));
  const dataDir = join(tempRoot, "engine-data");
  const { db } = openEngineDatabase({ dataDir });

  try {
    runMigrations(db);
    const repos = createEngineRepositories(db);
    const voFixture = resolve(process.cwd(), "fixtures/audio/vo-1.wav");

    const scriptSections = [
      { sectionKey: "hook", text: "Automated voice generation." },
      { sectionKey: "cta", text: "Compiled deterministically." },
    ];

    const precomputedGenerator = new InjectedSpeechGenerationProvider((req) => {
      copyFileSync(voFixture, req.outputPath);
      return {
        audioPath: req.outputPath,
        durationMs: 4000,
        sampleRateHz: 48000,
        channels: 2,
        providerId: "local-test-tts",
        modelId: "vits-mock-1",
        precomputedWords: [
          { text: "Automated", startSec: 0.1, endSec: 0.6, confidence: 0.99 },
          { text: "voice", startSec: 0.65, endSec: 1.0, confidence: 0.99 },
          { text: "generation", startSec: 1.05, endSec: 1.6, confidence: 0.99 },
          { text: "Compiled", startSec: 2.0, endSec: 2.5, confidence: 0.99 },
          { text: "deterministically", startSec: 2.55, endSec: 3.4, confidence: 0.99 },
        ],
      };
    }, "local-test-tts");

    // 1. Fail on diverged reported durationMs vs actual FFprobe duration
    const badDurGen = new InjectedSpeechGenerationProvider((req) => {
      copyFileSync(voFixture, req.outputPath);
      return {
        audioPath: req.outputPath,
        durationMs: 99999,
        sampleRateHz: 48000,
        channels: 2,
        providerId: "bad-dur-tts",
      };
    });
    await assert.rejects(
      () =>
        generateAndPersistNarration({
          assetRepo: repos.assets,
          timelineRepo: repos.timelines,
          dataDir,
          generator: badDurGen,
          speakerType: "ai_tts",
          language: "en",
          scriptSections,
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_SPEECH_ALIGNMENT_INVALID"
    );

    // 2. Real probed durationMs via precomputed path -> compile generated_tts timeline
    // Probe vo-1.wav first so fixture generation matches its actual durationMs
    const voProbe = await ingestLocalAsset(repos.assets, { dataDir, sourcePath: voFixture });
    const exactDurMs = voProbe.asset.durationMs!;
    const matchingGen = new InjectedSpeechGenerationProvider((req) => {
      copyFileSync(voFixture, req.outputPath);
      return {
        audioPath: req.outputPath,
        durationMs: exactDurMs,
        sampleRateHz: voProbe.asset.sampleRateHz!,
        channels: voProbe.asset.channels!,
        providerId: "local-test-tts",
        modelId: "vits-mock-1",
        precomputedWords: [
          { text: "Automated", startSec: 0.1, endSec: 0.6, confidence: 0.99 },
          { text: "voice", startSec: 0.65, endSec: 1.0, confidence: 0.99 },
          { text: "generation", startSec: 1.05, endSec: 1.6, confidence: 0.99 },
          { text: "Compiled", startSec: 2.0, endSec: 2.5, confidence: 0.99 },
          { text: "deterministically", startSec: 2.55, endSec: 3.4, confidence: 0.99 },
        ],
      };
    }, "local-test-tts");

    const precomputedRun = await generateAndPersistNarration({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      generator: matchingGen,
      speakerType: "authorized_clone",
      voiceId: "voice-founder-1",
      language: "en",
      scriptSections,
    });
    assert.equal(precomputedRun.timingSource, "precomputed_words");
    assert.equal(precomputedRun.alignment.words[0]!.timingProvenance, "generated_word");
    assert.equal(precomputedRun.alignment.provider.generationSource?.generationProviderId, "local-test-tts");
    assert.equal(precomputedRun.alignment.provider.generationSource?.voiceId, "voice-founder-1");

    const ttsSpec: EngineProjectSpecV1 = {
      schemaVersion: "engine-project-spec.v1",
      projectId: "proj-tts-e2e",
      runMode: "draft_preview",
      origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
      output: {
        productionProfileId: "reel-vertical-1080x1920-30fps",
        stylePackId: "clean-tech-dark",
        language: "en",
      },
      resolvedAssets: {
        ttsVo: {
          engineAssetId: precomputedRun.ingested.asset.id,
          sha256: precomputedRun.ingested.asset.sha256,
          kind: "audio",
          mimeType: precomputedRun.ingested.asset.mimeType,
          durationMs: precomputedRun.ingested.asset.durationMs!,
          sampleRateHz: precomputedRun.ingested.asset.sampleRateHz!,
          channels: precomputedRun.ingested.asset.channels!,
        },
      },
      narration: {
        mode: "generated_tts",
        audioAssetId: precomputedRun.ingested.asset.id,
        externalTimingAssetId: null,
        trimStartMs: 0,
        trimEndMs: null,
        scriptSections: [
          { sectionKey: "hook", sectionType: "hook", text: "Automated voice generation." },
          { sectionKey: "cta", sectionType: "cta", text: "Compiled deterministically." },
        ],
      },
      segments: [
        {
          segmentId: "seg-1",
          order: 0,
          mode: "voice_over",
          scriptSectionKey: "hook",
          narrationText: "Automated voice generation.",
          visualDirection: null,
          onScreenText: null,
          estimatedDurationMs: 1800,
          assetRefs: [],
        },
        {
          segmentId: "seg-2",
          order: 1,
          mode: "voice_over",
          scriptSectionKey: "cta",
          narrationText: "Compiled deterministically.",
          visualDirection: null,
          onScreenText: null,
          estimatedDurationMs: 2500,
          assetRefs: [],
        },
      ],
      sceneDirectives: [
        {
          directiveId: "dir-1",
          sourceSegmentIds: ["seg-1"],
          sceneType: "hook-kinetic-title",
          timingAnchor: { kind: "phrase_range", startSectionKey: "hook" },
          transitionAfter: null,
          props: { headline: "Automated Voice" },
        },
        {
          directiveId: "dir-2",
          sourceSegmentIds: ["seg-2"],
          sceneType: "cta-endcard",
          timingAnchor: { kind: "fill_remaining" },
          transitionAfter: null,
          props: { headline: "Compiled", ctaText: "Done" },
        },
      ],
      audioMix: { bgm: null, sfx: [] },
      captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
    };

    const compiled = compileProjectTimeline({ spec: ttsSpec, speechAlignment: precomputedRun.alignment });
    assert.equal(compiled.ok, true);
    if (compiled.ok) {
      assert.equal(compiled.ir.captions.length >= 2, true);
    }

    // 3. No precomputedWords without fallbackRecognizer fails loudly; with fallbackRecognizer succeeds
    const noWordsGen = new InjectedSpeechGenerationProvider((req) => {
      copyFileSync(voFixture, req.outputPath);
      return {
        audioPath: req.outputPath,
        durationMs: exactDurMs,
        sampleRateHz: voProbe.asset.sampleRateHz!,
        channels: voProbe.asset.channels!,
        providerId: "no-words-tts",
      };
    });
    await assert.rejects(
      () =>
        generateAndPersistNarration({
          assetRepo: repos.assets,
          timelineRepo: repos.timelines,
          dataDir,
          generator: noWordsGen,
          speakerType: "ai_tts",
          language: "en",
          scriptSections,
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_SPEECH_WORKER_FAILED"
    );

    const fallbackRun = await generateAndPersistNarration({
      assetRepo: repos.assets,
      timelineRepo: repos.timelines,
      dataDir,
      generator: noWordsGen,
      speakerType: "ai_tts",
      language: "en",
      scriptSections,
      fallbackRecognizer: new InjectedSpeechProvider({
        modelId: "fallback-small",
        computeType: "int8",
        detectedLanguage: "en",
        text: "Automated voice generation Compiled deterministically",
        segments: [{ text: "all", startSec: 0.1, endSec: 3.4 }],
        words: [
          { text: "Automated", startSec: 0.1, endSec: 0.6, confidence: 0.9 },
          { text: "voice", startSec: 0.65, endSec: 1.0, confidence: 0.9 },
          { text: "generation", startSec: 1.05, endSec: 1.6, confidence: 0.9 },
          { text: "Compiled", startSec: 2.0, endSec: 2.5, confidence: 0.9 },
          { text: "deterministically", startSec: 2.55, endSec: 3.4, confidence: 0.9 },
        ],
      }),
    });
    assert.equal(fallbackRun.timingSource, "fallback_recognizer");
    assert.equal(fallbackRun.alignment.words[0]!.timingProvenance, "asr_word");
  } finally {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
