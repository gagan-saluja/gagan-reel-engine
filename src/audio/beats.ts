import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BeatAnalysisV1Schema, type BeatAnalysisV1 } from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import {
  AUDIO_SAMPLE_RATE_HZ,
  framesToIntegerMs,
  integerMsToAudioSamples,
  integerMsToFrames,
  type RationalFrameRate,
} from "../core/rational-clock.js";
import type { BeatTempoProvider, DetectBeatsInput } from "../intelligence/providers.js";
import { runFfmpegCommand, type FfmpegExecutor } from "./ffmpeg-exec.js";

/**
 * Deterministic spectral/RMS onset peak detector on mono 16-bit PCM samples.
 * Returns exact timestamps in milliseconds and 48 kHz samples plus BPM estimate
 * and honest tempo-stability diagnostics (never claiming uniform tempo on changing tracks).
 */
export function detectBeatsFromMonoPcmSamples(params: {
  pcmBytes: Buffer;
  sampleRateHz: number;
  assetSha256: string;
  providerId?: string;
  minBpm?: number;
  maxBpm?: number;
}): BeatAnalysisV1 {
  const { pcmBytes, sampleRateHz, assetSha256 } = params;
  const totalSamples = Math.floor(pcmBytes.length / 2);
  const durationMs = Math.round((totalSamples * 1000) / sampleRateHz);

  const windowSamples = Math.max(160, Math.round(sampleRateHz * 0.02)); // 20ms windows
  const energies: number[] = [];

  for (let start = 0; start + windowSamples <= totalSamples; start += windowSamples) {
    let sumSq = 0;
    for (let i = 0; i < windowSamples; i++) {
      const sample = pcmBytes.readInt16LE((start + i) * 2) / 32768;
      sumSq += sample * sample;
    }
    energies.push(Math.sqrt(sumSq / windowSamples));
  }

  // Compute positive onset flux (half-wave rectified energy increase)
  const flux: number[] = [0];
  for (let i = 1; i < energies.length; i++) {
    flux.push(Math.max(0, energies[i]! - energies[i - 1]!));
  }

  const maxBpm = params.maxBpm ?? 200;
  const minBpm = params.minBpm ?? 60;
  const minBeatGapWindows = Math.max(1, Math.floor((60_000 / maxBpm) / 20));
  const meanFlux =
    flux.length > 0 ? flux.reduce((a, b) => a + b, 0) / flux.length : 0;

  const beatsMs: number[] = [];
  let lastBeatWindow = -minBeatGapWindows;

  for (let i = 1; i < flux.length - 1; i++) {
    const winStart = Math.max(0, i - 10);
    const winEnd = Math.min(flux.length, i + 11);
    let localMean = 0;
    for (let j = winStart; j < winEnd; j++) localMean += flux[j]!;
    localMean /= winEnd - winStart;

    const threshold = Math.max(meanFlux * 1.45, localMean * 1.65, 0.02);
    if (
      flux[i]! > threshold &&
      flux[i]! >= flux[i - 1]! &&
      flux[i]! >= flux[i + 1]! &&
      i - lastBeatWindow >= minBeatGapWindows
    ) {
      beatsMs.push(i * 20);
      lastBeatWindow = i;
    }
  }

  let estimatedBpm: number | null = null;
  let confidence = 0;
  let tempoStability: "steady" | "variable" | "uncertain" = "uncertain";
  let bpmRange: { minBpm: number; maxBpm: number } | null = null;
  let analysisNotes = "Insufficient periodic percussive onsets detected to determine tempo.";

  if (beatsMs.length >= 2) {
    const deltas: number[] = [];
    for (let i = 1; i < beatsMs.length; i++) {
      const d = beatsMs[i]! - beatsMs[i - 1]!;
      if (d >= 60_000 / maxBpm && d <= 60_000 / minBpm) {
        deltas.push(d);
      }
    }
    if (deltas.length > 0) {
      deltas.sort((a, b) => a - b);
      const medianDelta = deltas[Math.floor(deltas.length / 2)]!;
      estimatedBpm = Number((60_000 / medianDelta).toFixed(2));

      const minInstBpm = Number((60_000 / deltas[deltas.length - 1]!).toFixed(2));
      const maxInstBpm = Number((60_000 / deltas[0]!).toFixed(2));
      bpmRange = { minBpm: minInstBpm, maxBpm: maxInstBpm };

      const q1 = deltas[Math.floor(deltas.length * 0.25)]!;
      const q3 = deltas[Math.floor(deltas.length * 0.75)]!;
      const iqrRatio = (q3 - q1) / Math.max(1, medianDelta);
      const rangeRatio = (maxInstBpm - minInstBpm) / Math.max(1, estimatedBpm);

      if (iqrRatio > 0.12 || rangeRatio > 0.22) {
        tempoStability = "variable";
        const baseConf = Math.min(0.85, 0.35 + deltas.length * 0.06);
        confidence = Number(Math.max(0.25, baseConf * (1 - Math.min(0.5, rangeRatio * 0.6))).toFixed(3));
        analysisNotes = `Variable inter-beat spacing detected (~${minInstBpm}-${maxInstBpm} BPM; median ${estimatedBpm} BPM does not represent uniform tempo).`;
      } else {
        tempoStability = "steady";
        confidence = Number(Math.min(1, 0.4 + deltas.length * 0.08).toFixed(3));
        analysisNotes = `Steady onset cadence around ${estimatedBpm} BPM across ${deltas.length} interval(s).`;
      }
    }
  }

  const beatsSample48k = beatsMs.map((ms) =>
    integerMsToAudioSamples(ms, AUDIO_SAMPLE_RATE_HZ)
  );

  return BeatAnalysisV1Schema.parse({
    schemaVersion: "beat-analysis.v1",
    providerId: params.providerId ?? "local-energy-beat-provider",
    assetSha256,
    durationMs,
    estimatedBpm,
    confidence,
    tempoStability,
    bpmRange,
    analysisNotes,
    beatsMs,
    beatsSample48k,
  });
}

export class LocalEnergyBeatProvider implements BeatTempoProvider {
  readonly providerId = "local-energy-beat-provider";
  readonly version = "5.1.0";
  readonly implementationKind = "deterministic_local" as const;

  constructor(
    private readonly options: {
      ffmpegBin?: string;
      ffmpegExecutor?: FfmpegExecutor;
    } = {}
  ) {}

  getAvailability() {
    return {
      status: "fully_available_local" as const,
      notes: "Local FFmpeg 16kHz PCM extraction + deterministic spectral/RMS energy onset beat & BPM analyzer.",
    };
  }

  async detectBeats(input: DetectBeatsInput): Promise<BeatAnalysisV1> {
    if (!existsSync(input.audioPath)) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "audio_mix",
        retryable: false,
        message: `Audio file for beat detection does not exist: '${input.audioPath}'.`,
      });
    }

    const scratchDir = join(tmpdir(), `gre-beats-${randomUUID()}`);
    mkdirSync(scratchDir, { recursive: true });
    const pcmPath = join(scratchDir, "mono16k.s16le");

    try {
      await runFfmpegCommand({
        bin: this.options.ffmpegBin,
        args: [
          "-y",
          "-hide_banner",
          "-i",
          input.audioPath,
          "-vn",
          "-ac",
          "1",
          "-ar",
          "16000",
          "-f",
          "s16le",
          pcmPath,
        ],
        abortSignal: input.abortSignal,
        executor: this.options.ffmpegExecutor,
      });

      const pcmBytes = readFileSync(pcmPath);
      return detectBeatsFromMonoPcmSamples({
        pcmBytes,
        sampleRateHz: 16000,
        assetSha256: input.assetSha256,
        providerId: this.providerId,
        minBpm: input.minBpm,
        maxBpm: input.maxBpm,
      });
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }
}

export interface AlignSceneBoundariesInput {
  boundaryFrames: readonly number[]; // cumulative end frames of scenes [s1End, s2End, ..., totalFrames]
  beatsMs: readonly number[];
  fps: RationalFrameRate;
  maxSnapDeltaMs?: number;
  minSceneFrames?: number;
  maxSceneFrames?: number;
  /** Optional overlap frames subtracted after scene i (`cur.endFrame - next.startFrame`) */
  transitionOverlapsAfter?: readonly number[];
  /** Speech/phrase intervals in frame space [startFrame, endFrame) that cuts must not split inside */
  protectedSpeechRangesFrames?: ReadonlyArray<{ startFrame: number; endFrame: number }>;
  /** Beat confidence (0..1); below `minConfidence` skips snapping safely */
  confidence?: number;
  minConfidence?: number;
}

export interface AlignSceneBoundariesResult {
  adjustedBoundaries: number[];
  snaps: Array<{ sceneIndex: number; originalFrame: number; snappedFrame: number; beatMs: number }>;
  skippedReason: string | null;
}

/**
 * Snaps internal scene end boundary frames toward nearest detected musical beat within
 * `maxSnapDeltaMs`, while honoring beat confidence, protected speech intervals, min/max scene
 * durations, transition overlaps, and the immutable timeline `totalFrames` end boundary.
 */
export function alignSceneBoundariesToBeats(
  params: AlignSceneBoundariesInput
): AlignSceneBoundariesResult {
  const maxDeltaMs = params.maxSnapDeltaMs ?? 250;
  const minSceneFrames = Math.max(1, params.minSceneFrames ?? 6);
  const maxSceneFrames = params.maxSceneFrames ?? Number.MAX_SAFE_INTEGER;
  const minConfidence = params.minConfidence ?? 0.45;
  const out = [...params.boundaryFrames];
  const snaps: AlignSceneBoundariesResult["snaps"] = [];

  if (out.length <= 1) {
    return { adjustedBoundaries: out, snaps, skippedReason: "single_or_empty_scene" };
  }
  if (params.beatsMs.length === 0) {
    return { adjustedBoundaries: out, snaps, skippedReason: "no_beats_detected" };
  }
  if (params.confidence !== undefined && params.confidence < minConfidence) {
    return {
      adjustedBoundaries: out,
      snaps,
      skippedReason: `insufficient_beat_confidence(${params.confidence.toFixed(2)}<${minConfidence})`,
    };
  }

  const protectedRanges = params.protectedSpeechRangesFrames ?? [];
  const overlaps = params.transitionOverlapsAfter ?? [];
  const totalFrames = out[out.length - 1]!;

  // Keep the very last boundary (totalFrames) strictly anchored to timeline end
  for (let i = 0; i < out.length - 1; i++) {
    const origBoundary = out[i]!;
    const origMs = framesToIntegerMs(origBoundary, params.fps, "floor");

    const overlapPrev = i === 0 ? 0 : (overlaps[i - 1] ?? 0);
    const overlapThis = overlaps[i] ?? 0;
    const overlapNext = overlaps[i + 1] ?? 0;

    // Actual scene[i] startFrame under overlap_subtracted is `prevBoundary - overlapPrev`
    const prevBoundary = i === 0 ? 0 : out[i - 1]!;
    const sceneIStart = prevBoundary - overlapPrev;
    const nextBoundary = out[i + 1]!;
    // Next scene[i+1] starts at `candidateBoundary - overlapThis` and ends at `nextBoundary`

    const minCurFrames = Math.max(minSceneFrames, overlapPrev + overlapThis + 1);
    const minNxtFrames = Math.max(minSceneFrames, overlapThis + overlapNext + 1);
    const minBoundForMinDur = sceneIStart + minCurFrames;
    const maxBoundForMaxDur = sceneIStart + maxSceneFrames;
    const upperBoundForNextMin = nextBoundary + overlapThis - minNxtFrames;
    const minLowerBoundForNextMax = nextBoundary + overlapThis - maxSceneFrames;

    const legalMin = Math.max(prevBoundary + 1, minBoundForMinDur, minLowerBoundForNextMax);
    const legalMax = Math.min(nextBoundary - 1, totalFrames - 1, maxBoundForMaxDur, upperBoundForNextMin);

    if (legalMax < legalMin) continue;

    let bestBeatMs: number | null = null;
    let bestDist = Infinity;
    for (const bMs of params.beatsMs) {
      const d = Math.abs(bMs - origMs);
      if (d > maxDeltaMs || d >= bestDist) continue;
      const candFrame = integerMsToFrames(bMs, params.fps, "nearest_half_up");
      if (candFrame < legalMin || candFrame > legalMax) continue;

      // Do not cut strictly inside a protected narration speech phrase (touching edge is permitted)
      const cutsThroughSpeech = protectedRanges.some(
        (r) => candFrame > r.startFrame && candFrame < r.endFrame
      );
      if (cutsThroughSpeech) continue;

      bestDist = d;
      bestBeatMs = bMs;
    }

    if (bestBeatMs === null) continue;
    const candidateFrame = integerMsToFrames(bestBeatMs, params.fps, "nearest_half_up");
    out[i] = candidateFrame;
    if (candidateFrame !== origBoundary) {
      snaps.push({
        sceneIndex: i,
        originalFrame: origBoundary,
        snappedFrame: candidateFrame,
        beatMs: bestBeatMs,
      });
    }
  }

  return { adjustedBoundaries: out, snaps, skippedReason: null };
}
