import { alignScriptToWords } from "../speech/align.js";
import { ingestExternalJson } from "../speech/external-ingest.js";
import { sha256Canonical } from "./canonical-json.js";
import {
  compileIntegerFrameSpans,
  frameToAudioSamples,
  isSupportedRationalFps,
  msToAudioSamples,
  msToFrames,
} from "./rational-clock.js";
import type {
  CompilationOutcome,
  CompiledAudioClipIR,
  CompiledCaptionIR,
  CompiledSceneIR,
  CompilerOptions,
  MockProductionSpecV1Spike,
  TimelineDiagnostic,
  TimelineIRV1Spike,
} from "./types.js";

export const TIMELINE_IR_SCHEMA_VERSION = "timeline-ir-v1-spike" as const;
export const COMPILER_VERSION = "0.6.0-spike" as const;

function hasNonFiniteNumbers(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(hasNonFiniteNumbers);
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some(hasNonFiniteNumbers);
  }
  return false;
}

function collectDuplicates(ids: string[]): string[] {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) dups.add(id);
    seen.add(id);
  }
  return Array.from(dups).sort();
}

export function compileTimeline(
  input: MockProductionSpecV1Spike,
  options: CompilerOptions = {}
): CompilationOutcome {
  const diagnostics: TimelineDiagnostic[] = [];
  const roundingPolicy = options.roundingPolicy ?? "nearest_half_up";
  const maxCaptionWords = options.maxCaptionWordsPerCue ?? 4;
  const consistencyTolerance = options.durationConsistencyToleranceRatio ?? 0.35;

  const fail = (): CompilationOutcome => ({
    ok: false,
    ir: null,
    canonicalJson: null,
    irHash: null,
    diagnostics,
  });

  // 1. Structural & numeric validation
  if (hasNonFiniteNumbers(input)) {
    diagnostics.push({
      severity: "error",
      code: "NON_FINITE_NUMBER",
      message: "Input specification contains NaN or Infinity.",
    });
    return fail();
  }

  if (input.specVersion !== "0.1.0-spike") {
    diagnostics.push({
      severity: "error",
      code: "INVALID_SCHEMA_VERSION",
      message: `Unsupported mock specVersion: ${String(input.specVersion)}`,
    });
  }

  if (!isSupportedRationalFps(input.outputProfile.fps)) {
    diagnostics.push({
      severity: "error",
      code: "UNSUPPORTED_FPS",
      message: `Unsupported rational FPS ${input.outputProfile.fps.numerator}/${input.outputProfile.fps.denominator}. Supported: 24/1, 25/1, 30/1, 60/1.`,
    });
  }

  if (
    !Number.isInteger(input.outputProfile.audioSampleRate) ||
    input.outputProfile.audioSampleRate <= 0
  ) {
    diagnostics.push({
      severity: "error",
      code: "INVALID_SAMPLE_RATE",
      message: `Invalid audioSampleRate: ${input.outputProfile.audioSampleRate}`,
    });
  }

  if (input.outputProfile.width <= 0 || input.outputProfile.height <= 0) {
    diagnostics.push({
      severity: "error",
      code: "INVALID_DIMENSIONS",
      message: "Output width and height must be positive.",
    });
  }

  // Duplicate ID checks
  for (const [kind, ids] of [
    ["asset", input.assets.map((a) => a.id)],
    ["scriptSection", input.scriptSections.map((s) => s.id)],
    ["segment", input.segments.map((s) => s.id)],
    ["sceneBlueprint", input.sceneBlueprints.map((b) => b.id)],
    ["audioClip", input.audioClips.map((c) => c.id)],
  ] as const) {
    for (const dup of collectDuplicates(ids)) {
      diagnostics.push({
        severity: "error",
        code: "DUPLICATE_ID",
        entityId: dup,
        message: `Duplicate ${kind} identifier "${dup}".`,
      });
    }
  }

  const assetMap = new Map(input.assets.map((a) => [a.id, a]));
  const sectionMap = new Map(input.scriptSections.map((s) => [s.id, s]));
  const segmentMap = new Map(input.segments.map((s) => [s.id, s]));

  if (input.sceneBlueprints.length === 0) {
    diagnostics.push({
      severity: "error",
      code: "EMPTY_SCENES",
      message: "At least one sceneBlueprint is required to compile a timeline.",
    });
  }

  // 2. Validate references & durations across segments, scenes, and audio clips
  for (const seg of input.segments) {
    if (seg.estimatedDurationMs <= 0) {
      diagnostics.push({
        severity: "error",
        code: "NEGATIVE_OR_ZERO_DURATION",
        entityId: seg.id,
        message: `Segment "${seg.id}" has non-positive duration ${seg.estimatedDurationMs}ms.`,
      });
    }
    if (!sectionMap.has(seg.scriptSectionId)) {
      diagnostics.push({
        severity: "error",
        code: "MISSING_REFERENCE",
        entityId: seg.id,
        message: `Segment "${seg.id}" references missing scriptSection "${seg.scriptSectionId}".`,
      });
    }
  }

  const segmentToSceneIds = new Map<string, string[]>();
  for (const seg of input.segments) segmentToSceneIds.set(seg.id, []);

  // Deterministic ordering by explicit order then id
  const orderedBlueprints = [...input.sceneBlueprints].sort((a, b) =>
    a.order !== b.order ? a.order - b.order : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  );

  for (const bp of orderedBlueprints) {
    if (bp.durationMs <= 0) {
      diagnostics.push({
        severity: "error",
        code: "NEGATIVE_OR_ZERO_DURATION",
        entityId: bp.id,
        message: `Scene blueprint "${bp.id}" has non-positive duration ${bp.durationMs}ms.`,
      });
    }
    if (bp.sourceSegmentIds.length === 0) {
      diagnostics.push({
        severity: "error",
        code: "MISSING_REFERENCE",
        entityId: bp.id,
        message: `Scene blueprint "${bp.id}" must reference at least one sourceSegmentId.`,
      });
    }
    for (const segId of bp.sourceSegmentIds) {
      if (!segmentMap.has(segId)) {
        diagnostics.push({
          severity: "error",
          code: "MISSING_REFERENCE",
          entityId: bp.id,
          message: `Scene blueprint "${bp.id}" references missing segment "${segId}".`,
        });
      }
    }
    for (const secId of bp.sourceScriptSectionIds) {
      if (!sectionMap.has(secId)) {
        diagnostics.push({
          severity: "error",
          code: "MISSING_REFERENCE",
          entityId: bp.id,
          message: `Scene blueprint "${bp.id}" references missing scriptSection "${secId}".`,
        });
      }
    }
  }

  for (const clip of input.audioClips) {
    if (!assetMap.has(clip.assetId)) {
      diagnostics.push({
        severity: "error",
        code: "MISSING_REFERENCE",
        entityId: clip.id,
        message: `Audio clip "${clip.id}" references missing asset "${clip.assetId}".`,
      });
    }
    if (clip.startMs < 0 || clip.trimStartMs < 0 || clip.fadeInMs < 0 || clip.fadeOutMs < 0) {
      diagnostics.push({
        severity: "error",
        code: "NEGATIVE_OFFSET_OR_TRIM",
        entityId: clip.id,
        message: `Audio clip "${clip.id}" has negative start/trim/fade timing.`,
      });
    }
    if (clip.durationMs <= 0) {
      diagnostics.push({
        severity: "error",
        code: "NEGATIVE_OR_ZERO_DURATION",
        entityId: clip.id,
        message: `Audio clip "${clip.id}" has non-positive duration ${clip.durationMs}ms.`,
      });
    }
    const asset = assetMap.get(clip.assetId);
    if (asset?.durationMs !== undefined && clip.trimStartMs + clip.durationMs > asset.durationMs) {
      diagnostics.push({
        severity: "error",
        code: "TRIM_EXCEEDS_ASSET",
        entityId: clip.id,
        message: `Audio clip "${clip.id}" trim+duration (${clip.trimStartMs + clip.durationMs}ms) exceeds asset duration (${asset.durationMs}ms).`,
      });
    }
  }

  if (diagnostics.some((d) => d.severity === "error")) {
    return fail();
  }

  // 3 & 4. Establish scene ordering and half-open [startFrame, endFrame) integer frame spans
  const fps = input.outputProfile.fps;
  const sampleRate = input.outputProfile.audioSampleRate;

  const sceneFrameCounts = orderedBlueprints.map((bp) => {
    const frames = msToFrames(bp.durationMs, fps, roundingPolicy);
    if (frames <= 0) {
      diagnostics.push({
        severity: "error",
        code: "NEGATIVE_OR_ZERO_DURATION",
        entityId: bp.id,
        message: `Scene "${bp.id}" rounded to 0 frames under ${fps.numerator}/${fps.denominator} FPS.`,
      });
      return 1;
    }
    return frames;
  });

  if (diagnostics.some((d) => d.severity === "error")) {
    return fail();
  }

  const spans = compileIntegerFrameSpans(sceneFrameCounts);
  const scenes: CompiledSceneIR[] = orderedBlueprints.map((bp, idx) => {
    const span = spans[idx]!;
    const sceneId = `scn_${String(idx + 1).padStart(3, "0")}_${bp.id}`;
    const sortedSegIds = [...bp.sourceSegmentIds].sort();
    const sortedSecIds = [...bp.sourceScriptSectionIds].sort();

    for (const segId of sortedSegIds) {
      segmentToSceneIds.get(segId)?.push(sceneId);
    }

    return {
      sceneId,
      blueprintId: bp.id,
      order: idx + 1,
      sceneType: bp.sceneType,
      startFrame: span.fromFrame,
      endFrame: span.endFrame,
      durationFrames: span.durationFrames,
      sourceSegmentIds: sortedSegIds,
      sourceScriptSectionIds: sortedSecIds,
      params: bp.params,
    };
  });

  // Verify every segment maps to >= 1 scene & check duration consistency
  const segmentToSceneMap: Record<string, string[]> = {};
  for (const seg of [...input.segments].sort((a, b) => a.order - b.order)) {
    const mappedSceneIds = segmentToSceneIds.get(seg.id) ?? [];
    if (mappedSceneIds.length === 0) {
      diagnostics.push({
        severity: "error",
        code: "UNMAPPED_SEGMENT",
        entityId: seg.id,
        message: `Segment "${seg.id}" is not mapped to any compiled scene.`,
      });
    }
    segmentToSceneMap[seg.id] = mappedSceneIds;
  }

  // Consistency check per scene group (or merged multi-segment scene)
  const checkedMergedSegments = new Set<string>();
  for (const scn of scenes) {
    if (scn.sourceSegmentIds.length > 1) {
      // N -> 1: compare merged scene duration against sum of contributing segments
      const expectedSumMs = scn.sourceSegmentIds.reduce(
        (sum, segId) => sum + (segmentMap.get(segId)?.estimatedDurationMs ?? 0),
        0
      );
      const actualFramesMs = (scn.durationFrames * 1000 * fps.denominator) / fps.numerator;
      const ratioDiff = expectedSumMs > 0 ? Math.abs(actualFramesMs - expectedSumMs) / expectedSumMs : 0;
      if (ratioDiff > consistencyTolerance) {
        diagnostics.push({
          severity: "warning",
          code: "SCENE_DURATION_MISMATCH",
          entityId: scn.sceneId,
          message: `Merged scene "${scn.sceneId}" (${Math.round(actualFramesMs)}ms) differs from sum of segments (${expectedSumMs}ms) by ${(ratioDiff * 100).toFixed(1)}%.`,
        });
      }
      scn.sourceSegmentIds.forEach((id) => checkedMergedSegments.add(id));
    }
  }
  for (const seg of input.segments) {
    if (checkedMergedSegments.has(seg.id)) continue;
    const linked = scenes.filter((s) => s.sourceSegmentIds.includes(seg.id));
    const totalLinkedFrames = linked.reduce((sum, s) => sum + s.durationFrames, 0);
    const totalLinkedMs = (totalLinkedFrames * 1000 * fps.denominator) / fps.numerator;
    const ratioDiff =
      seg.estimatedDurationMs > 0
        ? Math.abs(totalLinkedMs - seg.estimatedDurationMs) / seg.estimatedDurationMs
        : 0;
    if (ratioDiff > consistencyTolerance) {
      diagnostics.push({
        severity: "warning",
        code: "SCENE_DURATION_MISMATCH",
        entityId: seg.id,
        message: `Segment "${seg.id}" estimated ${seg.estimatedDurationMs}ms vs compiled scene(s) ${Math.round(totalLinkedMs)}ms (${(ratioDiff * 100).toFixed(1)}% delta).`,
      });
    }
  }

  const totalFrames = spans[spans.length - 1]!.endFrame;
  const totalAudioSamples = frameToAudioSamples(totalFrames, fps, sampleRate);
  const totalTimelineSec = totalAudioSamples / sampleRate;

  // 5. Ingest and align word timings using Stage 0.4 modules
  if (input.timingOrigin === "synthetic_mock_fixture") {
    diagnostics.push({
      severity: "warning",
      code: "SYNTHETIC_TIMING_FIXTURE",
      message: "Word timings come from a synthetic mock fixture, not real ASR transcription.",
    });
  }

  const externalTimingPayload = JSON.stringify({
    language: input.language,
    source: input.timingOrigin,
    words: input.syntheticWordTimings,
  });
  const ingested = ingestExternalJson(externalTimingPayload, {
    language: input.language,
    audioDurationSec: totalTimelineSec,
  });
  if (!ingested.valid) {
    for (const err of ingested.errors) {
      diagnostics.push({
        severity: "error",
        code: "CAPTION_OUTSIDE_TIMELINE",
        message: `Word timing validation failed (${err.code}): ${err.message}`,
      });
    }
    return fail();
  }

  const orderedSections = [...input.scriptSections].sort((a, b) => a.order - b.order);
  const fullScriptText = orderedSections.map((s) => s.text.trim()).join("\n");
  const aligned = alignScriptToWords({
    audioDurationSec: totalTimelineSec,
    referenceScript: fullScriptText,
    recognizedWords: ingested.entries.map((e) => ({
      text: e.text,
      startSec: e.startSec,
      endSec: e.endSec,
      confidence: e.confidence ?? null,
    })),
    suppliedLanguage: input.language,
    glossary: input.glossary,
  });

  for (const w of aligned.warnings) {
    if (w.code === "OMITTED_SCRIPT_WORD") {
      diagnostics.push({
        severity: "warning",
        code: "UNALIGNED_SCRIPT_WORD",
        message: w.message,
      });
    }
  }

  // Group aligned words into caption cues anchored to owning scenes
  const anchoredWords = aligned.words.filter(
    (w) => w.timingProvenance === "asr_word" && w.startSec !== null && w.endSec !== null
  );

  const captions: CompiledCaptionIR[] = [];
  let cueCounter = 0;

  const findOwningScene = (sampleMid: number): CompiledSceneIR | null => {
    for (const scn of scenes) {
      const sStart = frameToAudioSamples(scn.startFrame, fps, sampleRate);
      const sEnd = frameToAudioSamples(scn.endFrame, fps, sampleRate);
      if (sampleMid >= sStart && sampleMid < sEnd) return scn;
    }
    return null;
  };

  let buf: typeof anchoredWords = [];
  const flushCaptionBuffer = () => {
    if (buf.length === 0) return;
    const startSample = msToAudioSamples(buf[0]!.startSec! * 1000, sampleRate);
    const endSample = msToAudioSamples(buf[buf.length - 1]!.endSec! * 1000, sampleRate);
    if (startSample < 0 || endSample > totalAudioSamples || endSample <= startSample) {
      diagnostics.push({
        severity: "error",
        code: "CAPTION_OUTSIDE_TIMELINE",
        message: `Caption "${buf.map((b) => b.displayWord).join(" ")}" (${startSample}..${endSample}) is outside timeline [0, ${totalAudioSamples}].`,
      });
      buf = [];
      return;
    }

    const midSample = Math.floor((startSample + endSample) / 2);
    const owner = findOwningScene(midSample);
    const confs = buf.map((b) => b.confidence).filter((c): c is number => c !== null);
    const meanConfidence =
      confs.length > 0
        ? Number((confs.reduce((a, b) => a + b, 0) / confs.length).toFixed(4))
        : null;

    cueCounter++;
    captions.push({
      captionId: `cap_${String(cueCounter).padStart(3, "0")}_${owner?.blueprintId ?? "unassigned"}`,
      order: cueCounter,
      text: buf.map((b) => b.displayWord).join(" "),
      startSample,
      endSample,
      sceneId: owner?.sceneId ?? null,
      sourceSegmentIds: owner ? owner.sourceSegmentIds : [],
      sourceScriptSectionIds: owner ? owner.sourceScriptSectionIds : [],
      meanConfidence,
    });
    buf = [];
  };

  for (let idx = 0; idx < anchoredWords.length; idx++) {
    const word = anchoredWords[idx]!;
    const prev = buf[buf.length - 1];
    const wordStartSample = msToAudioSamples(word.startSec! * 1000, sampleRate);
    const prevEndSample = prev ? msToAudioSamples(prev.endSec! * 1000, sampleRate) : wordStartSample;
    const gapSamples = wordStartSample - prevEndSample;

    // Split caption cues on pause (>350ms), sentence-ending punctuation, or max word count
    const splitBefore =
      buf.length >= maxCaptionWords ||
      (prev && /[.!?।]$/.test(prev.displayWord)) ||
      gapSamples > msToAudioSamples(350, sampleRate);

    if (splitBefore) {
      flushCaptionBuffer();
    }
    buf.push(word);
  }
  flushCaptionBuffer();

  // 6. Compile audio clips into sample-accurate audio clock
  const orderedClips = [...input.audioClips].sort((a, b) =>
    a.startMs !== b.startMs ? a.startMs - b.startMs : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  );

  const audioClips: CompiledAudioClipIR[] = orderedClips.map((clip, idx) => {
    const startSample = msToAudioSamples(clip.startMs, sampleRate);
    const durationSamples = msToAudioSamples(clip.durationMs, sampleRate);
    const endSample = startSample + durationSamples;
    const trimStartSample = msToAudioSamples(clip.trimStartMs, sampleRate);
    const fadeInSamples = msToAudioSamples(clip.fadeInMs, sampleRate);
    const fadeOutSamples = msToAudioSamples(clip.fadeOutMs, sampleRate);

    if (endSample > totalAudioSamples) {
      diagnostics.push({
        severity: "error",
        code: "AUDIO_CLIP_EXCEEDS_TIMELINE",
        entityId: clip.id,
        message: `Audio clip "${clip.id}" ends at sample ${endSample}, exceeding timeline length ${totalAudioSamples}.`,
      });
    }

    const samplesPerFrameExact = (sampleRate * fps.denominator) / fps.numerator;
    if (Number.isInteger(samplesPerFrameExact) && startSample % samplesPerFrameExact !== 0) {
      diagnostics.push({
        severity: "warning",
        code: "SUBFRAME_AUDIO_OFFSET",
        entityId: clip.id,
        message: `Audio clip "${clip.id}" starts at sample ${startSample} (sub-frame offset preserved, not rounded to ${samplesPerFrameExact}-sample frame grid).`,
      });
    }

    return {
      clipId: `aud_${String(idx + 1).padStart(3, "0")}_${clip.id}`,
      sourceClipId: clip.id,
      assetId: clip.assetId,
      role: clip.role,
      startSample,
      endSample,
      durationSamples,
      trimStartSample,
      fadeInSamples,
      fadeOutSamples,
      volume: clip.volume,
      muted: clip.muted,
      ducking: clip.ducking ?? null,
    };
  });

  // Detect VO silence gaps and active overlaps
  const activeVoClips = audioClips.filter((c) => c.role === "vo" && !c.muted);
  for (let i = 0; i < activeVoClips.length - 1; i++) {
    const curr = activeVoClips[i]!;
    const next = activeVoClips[i + 1]!;
    if (next.startSample > curr.endSample + msToAudioSamples(300, sampleRate)) {
      diagnostics.push({
        severity: "warning",
        code: "VO_SILENCE_GAP",
        message: `Intentional or detected VO gap of ${next.startSample - curr.endSample} samples between "${curr.sourceClipId}" and "${next.sourceClipId}".`,
      });
    }
  }

  const activeClips = audioClips.filter((c) => !c.muted);
  for (let i = 0; i < activeClips.length; i++) {
    for (let j = i + 1; j < activeClips.length; j++) {
      const a = activeClips[i]!;
      const b = activeClips[j]!;
      if (a.role === b.role && b.startSample < a.endSample) {
        diagnostics.push({
          severity: "warning",
          code: "AUDIO_OVERLAP_DETECTED",
          message: `Same-role (${a.role}) audio clips "${a.sourceClipId}" and "${b.sourceClipId}" overlap.`,
        });
      }
    }
  }

  if (diagnostics.some((d) => d.severity === "error")) {
    return fail();
  }

  const sceneToSegmentMap: Record<string, string[]> = {};
  for (const s of scenes) sceneToSegmentMap[s.sceneId] = s.sourceSegmentIds;

  const sortedAssets = [...input.assets].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const normalizedInputForHash = {
    ...input,
    assets: sortedAssets,
    scriptSections: orderedSections,
    segments: [...input.segments].sort((a, b) =>
      a.order !== b.order ? a.order - b.order : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    ),
    sceneBlueprints: orderedBlueprints,
    audioClips: orderedClips,
  };
  const { sha256: inputContentHash } = sha256Canonical(normalizedInputForHash);

  const ir: TimelineIRV1Spike = {
    schemaVersion: TIMELINE_IR_SCHEMA_VERSION,
    compilerVersion: COMPILER_VERSION,
    roundingPolicy,
    outputProfile: {
      width: input.outputProfile.width,
      height: input.outputProfile.height,
      fps,
      totalFrames,
      audioSampleRate: sampleRate,
      totalAudioSamples,
    },
    provenance: {
      specId: input.specId,
      specVersion: input.specVersion,
      inputContentHash,
      timingOrigin: input.timingOrigin,
      language: input.language,
      segmentToSceneMap,
      sceneToSegmentMap,
    },
    assets: sortedAssets,
    scenes,
    captions,
    audioClips,
    diagnostics,
  };

  const { canonicalJson, sha256: irHash } = sha256Canonical(ir);
  return {
    ok: true,
    ir,
    canonicalJson,
    irHash,
    diagnostics,
  };
}
