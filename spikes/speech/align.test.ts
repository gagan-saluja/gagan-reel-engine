import assert from "node:assert/strict";
import test from "node:test";
import { alignScriptToWords } from "./align.js";

test("1. Exact script match preserves all ASR timestamps cleanly", () => {
  const res = alignScriptToWords({
    audioDurationSec: 2.0,
    referenceScript: "Build fast local reels.",
    recognizedWords: [
      { text: "Build", startSec: 0.1, endSec: 0.4, confidence: 0.95 },
      { text: "fast", startSec: 0.45, endSec: 0.75, confidence: 0.94 },
      { text: "local", startSec: 0.8, endSec: 1.15, confidence: 0.92 },
      { text: "reels", startSec: 1.2, endSec: 1.7, confidence: 0.98 },
    ],
    detectedLanguage: "en",
  });

  assert.equal(res.quality.exactMatches, 4);
  assert.equal(res.quality.omittedScriptWords, 0);
  assert.equal(res.quality.extraSpokenWords, 0);
  assert.equal(res.phrases[0]?.startSec, 0.1);
  assert.equal(res.phrases[0]?.endSec, 1.7);
  assert.equal(res.words[3]?.displayWord, "reels.");
  assert.equal(res.words[3]?.startSec, 1.2);
});

test("2. Minor spelling differences & glossary preserve original text and never shift timestamps", () => {
  const res = alignScriptToWords({
    audioDurationSec: 3.0,
    referenceScript: "Use Remotion and FFmpeg inside Creator OS.",
    recognizedWords: [
      { text: "Use", startSec: 0.1, endSec: 0.3, confidence: 0.9 },
      { text: "remotion", startSec: 0.32, endSec: 0.75, confidence: 0.82 },
      { text: "and", startSec: 0.78, endSec: 0.9, confidence: 0.95 },
      { text: "ffmpg", startSec: 0.92, endSec: 1.35, confidence: 0.6 },
      { text: "inside", startSec: 1.4, endSec: 1.75, confidence: 0.91 },
      { text: "creator", startSec: 1.8, endSec: 2.2, confidence: 0.85 },
      { text: "os", startSec: 2.22, endSec: 2.55, confidence: 0.88 },
    ],
    glossary: ["Remotion", "FFmpeg", "Creator OS"],
    detectedLanguage: "en",
  });

  assert.equal(res.originalRecognizedText, "Use remotion and ffmpg inside creator os");
  assert.equal(res.alignedText, "Use Remotion and FFmpeg inside Creator OS.");
  const ffmpegWord = res.words.find((w) => w.displayWord === "FFmpeg");
  assert.ok(ffmpegWord);
  assert.equal(ffmpegWord.startSec, 0.92);
  assert.equal(ffmpegWord.endSec, 1.35);
  assert.equal(ffmpegWord.recognizedWord, "ffmpg");
  assert.ok(res.warnings.some((w) => w.code === "GLOSSARY_CORRECTION"));
});

test("3. Missing script words emit warning and do not invent fake timestamps", () => {
  const res = alignScriptToWords({
    audioDurationSec: 2.0,
    referenceScript: "One two very important three.",
    recognizedWords: [
      { text: "One", startSec: 0.1, endSec: 0.3 },
      { text: "two", startSec: 0.35, endSec: 0.55 },
      { text: "three", startSec: 0.6, endSec: 0.9 },
    ],
  });

  assert.equal(res.quality.omittedScriptWords, 2);
  const omitted = res.words.filter((w) => w.matchKind === "omitted_script");
  assert.equal(omitted.length, 2);
  assert.equal(omitted[0]?.startSec, null);
  assert.equal(omitted[0]?.timingProvenance, "unaligned");
  assert.ok(res.warnings.some((w) => w.code === "OMITTED_SCRIPT_WORD"));
});

test("4. Repeated spoken words are flagged without corrupting aligned text", () => {
  const res = alignScriptToWords({
    audioDurationSec: 2.5,
    referenceScript: "Check the audio output.",
    recognizedWords: [
      { text: "Check", startSec: 0.1, endSec: 0.4 },
      { text: "the", startSec: 0.42, endSec: 0.52 },
      { text: "the", startSec: 0.6, endSec: 0.72 },
      { text: "audio", startSec: 0.75, endSec: 1.1 },
      { text: "output", startSec: 1.15, endSec: 1.6 },
    ],
  });

  assert.equal(res.alignedText, "Check the audio output.");
  assert.equal(res.quality.extraSpokenWords, 1);
  assert.ok(res.warnings.some((w) => w.code === "REPEATED_SPOKEN_WORD"));
});

test("5. Pauses exceeding threshold are recorded cleanly", () => {
  const res = alignScriptToWords({
    audioDurationSec: 3.0,
    referenceScript: "First line. Second line.",
    recognizedWords: [
      { text: "First", startSec: 0.1, endSec: 0.4 },
      { text: "line", startSec: 0.42, endSec: 0.8 },
      { text: "Second", startSec: 1.6, endSec: 2.0 },
      { text: "line", startSec: 2.02, endSec: 2.4 },
    ],
    pauseThresholdSec: 0.3,
  });

  assert.equal(res.pauses.length, 1);
  assert.equal(res.pauses[0]?.durationSec, 0.8);
  assert.equal(res.phrases.length, 2);
  assert.equal(res.phrases[0]?.endSec, 0.8);
  assert.equal(res.phrases[1]?.startSec, 1.6);
});

test("6. Script punctuation differing from spoken punctuation restores script punctuation without shifting time", () => {
  const res = alignScriptToWords({
    audioDurationSec: 2.0,
    referenceScript: "Ready? Let's go!",
    recognizedWords: [
      { text: "Ready", startSec: 0.1, endSec: 0.45 },
      { text: "lets", startSec: 0.5, endSec: 0.8 },
      { text: "go", startSec: 0.82, endSec: 1.1 },
    ],
  });

  assert.equal(res.alignedText, "Ready? Let's go!");
  assert.equal(res.words[0]?.startSec, 0.1);
  assert.equal(res.words[0]?.endSec, 0.45);
});

test("7. Hinglish and Unicode Devanagari terminology aligns properly", () => {
  const res = alignScriptToWords({
    audioDurationSec: 3.5,
    referenceScript: "Is pipeline mein Remotion और SQLite दोनों हैं।",
    recognizedWords: [
      { text: "Is", startSec: 0.1, endSec: 0.25 },
      { text: "pipeline", startSec: 0.27, endSec: 0.7 },
      { text: "mein", startSec: 0.72, endSec: 0.95 },
      { text: "remotion", startSec: 1.0, endSec: 1.5 },
      { text: "और", startSec: 1.55, endSec: 1.75 },
      { text: "sqlite", startSec: 1.8, endSec: 2.3 },
      { text: "दोनों", startSec: 2.35, endSec: 2.7 },
      { text: "हैं", startSec: 2.72, endSec: 3.0 },
    ],
    glossary: ["Remotion", "SQLite"],
    suppliedLanguage: "hi",
  });

  assert.equal(res.quality.scriptWordCount, 8);
  assert.equal(res.quality.omittedScriptWords, 0);
  assert.equal(res.alignedText, "Is pipeline mein Remotion और SQLite दोनों हैं।");
});
