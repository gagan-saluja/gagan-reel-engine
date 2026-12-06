import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface DataStatComparisonProps {
  heading: string;
  leftLabel: string;
  leftValue: string;
  rightLabel: string;
  rightValue: string;
  highlightSide?: "left" | "right" | "none";
}

export const DataStatComparisonScene: React.FC<{
  props: DataStatComparisonProps;
  ctx: SceneVisualContext;
}> = ({ props, ctx }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({
    frame,
    fps,
    config: { damping: ctx.style.motion.springDamping, stiffness: 150 },
    durationInFrames: 18,
  });

  const highlightLeft = props.highlightSide === "left";
  const highlightRight = props.highlightSide === "right";

  const renderCard = (label: string, val: string, highlighted: boolean) => (
    <div
      style={{
        flex: 1,
        backgroundColor: highlighted ? ctx.style.colors.surfaceElevated : ctx.style.colors.surface,
        border: `${ctx.style.infographic.strokeWidthPx}px solid ${
          highlighted ? ctx.accentColor : ctx.style.colors.surfaceElevated
        }`,
        borderRadius: ctx.style.spacing.borderRadiusPx,
        padding: ctx.style.spacing.paddingPx,
        textAlign: "center",
      }}
    >
      <div
        style={{
          fontSize: Math.max(20, Math.round(ctx.style.typography.typeScale.bodyPx * 0.78)),
          fontWeight: 700,
          color: ctx.style.colors.textSecondary,
          textTransform: "uppercase",
          letterSpacing: "0.06em",
        }}
      >
        {label}
      </div>
      <div
        style={{
          marginTop: 18,
          fontFamily: ctx.style.typography.headingFontFamily,
          fontWeight: ctx.style.typography.headingWeight,
          fontSize: Math.round(ctx.style.typography.typeScale.statPx * 0.65),
          color: highlighted ? ctx.accentColor : ctx.style.colors.textPrimary,
        }}
      >
        {val}
      </div>
    </div>
  );

  return (
    <SceneCanvas ctx={ctx} justifyContent="center">
      <h2
        style={{
          marginTop: 0,
          marginBottom: ctx.style.spacing.gapPx * 1.4,
          fontFamily: ctx.style.typography.headingFontFamily,
          fontWeight: ctx.style.typography.headingWeight,
          fontSize: ctx.style.typography.typeScale.titlePx,
          textAlign: "center",
        }}
      >
        {props.heading}
      </h2>
      <div
        style={{
          display: "flex",
          gap: ctx.style.spacing.gapPx,
          opacity: 0.85 + 0.15 * enter,
          transform: `translateY(${(1 - enter) * 20}px)`,
        }}
      >
        {renderCard(props.leftLabel, props.leftValue, highlightLeft)}
        {renderCard(props.rightLabel, props.rightValue, highlightRight)}
      </div>
    </SceneCanvas>
  );
};
