import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { StylePackProp, TransitionRefProp } from "../types";

export interface SceneVisualContext {
  style: StylePackProp;
  backgroundColor: string;
  accentColor: string;
  emphasisTreatment: "glow" | "outline" | "solid_fill" | "none";
}

export function resolveSceneVisualContext(
  style: StylePackProp,
  sceneType: string
): SceneVisualContext {
  const def = style.sceneDefaults[sceneType];
  return {
    style,
    backgroundColor: def?.backgroundOverride ?? style.colors.background,
    accentColor: def?.accentOverride ?? style.colors.accent,
    emphasisTreatment: def?.emphasisTreatment ?? "none",
  };
}

export const SceneTransitionWrapper: React.FC<{
  transitionIn: TransitionRefProp | null;
  transitionOut: TransitionRefProp | null;
  durationInFrames: number;
  hasOverlappingPredecessor?: boolean;
  hasOverlappingSuccessor?: boolean;
  children: React.ReactNode;
}> = ({
  transitionIn,
  transitionOut,
  durationInFrames,
  hasOverlappingPredecessor = false,
  hasOverlappingSuccessor = false,
  children,
}) => {
  const frame = useCurrentFrame();
  const { width } = useVideoConfig();

  let opacity = 1;
  let translateX = 0;

  if (transitionIn && transitionIn.type !== "cut" && transitionIn.durationFrames > 0) {
    const tr = Math.min(durationInFrames, transitionIn.durationFrames);
    const t = interpolate(frame, [0, tr], [0, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    if (transitionIn.type === "fade") {
      // Only crossfade opaque incoming scene over an overlapping outgoing scene; standalone scenes stay visible on frame 0
      opacity = hasOverlappingPredecessor ? Math.min(opacity, t) : Math.min(opacity, 0.25 + 0.75 * t);
    } else if (transitionIn.type === "slide") {
      // Full-bleed slide-over when predecessor fills behind; avoid exposing root edge when no predecessor overlaps
      translateX += hasOverlappingPredecessor ? (1 - t) * width : 0;
    }
  }

  if (transitionOut && transitionOut.type !== "cut" && transitionOut.durationFrames > 0) {
    const tr = Math.min(durationInFrames, transitionOut.durationFrames);
    const outStart = Math.max(0, durationInFrames - tr);
    const t = interpolate(frame, [outStart, durationInFrames], [1, 0], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    if (transitionOut.type === "fade") {
      // When overlapping successor is composited on top and fading 0->1, keep outgoing scene opaque to prevent brightness dip
      if (!hasOverlappingSuccessor) {
        opacity = Math.min(opacity, t);
      }
    } else if (transitionOut.type === "slide") {
      // Keep outgoing base opaque & stationary beneath the sliding incoming scene so no background gap appears
      if (!hasOverlappingSuccessor) {
        translateX -= (1 - t) * width * 0.12;
        opacity = Math.min(opacity, t);
      }
    }
  }

  return (
    <AbsoluteFill
      style={{
        opacity,
        transform: translateX !== 0 ? `translateX(${translateX}px)` : undefined,
      }}
    >
      {children}
    </AbsoluteFill>
  );
};

export const SceneCanvas: React.FC<{
  ctx: SceneVisualContext;
  justifyContent?: "center" | "space-between" | "flex-start";
  alignItems?: "stretch" | "center" | "flex-start";
  children: React.ReactNode;
}> = ({ ctx, justifyContent = "center", alignItems = "stretch", children }) => {
  const { style, backgroundColor, accentColor } = ctx;
  const gridOverlay =
    style.infographic.gridStyle === "subtle_dots"
      ? `radial-gradient(${style.colors.textSecondary}22 2px, transparent 2px)`
      : style.infographic.gridStyle === "clean_lines"
        ? `linear-gradient(${style.colors.surfaceElevated}55 1px, transparent 1px), linear-gradient(90deg, ${style.colors.surfaceElevated}55 1px, transparent 1px)`
        : undefined;

  return (
    <AbsoluteFill
      style={{
        backgroundColor,
        backgroundImage: `radial-gradient(circle at 50% 18%, ${accentColor}1E 0%, transparent 58%)`,
        fontFamily: style.typography.bodyFontFamily,
        color: style.colors.textPrimary,
      }}
    >
      {gridOverlay ? (
        <AbsoluteFill
          style={{
            backgroundImage: gridOverlay,
            backgroundSize: style.infographic.gridStyle === "subtle_dots" ? "40px 40px" : "80px 80px",
            opacity: 0.45,
          }}
        />
      ) : null}
      <AbsoluteFill
        style={{
          paddingTop: style.safeArea.topPx,
          paddingBottom: style.safeArea.bottomPx,
          paddingLeft: style.safeArea.leftPx,
          paddingRight: style.safeArea.rightPx,
          display: "flex",
          flexDirection: "column",
          justifyContent,
          alignItems,
          boxSizing: "border-box",
          overflow: "hidden",
        }}
      >
        {children}
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
