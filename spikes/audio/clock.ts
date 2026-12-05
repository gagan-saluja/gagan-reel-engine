/**
 * Stage 0.5 Clock Feasibility Prototype
 * Coordinates integer video frames (visual master) with integer audio samples (audio master).
 */

export const DEFAULT_FPS = 30;
export const DEFAULT_SAMPLE_RATE = 48000;
export const AAC_FRAME_SAMPLES = 1024;

export function frameToMs(frameIndex: number, fps = DEFAULT_FPS): number {
  return (frameIndex * 1000) / fps;
}

export function frameToSamples(
  frameIndex: number,
  fps = DEFAULT_FPS,
  sampleRate = DEFAULT_SAMPLE_RATE
): number {
  return Math.round((frameIndex * sampleRate) / fps);
}

export function msToSamples(ms: number, sampleRate = DEFAULT_SAMPLE_RATE): number {
  return Math.round((ms * sampleRate) / 1000);
}

export function samplesToMs(samples: number, sampleRate = DEFAULT_SAMPLE_RATE): number {
  return (samples * 1000) / sampleRate;
}

export function samplesToNearestFrame(
  samples: number,
  fps = DEFAULT_FPS,
  sampleRate = DEFAULT_SAMPLE_RATE
): { nearestFrame: number; subFrameOffsetSamples: number; subFrameOffsetMs: number } {
  const exactFrames = (samples * fps) / sampleRate;
  const nearestFrame = Math.round(exactFrames);
  const frameSample = frameToSamples(nearestFrame, fps, sampleRate);
  const subFrameOffsetSamples = samples - frameSample;
  return {
    nearestFrame,
    subFrameOffsetSamples,
    subFrameOffsetMs: Number(samplesToMs(subFrameOffsetSamples, sampleRate).toFixed(3)),
  };
}

/**
 * Computes integer-frame scene offsets sequentially without floating-point accumulation drift.
 */
export function compileIntegerFrameSpans(
  durationsFrames: number[]
): Array<{ index: number; fromFrame: number; durationFrames: number; endFrame: number }> {
  let cursor = 0;
  return durationsFrames.map((dur, index) => {
    if (!Number.isInteger(dur) || dur <= 0) {
      throw new Error(`Duration at index ${index} must be a positive integer frame count, got ${dur}`);
    }
    const span = {
      index,
      fromFrame: cursor,
      durationFrames: dur,
      endFrame: cursor + dur,
    };
    cursor += dur;
    return span;
  });
}

/**
 * Computes the expected AAC-LC packetized duration for a target PCM sample count.
 * AAC-LC encodes in 1024-sample frames plus optional encoder priming (typically 1024 samples).
 */
export function predictAacContainerStats(
  pcmSamples: number,
  sampleRate = DEFAULT_SAMPLE_RATE,
  primingSamples = AAC_FRAME_SAMPLES
) {
  const totalWithPriming = pcmSamples + primingSamples;
  const aacPackets = Math.ceil(totalWithPriming / AAC_FRAME_SAMPLES);
  const paddedSamples = aacPackets * AAC_FRAME_SAMPLES;
  return {
    pcmDurationSec: Number((pcmSamples / sampleRate).toFixed(6)),
    aacPackets,
    encodedContainerDurationSec: Number((paddedSamples / sampleRate).toFixed(6)),
    paddingDeltaMs: Number((((paddedSamples - pcmSamples) * 1000) / sampleRate).toFixed(3)),
  };
}
