import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface MetricHighlightProps {
  label: string;
  value: string;
  unit?: string;
  delta?: string;
  caption?: string;
}

export const MetricHighlightScene: React.FC<{
  props: MetricHighlightProps;
  ctx: SceneVisualContext;
}> = ({ props, ctx }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pop = spring({
    frame,
    fps,
    config: { damping: ctx.style.motion.springDamping, stiffness: 150 },
    durationInFrames: 18,
  });

  return (
    <SceneCanvas ctx={ctx} justifyContent="center" alignItems="center">
      <div
        style={{
          width: "100%",
          backgroundColor:
            ctx.emphasisTreatment === "solid_fill"
              ? ctx.style.colors.surfaceElevated
              : ctx.style.colors.surface,
          borderRadius: ctx.style.spacing.borderRadiusPx,
          padding: ctx.style.spacing.paddingPx * 1.2,
          border: `${ctx.style.infographic.strokeWidthPx}px solid ${ctx.accentColor}`,
          textAlign: "center",
          opacity: 0.85 + 0.15 * pop,
          transform: `scale(${0.92 + 0.08 * pop})`,
          boxSizing: "border-box",
        }}
      >
        <div
          style={{
            fontSize: Math.max(22, Math.round(ctx.style.typography.typeScale.bodyPx * 0.78)),
            fontWeight: 700,
            color: ctx.style.colors.textSecondary,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
          }}
        >
          {props.label}
        </div>

        <div
          style={{
            marginTop: ctx.style.spacing.gapPx,
            fontFamily: ctx.style.typography.headingFontFamily,
            fontWeight: ctx.style.typography.headingWeight,
            fontSize: ctx.style.typography.typeScale.statPx,
            color: ctx.accentColor,
            lineHeight: 1.0,
          }}
        >
          {props.value}
          {props.unit ? (
            <span
              style={{
                fontSize: Math.round(ctx.style.typography.typeScale.statPx * 0.36),
                color: ctx.style.colors.textPrimary,
                marginLeft: 12,
              }}
            >
              {props.unit}
            </span>
          ) : null}
        </div>

        {props.delta ? (
          <div
            style={{
              display: "inline-block",
              marginTop: ctx.style.spacing.gapPx,
              padding: "8px 20px",
              borderRadius: 999,
              backgroundColor: `${ctx.style.colors.success}22`,
              color: ctx.style.colors.success,
              fontWeight: 700,
              fontSize: Math.round(ctx.style.typography.typeScale.bodyPx * 0.8),
            }}
          >
            {props.delta}
          </div>
        ) : null}

        {props.caption ? (
          <p
            style={{
              marginTop: ctx.style.spacing.gapPx,
              marginBottom: 0,
              fontSize: ctx.style.typography.typeScale.bodyPx,
              color: ctx.style.colors.textSecondary,
              lineHeight: 1.38,
            }}
          >
            {props.caption}
          </p>
        ) : null}
      </div>
    </SceneCanvas>
  );
};
