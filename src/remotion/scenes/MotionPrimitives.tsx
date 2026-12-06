import type React from "react";
import { interpolate, spring } from "remotion";
import type { ImageMotionPreset, MotionPresetId, SubjectTrackKeyframe } from "../../contracts/index.js";

export function computeEntranceMotionStyle(params: {
  preset?: MotionPresetId | null;
  frame: number;
  fps: number;
  springDamping?: number;
}): React.CSSProperties {
  const preset = params.preset ?? "none";
  if (preset === "none") {
    return {};
  }

  const sp = spring({
    frame: params.frame,
    fps: params.fps,
    config: {
      damping: params.springDamping ?? 18,
      stiffness: preset === "kinetic_pop" ? 180 : 120,
      mass: 0.9,
    },
  });

  if (preset === "clean_minimal") {
    const opacity = interpolate(params.frame, [0, 8], [0.25, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    return { opacity };
  }

  if (preset === "kinetic_pop") {
    const scale = interpolate(sp, [0, 1], [0.92, 1]);
    const opacity = interpolate(params.frame, [0, 6], [0.2, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    return { opacity, transform: `scale(${scale.toFixed(4)})` };
  }

  if (preset === "editorial_smooth") {
    const ty = interpolate(sp, [0, 1], [22, 0]);
    const opacity = interpolate(params.frame, [0, 10], [0.2, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    return { opacity, transform: `translateY(${ty.toFixed(2)}px)` };
  }

  if (preset === "data_reveal") {
    const insetRight = interpolate(sp, [0, 1], [28, 0]);
    const opacity = interpolate(params.frame, [0, 8], [0.3, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    return {
      opacity,
      clipPath: `inset(0 ${insetRight.toFixed(2)}% 0 0)`,
    };
  }

  return {};
}

export function interpolateSubjectPosition(params: {
  timeMs: number;
  defaultXPct: number;
  defaultYPct: number;
  keyframes?: readonly SubjectTrackKeyframe[];
}): { xPct: number; yPct: number } {
  const kf = params.keyframes;
  if (!kf || kf.length === 0) {
    return { xPct: params.defaultXPct, yPct: params.defaultYPct };
  }
  const sorted = [...kf].sort((a, b) => a.timeMs - b.timeMs);
  if (params.timeMs <= sorted[0]!.timeMs) {
    return { xPct: sorted[0]!.centerXPct, yPct: sorted[0]!.centerYPct };
  }
  if (params.timeMs >= sorted[sorted.length - 1]!.timeMs) {
    const last = sorted[sorted.length - 1]!;
    return { xPct: last.centerXPct, yPct: last.centerYPct };
  }
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (params.timeMs >= a.timeMs && params.timeMs <= b.timeMs) {
      const span = Math.max(1, b.timeMs - a.timeMs);
      const t = (params.timeMs - a.timeMs) / span;
      return {
        xPct: a.centerXPct + (b.centerXPct - a.centerXPct) * t,
        yPct: a.centerYPct + (b.centerYPct - a.centerYPct) * t,
      };
    }
  }
  return { xPct: params.defaultXPct, yPct: params.defaultYPct };
}

export function computeMediaFramingStyle(params: {
  frame: number;
  fps: number;
  durationInFrames: number;
  fitMode: "cover" | "contain";
  imageMotion?: ImageMotionPreset;
  objectPositionXPct?: number;
  objectPositionYPct?: number;
  rotationDeg?: number;
  subjectKeyframes?: readonly SubjectTrackKeyframe[];
}): React.CSSProperties {
  const timeMs = Math.round((params.frame * 1000) / Math.max(1, params.fps));
  const pos = interpolateSubjectPosition({
    timeMs,
    defaultXPct: params.objectPositionXPct ?? 50,
    defaultYPct: params.objectPositionYPct ?? 50,
    keyframes: params.subjectKeyframes,
  });

  const denom = Math.max(1, params.durationInFrames - 1);
  const progress = Math.min(1, Math.max(0, params.frame / denom));
  const motion = params.imageMotion ?? "static";

  const motionTransforms: string[] = [];
  if (motion === "subtle_zoom_in") {
    const s = 1 + 0.08 * progress;
    motionTransforms.push(`scale(${s.toFixed(4)})`);
  } else if (motion === "subtle_zoom_out") {
    const s = 1.08 - 0.08 * progress;
    motionTransforms.push(`scale(${s.toFixed(4)})`);
  } else if (motion === "slow_pan_left") {
    const tx = 2.5 - 5 * progress;
    motionTransforms.push(`scale(1.06) translateX(${tx.toFixed(2)}%)`);
  } else if (motion === "slow_pan_right") {
    const tx = -2.5 + 5 * progress;
    motionTransforms.push(`scale(1.06) translateX(${tx.toFixed(2)}%)`);
  }

  // Explicitly support quarter-turns {0, 90, 180, 270}; ignore arbitrary unsupported angles safely
  const rawRot = params.rotationDeg ?? 0;
  const modRot = Number.isFinite(rawRot) ? ((rawRot % 360) + 360) % 360 : 0;
  const normRot =
    modRot === 90 || modRot === 180 || modRot === 270 ? modRot : 0;

  if (normRot === 90 || normRot === 270) {
    // Map desired visual focal point into pre-rotation bitmap coordinates inside swapped cqh x cqw box
    const preX = normRot === 90 ? pos.yPct : 100 - pos.yPct;
    const preY = normRot === 90 ? 100 - pos.xPct : pos.xPct;
    const transforms = [
      "translate(-50%, -50%)",
      ...motionTransforms,
      `rotate(${normRot}deg)`,
    ];
    return {
      position: "absolute",
      left: "50%",
      top: "50%",
      width: "100cqh",
      height: "100cqw",
      objectFit: params.fitMode,
      objectPosition: `${preX.toFixed(1)}% ${preY.toFixed(1)}%`,
      transformOrigin: "center center",
      transform: transforms.join(" "),
    };
  }

  if (normRot === 180) {
    const preX = 100 - pos.xPct;
    const preY = 100 - pos.yPct;
    const transforms = [...motionTransforms, "rotate(180deg)"];
    return {
      width: "100%",
      height: "100%",
      objectFit: params.fitMode,
      objectPosition: `${preX.toFixed(1)}% ${preY.toFixed(1)}%`,
      transformOrigin: "center center",
      transform: transforms.join(" "),
    };
  }

  return {
    width: "100%",
    height: "100%",
    objectFit: params.fitMode,
    objectPosition: `${pos.xPct.toFixed(1)}% ${pos.yPct.toFixed(1)}%`,
    ...(motionTransforms.length > 0 ? { transform: motionTransforms.join(" ") } : {}),
  };
}
