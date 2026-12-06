import {
  ReframePlanV1Schema,
  type ReframePlanV1,
  type TargetAspectRatio,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import type { PlanReframeInput, ReframingFocusProvider } from "./providers.js";

export const TARGET_ASPECT_DIMENSIONS: Record<
  TargetAspectRatio,
  { width: number; height: number }
> = {
  "9:16": { width: 1080, height: 1920 },
  "4:5": { width: 1080, height: 1350 },
  "1:1": { width: 1080, height: 1080 },
  "16:9": { width: 1920, height: 1080 },
};

export type QuarterTurnDeg = 0 | 90 | 180 | 270;

/**
 * Normalizes and validates exact right-angle rotations `{0, 90, 180, 270}`.
 * Explicitly rejects unsupported arbitrary angles (e.g. 45 degrees) rather than
 * misclassifying them as quarter-turns.
 */
export function normalizeQuarterTurnRotation(deg: number): QuarterTurnDeg {
  if (!Number.isFinite(deg)) {
    throw new EngineError({
      code: "ERR_INVALID_SCENE_PROPS",
      category: "validation",
      stage: "video_render",
      retryable: false,
      message: `Invalid non-finite rotationDeg '${deg}'.`,
    });
  }
  const snapped = ((deg % 360) + 360) % 360;
  if (snapped === 0 || snapped === 90 || snapped === 180 || snapped === 270) {
    return snapped;
  }
  throw new EngineError({
    code: "ERR_INVALID_SCENE_PROPS",
    category: "validation",
    stage: "video_render",
    retryable: false,
    message: `Unsupported arbitrary rotationDeg (${deg}). Only right-angle quarter-turns (0, 90, 180, 270) are supported.`,
  });
}

function clampSafeFocalPct(
  xPct: number,
  yPct: number,
  safeAreaProtected: boolean
): { x: number; y: number } {
  const x = Number(Math.min(100, Math.max(0, xPct)).toFixed(2));
  const boundedY = safeAreaProtected
    ? Math.min(82, Math.max(18, yPct))
    : Math.min(100, Math.max(0, yPct));
  return {
    x,
    y: Number(boundedY.toFixed(2)),
  };
}

/**
 * Built-in deterministic reframing focus provider (Stage 5).
 *
 * Uses display-orientation dimensions, FFmpeg letterbox/crop-saliency hints when
 * available, explicit per-scene focal overrides, and safe-area clamping.
 * Explicitly declares `supportsActiveSubjectTracking = false` when no external/ML
 * face/subject tracker is configured so callers never confuse static/saliency framing
 * with multi-frame subject tracking.
 */
export class DeterministicReframingFocusProvider implements ReframingFocusProvider {
  readonly providerId = "deterministic-local-reframer";
  readonly version = "5.1.0";
  readonly implementationKind = "deterministic_local" as const;
  readonly supportsActiveSubjectTracking = false;

  getAvailability() {
    return {
      status: "reduced_capability" as const,
      notes:
        "Deterministic local reframer handles quarter-turn rotation (0/90/180/270), safe contain fallback, FFmpeg crop-saliency hints with safe-area clamping, and explicit focal overrides; active multi-frame subject tracking requires an optional neural/injected tracking provider.",
    };
  }

  planReframe(input: PlanReframeInput): ReframePlanV1 {
    const normRot = normalizeQuarterTurnRotation(input.rotationDeg);
    const swapped = (normRot === 90 || normRot === 270) && !input.sourceAlreadyAutoOriented;
    const effW = swapped ? input.sourceHeight : input.sourceWidth;
    const effH = swapped ? input.sourceWidth : input.sourceHeight;
    const sourceAspect = effW / effH;
    const targetAspect = input.targetWidth / input.targetHeight;
    const safeAreaProtected = input.safeAreaProtected !== false;

    // Never emit CSS rotation again when container orientation metadata was already auto-oriented by Chromium/FFmpeg
    const cssRotationDeg: QuarterTurnDeg = input.sourceAlreadyAutoOriented ? 0 : normRot;

    const coverCropLossRatio =
      sourceAspect > targetAspect
        ? 1 - targetAspect / sourceAspect
        : 1 - sourceAspect / targetAspect;

    if (input.preferredFitMode === "contain") {
      return ReframePlanV1Schema.parse({
        schemaVersion: "reframe-plan.v1",
        providerId: this.providerId,
        assetId: input.assetId,
        targetAspectRatio: input.targetAspectRatio,
        targetWidth: input.targetWidth,
        targetHeight: input.targetHeight,
        sourceWidth: effW,
        sourceHeight: effH,
        rotationAppliedDeg: normRot,
        cssRotationDeg,
        strategy: "safe_contain_letterbox",
        hasActiveSubjectTracking: false,
        fitMode: "contain",
        objectPositionPct: { x: 50, y: 50 },
        safeAreaProtected,
        keyframes: [],
        notes: "Explicit 'contain' framing preserving entire source frame inside safe viewport.",
      });
    }

    if (input.focalOverridePct) {
      const clamped = clampSafeFocalPct(
        input.focalOverridePct.xPct,
        input.focalOverridePct.yPct,
        safeAreaProtected
      );
      return ReframePlanV1Schema.parse({
        schemaVersion: "reframe-plan.v1",
        providerId: this.providerId,
        assetId: input.assetId,
        targetAspectRatio: input.targetAspectRatio,
        targetWidth: input.targetWidth,
        targetHeight: input.targetHeight,
        sourceWidth: effW,
        sourceHeight: effH,
        rotationAppliedDeg: normRot,
        cssRotationDeg,
        strategy: "manual_focal_override",
        hasActiveSubjectTracking: false,
        fitMode: "cover",
        objectPositionPct: clamped,
        safeAreaProtected,
        keyframes: [],
        notes: `Explicit focal-point cover framing at (${clamped.x}%, ${clamped.y}%).`,
      });
    }

    if (input.preferredFitMode !== "cover" && coverCropLossRatio > 0.64) {
      return ReframePlanV1Schema.parse({
        schemaVersion: "reframe-plan.v1",
        providerId: this.providerId,
        assetId: input.assetId,
        targetAspectRatio: input.targetAspectRatio,
        targetWidth: input.targetWidth,
        targetHeight: input.targetHeight,
        sourceWidth: effW,
        sourceHeight: effH,
        rotationAppliedDeg: normRot,
        cssRotationDeg,
        strategy: "safe_contain_letterbox",
        hasActiveSubjectTracking: false,
        fitMode: "contain",
        objectPositionPct: { x: 50, y: 50 },
        safeAreaProtected,
        keyframes: [],
        notes: `Extreme aspect ratio mismatch (source=${sourceAspect.toFixed(2)} vs target=${targetAspect.toFixed(2)}, cropLoss=${Math.round(coverCropLossRatio * 100)}%); fell back to safe 'contain' to prevent losing essential frame content.`,
      });
    }

    const analysisFocal = input.mediaAnalysis?.visual?.focalZonePct;
    if (analysisFocal && analysisFocal.method === "ffmpeg_crop_saliency") {
      const clamped = clampSafeFocalPct(
        analysisFocal.xPct,
        analysisFocal.yPct,
        safeAreaProtected
      );
      return ReframePlanV1Schema.parse({
        schemaVersion: "reframe-plan.v1",
        providerId: this.providerId,
        assetId: input.assetId,
        targetAspectRatio: input.targetAspectRatio,
        targetWidth: input.targetWidth,
        targetHeight: input.targetHeight,
        sourceWidth: effW,
        sourceHeight: effH,
        rotationAppliedDeg: normRot,
        cssRotationDeg,
        strategy: "saliency_focal_crop",
        hasActiveSubjectTracking: false,
        fitMode: "cover",
        objectPositionPct: clamped,
        safeAreaProtected,
        keyframes: [],
        notes: `Cover crop aligned to FFmpeg crop-saliency active content center at (${clamped.x}%, ${clamped.y}%).`,
      });
    }

    // Center-crop fallback with subtle upper-bias protection for tall portraits when safeAreaProtected
    const yPct =
      safeAreaProtected && targetAspect < 0.7 && sourceAspect > 1.2 ? 42 : 50;

    return ReframePlanV1Schema.parse({
      schemaVersion: "reframe-plan.v1",
      providerId: this.providerId,
      assetId: input.assetId,
      targetAspectRatio: input.targetAspectRatio,
      targetWidth: input.targetWidth,
      targetHeight: input.targetHeight,
      sourceWidth: effW,
      sourceHeight: effH,
      rotationAppliedDeg: normRot,
      cssRotationDeg,
      strategy: "deterministic_center_crop",
      hasActiveSubjectTracking: false,
      fitMode: "cover",
      objectPositionPct: { x: 50, y: yPct },
      safeAreaProtected,
      keyframes: [],
      notes: "Deterministic static center crop (no ML subject tracking active).",
    });
  }
}

export async function planAssetReframe(
  input: PlanReframeInput,
  provider: ReframingFocusProvider = new DeterministicReframingFocusProvider()
): Promise<ReframePlanV1> {
  const plan = await provider.planReframe(input);
  return ReframePlanV1Schema.parse(plan);
}
