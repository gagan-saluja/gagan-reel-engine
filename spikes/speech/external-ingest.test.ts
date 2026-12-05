import assert from "node:assert/strict";
import test from "node:test";
import { ingestExternalJson, ingestExternalSrt, ingestExternalVtt } from "./external-ingest.js";

test("SRT ingestion parses valid Unicode Hindi captions and bypasses ASR", () => {
  const srt = `1
00:00:00,250 --> 00:00:02,500
आजकल ज़्यादातर क्रिएटर्स समय बचाते हैं।

2
00:00:02,600 --> 00:00:05,100
हर सीन अपने आप सेट होता है।
`;
  const res = ingestExternalSrt(srt, {
    sourceLabel: "human-srt",
    language: "hi",
    audioDurationSec: 6.0,
  });

  assert.equal(res.valid, true);
  assert.equal(res.bypassedAsr, true);
  assert.equal(res.entries.length, 2);
  assert.equal(res.entries[0]?.startSec, 0.25);
  assert.equal(res.entries[0]?.text, "आजकल ज़्यादातर क्रिएटर्स समय बचाते हैं।");
  assert.equal(res.entries[0]?.language, "hi");
  assert.equal(res.entries[0]?.source, "human-srt");
});

test("VTT ingestion supports MM:SS.mmm, cue settings, and tag stripping", () => {
  const vtt = `WEBVTT

NOTE comment block

00:00.500 --> 00:02.250 align:start position:10%
<c>Local</c> pipeline works.

00:02.500 --> 00:04.000
Clean <b>output</b>.
`;
  const res = ingestExternalVtt(vtt, { language: "en", audioDurationSec: 5.0 });
  assert.equal(res.valid, true);
  assert.equal(res.entries[0]?.text, "Local pipeline works.");
  assert.equal(res.entries[1]?.text, "Clean output.");
});

test("JSON word-timing ingestion preserves confidence and provenance", () => {
  const json = JSON.stringify({
    language: "en",
    source: "elevenlabs-alignment",
    words: [
      { start: 0.12, end: 0.48, word: "Creator", confidence: 0.99 },
      { start: 0.5, end: 0.85, word: "OS", confidence: 0.98 },
    ],
  });
  const res = ingestExternalJson(json, { audioDurationSec: 2.0 });
  assert.equal(res.valid, true);
  assert.equal(res.entries[0]?.confidence, 0.99);
  assert.equal(res.entries[0]?.source, "elevenlabs-alignment");
});

test("Validation catches invalid timestamps, negative times, end<=start, overlaps, empty captions, and duration overflow", () => {
  const badSrt = `1
invalid --> 00:00:01,000
Bad timestamp

2
-00:00:01,000 --> 00:00:01,500
Negative start

3
00:00:03,000 --> 00:00:02,000
End before start

4
00:00:01,200 --> 00:00:02,000


5
00:00:01,800 --> 00:00:12,000
Exceeds duration and overlaps
`;
  const res = ingestExternalSrt(badSrt, { audioDurationSec: 10.0 });
  assert.equal(res.valid, false);
  const codes = new Set(res.errors.map((e) => e.code));
  assert.ok(codes.has("INVALID_TIMESTAMP"));
  assert.ok(codes.has("NEGATIVE_TIMESTAMP"));
  assert.ok(codes.has("END_BEFORE_START"));
  assert.ok(codes.has("EMPTY_CAPTION"));
  assert.ok(codes.has("OVERLAPPING_ENTRY"));
  assert.ok(codes.has("EXCEEDS_AUDIO_DURATION"));
});
