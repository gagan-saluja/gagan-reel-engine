import type {
  EngineProjectSpecV1,
  QcCheck,
  RenderBrandOverlayConfig,
  StylePackV1,
  TimelineIRV1,
} from "../contracts/index.js";
import type { PersistedMediaAnalysisRecord } from "../db/repositories/intelligence-repo.js";
import type { ProductionProfile } from "../registry/profiles.js";

export interface TimelineContentQcResult {
  passed: boolean;
  checks: QcCheck[];
  errors: string[];
  warnings: string[];
  info: string[];
}

/**
 * Evaluates pre-render timeline structural integrity, caption bounds & safe areas
 * across all aspect ratios, brand overlay validity & collisions, repetition,
 * asset coverage, and media-analysis suitability before launching Chromium.
 */
export function evaluateTimelineContentQc(params: {
  ir: TimelineIRV1;
  spec?: EngineProjectSpecV1 | null;
  style?: StylePackV1 | null;
  profile?: ProductionProfile | null;
  brandOverlay?: RenderBrandOverlayConfig | null;
  verifiedImageAssetIds?: ReadonlySet<string>;
  analysesByAssetId?: ReadonlyMap<string, PersistedMediaAnalysisRecord["analysis"]>;
  creativeExceptions?: {
    allowCreativeBlackOrFreeze?: boolean;
    allowIntentionalLetterbox?: boolean;
    allowAssetRepetition?: boolean;
  };
}): TimelineContentQcResult {
  const { ir, spec, style, profile, brandOverlay, verifiedImageAssetIds, analysesByAssetId, creativeExceptions } = params;
  const checks: QcCheck[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const info: string[] = [];

  const record = (
    passed: boolean,
    severity: QcCheck["severity"],
    expected: string,
    actual: string
  ) => {
    checks.push({
      checkType: "timeline_content",
      passed,
      severity,
      expected,
      actual,
    });
    if (!passed) {
      if (severity === "error") errors.push(`expected ${expected}; got ${actual}`);
      else if (severity === "warning") warnings.push(`expected ${expected}; got ${actual}`);
      else info.push(`expected ${expected}; got ${actual}`);
    }
  };

  // 1. Timeline scene continuity & interval invariants (gaps / overlaps / totalFrames coverage)
  const timingAnomalies: string[] = [];
  if (ir.scenes.length === 0) {
    timingAnomalies.push("no scenes compiled");
  } else {
    if (ir.scenes[0]!.startFrame !== 0) {
      timingAnomalies.push(`first scene starts at frame ${ir.scenes[0]!.startFrame} != 0`);
    }
    const lastScene = ir.scenes[ir.scenes.length - 1]!;
    if (lastScene.endFrame !== ir.video.totalFrames) {
      timingAnomalies.push(
        `last scene ends at ${lastScene.endFrame} != totalFrames (${ir.video.totalFrames})`
      );
    }
    for (let i = 0; i < ir.scenes.length; i++) {
      const cur = ir.scenes[i]!;
      if (cur.endFrame <= cur.startFrame || cur.durationFrames !== cur.endFrame - cur.startFrame) {
        timingAnomalies.push(`scene '${cur.sceneId}' has invalid frame bounds`);
      }
      if (i > 0) {
        const prev = ir.scenes[i - 1]!;
        if (ir.determinism.transitionOverlapPolicy === "non_overlapping_cuts") {
          if (cur.startFrame !== prev.endFrame) {
            timingAnomalies.push(
              `gap/overlap between '${prev.sceneId}' (${prev.endFrame}) and '${cur.sceneId}' (${cur.startFrame})`
            );
          }
        } else {
          const expectedOverlap = prev.transitionOut?.durationFrames ?? 0;
          const actualOverlap = prev.endFrame - cur.startFrame;
          if (actualOverlap < 0 || actualOverlap !== expectedOverlap) {
            timingAnomalies.push(
              `invalid overlap ${actualOverlap} (expected ${expectedOverlap}) before '${cur.sceneId}'`
            );
          }
        }
      }
    }
  }
  record(
    timingAnomalies.length === 0,
    "error",
    "contiguous scene frame bounds matching transition policy & totalFrames",
    timingAnomalies.length === 0 ? "contiguous & exact" : timingAnomalies.join("; ")
  );

  // 2. Caption frame boundaries vs timeline totalFrames
  const outOfBoundsCues = ir.captions.filter(
    (c) => c.startFrame < 0 || c.endFrame > ir.video.totalFrames || c.endFrame <= c.startFrame
  );
  record(
    outOfBoundsCues.length === 0,
    "error",
    "captions_within_total_frames",
    `${outOfBoundsCues.length} out-of-bounds caption cues`
  );

  // 3. Required CTA presence when mandated by profile (e.g. product_promo)
  if (profile?.requireCta) {
    const hasCta = ir.scenes.some((s) => s.sceneType === "cta-endcard");
    record(
      hasCta,
      "error",
      `profile '${profile.id}' requires cta-endcard`,
      hasCta ? "cta-endcard present" : "cta-endcard missing"
    );
  }

  // 4. Safe-area caption clearance & overflow across ALL supported aspect ratios (9:16, 4:5, 1:1, 16:9)
  if (style && ir.captions.length > 0) {
    const aspect = style.composition.aspectRatioLabel;
    const minBottomByAspect: Record<typeof aspect, number> = {
      "9:16": 240,
      "4:5": 96,
      "1:1": 64,
      "16:9": 64,
    };
    const minTopByAspect: Record<typeof aspect, number> = {
      "9:16": 140,
      "4:5": 64,
      "1:1": 48,
      "16:9": 48,
    };

    const placementOk =
      style.captions.placement === "lower_third"
        ? style.safeArea.bottomPx >= minBottomByAspect[aspect]
        : style.captions.placement === "top_safe"
          ? style.safeArea.topPx >= minTopByAspect[aspect]
          : true;

    record(
      placementOk,
      "warning",
      `${aspect} ${style.captions.placement} safe-area margin compliant`,
      `top=${style.safeArea.topPx}px bottom=${style.safeArea.bottomPx}px`
    );

    const safeWidth = Math.max(200, style.composition.width - style.safeArea.leftPx - style.safeArea.rightPx);
    const avgCharWidthPx = style.typography.typeScale.captionPx * 0.52;
    const maxCharsPerLine = Math.max(10, Math.floor((safeWidth - 52) / Math.max(8, avgCharWidthPx)));
    const overflowCues = ir.captions.filter((c) => {
      const approxLines = Math.ceil(c.text.length / maxCharsPerLine);
      return approxLines > Math.max(3, style.captions.maxLinesPerCue + 1);
    });
    record(
      overflowCues.length === 0,
      "warning",
      `caption text wraps within safe content width (${safeWidth}px)`,
      overflowCues.length === 0
        ? "all cues fit safe width"
        : `${overflowCues.length} dense cue(s) may exceed ${style.captions.maxLinesPerCue} lines`
    );
  }

  // 5. Brand overlay validity & safe-area collision checks
  const effectiveBrandOverlay = brandOverlay ?? ir.video.brandOverlay ?? null;
  if (effectiveBrandOverlay) {
    if (effectiveBrandOverlay.logoAssetId && (spec || verifiedImageAssetIds)) {
      const resolvedLogo = spec?.resolvedAssets[effectiveBrandOverlay.logoAssetId];
      const logoValid =
        (resolvedLogo !== undefined && resolvedLogo.kind === "image") ||
        Boolean(verifiedImageAssetIds?.has(effectiveBrandOverlay.logoAssetId));
      record(
        logoValid,
        "error",
        `brandOverlay.logoAssetId '${effectiveBrandOverlay.logoAssetId}' exists as image asset`,
        logoValid ? "valid image asset" : resolvedLogo ? `wrong kind=${resolvedLogo.kind}` : "missing from resolvedAssets"
      );
    }

    if (style && ir.captions.length > 0) {
      const bottomCornerCollision =
        effectiveBrandOverlay.corner.startsWith("bottom_") &&
        style.captions.placement === "lower_third";
      const topCornerCollision =
        effectiveBrandOverlay.corner.startsWith("top_") &&
        style.captions.placement === "top_safe";
      record(
        !(bottomCornerCollision || topCornerCollision),
        "warning",
        "brandOverlay corner clear of active caption zone",
        bottomCornerCollision || topCornerCollision
          ? `${effectiveBrandOverlay.corner} overlaps ${style.captions.placement} captions`
          : "clear"
      );
    }
  }

  // 6. Visual asset repetition fatigue check (consecutive >= 3)
  const sceneVisualIds: string[] = [];
  for (const s of ir.scenes) {
    if (typeof s.props.assetId === "string" && s.props.assetId) {
      sceneVisualIds.push(s.props.assetId);
    } else if (Array.isArray(s.props.tiles)) {
      for (const tile of s.props.tiles as Array<{ assetId?: unknown }>) {
        if (typeof tile.assetId === "string") sceneVisualIds.push(tile.assetId);
      }
    }
  }
  let maxStreak = 0;
  let currentStreak = 0;
  let prevId: string | null = null;
  for (const aid of sceneVisualIds) {
    if (aid === prevId) {
      currentStreak += 1;
    } else {
      currentStreak = 1;
      prevId = aid;
    }
    if (currentStreak > maxStreak) maxStreak = currentStreak;
  }
  record(
    maxStreak < 3,
    creativeExceptions?.allowAssetRepetition ? "info" : "warning",
    "consecutive visual asset repetition < 3 scenes",
    `maxConsecutiveAssetStreak=${maxStreak}`
  );

  // 7. Unused required_asset bindings from EngineProjectSpecV1
  if (spec) {
    const requiredIds = new Set<string>();
    for (const seg of spec.segments) {
      for (const ref of seg.assetRefs) {
        if (ref.role === "required_asset") {
          requiredIds.add(ref.engineAssetId);
        }
      }
    }
    const usedIds = new Set<string>([
      ...sceneVisualIds,
      ...ir.audioClips.map((c) => c.engineAssetId),
      ...(effectiveBrandOverlay?.logoAssetId ? [effectiveBrandOverlay.logoAssetId] : []),
    ]);
    const unusedRequired = [...requiredIds].filter((id) => !usedIds.has(id));
    record(
      unusedRequired.length === 0,
      "warning",
      "all required_asset bindings used in compiled timeline",
      unusedRequired.length === 0
        ? "0 unused"
        : `unused: ${unusedRequired.join(", ")}`
    );
  }

  // 8. Source suitability warnings from cached MediaAnalysisV1 (honoring intentional creative exceptions)
  if (analysesByAssetId && analysesByAssetId.size > 0) {
    const unsuitable: string[] = [];
    let onlyExceptionCovered = true;
    for (const [assetId, analysis] of analysesByAssetId.entries()) {
      if (!analysis.suitability.suitableForProduction) {
        unsuitable.push(assetId);
        const allAllowed = analysis.suitability.warnings.every((w) => {
          if (creativeExceptions?.allowCreativeBlackOrFreeze && (w.code === "SOURCE_BLACK_INTERVALS" || w.code === "SOURCE_FREEZE_INTERVALS")) {
            return true;
          }
          if (creativeExceptions?.allowIntentionalLetterbox && w.code === "LETTERBOX_BARS_DETECTED") {
            return true;
          }
          return w.severity !== "error";
        });
        if (!allAllowed) onlyExceptionCovered = false;
      }
    }
    record(
      unsuitable.length === 0,
      unsuitable.length > 0 && onlyExceptionCovered ? "info" : "warning",
      "all analyzed assets suitableForProduction=true",
      unsuitable.length === 0 ? "all suitable" : `flagged: ${unsuitable.join(", ")}`
    );
  }

  return {
    passed: errors.length === 0,
    checks,
    errors,
    warnings,
    info,
  };
}
