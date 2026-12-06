import type { TimelineIRV1 } from "../contracts/index.js";
import { framesToIntegerMs } from "../core/rational-clock.js";

function formatSrtMs(totalMs: number): string {
  const clamped = Math.max(0, Math.round(totalMs));
  const ms = clamped % 1000;
  const totalSec = Math.floor(clamped / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

function formatVttMs(totalMs: number): string {
  const clamped = Math.max(0, Math.round(totalMs));
  const ms = clamped % 1000;
  const totalSec = Math.floor(clamped / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

/**
 * Exports deterministic SRT sidecar text from `TimelineIRV1.captions`.
 */
export function buildDeterministicSrtFromTimeline(ir: TimelineIRV1): string | null {
  if (ir.captions.length === 0) {
    return null;
  }

  return ir.captions
    .map((cue, idx) => {
      const startMs = framesToIntegerMs(cue.startFrame, ir.video.fps);
      const endMs = Math.max(startMs + 1, framesToIntegerMs(cue.endFrame, ir.video.fps));
      return `${idx + 1}\n${formatSrtMs(startMs)} --> ${formatSrtMs(endMs)}\n${cue.text}`;
    })
    .join("\n\n") + "\n";
}

/**
 * Exports deterministic WebVTT sidecar text from `TimelineIRV1.captions`.
 */
export function buildDeterministicVttFromTimeline(ir: TimelineIRV1): string | null {
  if (ir.captions.length === 0) {
    return null;
  }

  const body = ir.captions
    .map((cue, idx) => {
      const startMs = framesToIntegerMs(cue.startFrame, ir.video.fps);
      const endMs = Math.max(startMs + 1, framesToIntegerMs(cue.endFrame, ir.video.fps));
      return `${idx + 1}\n${formatVttMs(startMs)} --> ${formatVttMs(endMs)}\n${cue.text}`;
    })
    .join("\n\n");

  return `WEBVTT\n\n${body}\n`;
}
