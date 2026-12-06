import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface NarrationCaptionCardProps {
  title: string;
  body?: string;
  badge?: string;
  highlightPhrase?: string;
}

export const NarrationCaptionCardScene: React.FC<{
  props: NarrationCaptionCardProps;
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

  return (
    <SceneCanvas ctx={ctx} justifyContent="center">
      <div
        style={{
          backgroundColor: ctx.style.colors.surface,
          borderRadius: ctx.style.spacing.borderRadiusPx,
          padding: ctx.style.spacing.paddingPx,
          border:
            ctx.style.infographic.cardElevation === "bordered"
              ? `${ctx.style.infographic.strokeWidthPx}px solid ${ctx.style.colors.surfaceElevated}`
              : undefined,
          boxShadow:
            ctx.style.infographic.cardElevation === "elevated"
              ? "0 20px 50px rgba(0,0,0,0.22)"
              : undefined,
          opacity: 0.85 + 0.15 * enter,
          transform: `translateY(${(1 - enter) * 24}px)`,
        }}
      >
        {props.badge ? (
          <div
            style={{
              display: "inline-block",
              backgroundColor: `${ctx.accentColor}22`,
              color: ctx.accentColor,
              borderRadius: ctx.style.infographic.badgeStyle === "pill" ? 999 : 8,
              padding: "8px 18px",
              fontSize: Math.max(20, Math.round(ctx.style.typography.typeScale.bodyPx * 0.65)),
              fontWeight: 700,
              marginBottom: ctx.style.spacing.gapPx,
            }}
          >
            {props.badge}
          </div>
        ) : null}

        <h2
          style={{
            margin: 0,
            fontFamily: ctx.style.typography.headingFontFamily,
            fontWeight: ctx.style.typography.headingWeight,
            fontSize: ctx.style.typography.typeScale.titlePx,
            lineHeight: 1.12,
          }}
        >
          {props.title}
        </h2>

        {props.body ? (
          <p
            style={{
              marginTop: ctx.style.spacing.gapPx,
              marginBottom: 0,
              fontSize: ctx.style.typography.typeScale.bodyPx,
              color: ctx.style.colors.textSecondary,
              lineHeight: 1.42,
            }}
          >
            {props.body}
          </p>
        ) : null}

        {props.highlightPhrase ? (
          <div
            style={{
              marginTop: ctx.style.spacing.gapPx,
              padding: "12px 18px",
              borderLeft: `6px solid ${ctx.accentColor}`,
              backgroundColor: ctx.style.colors.surfaceElevated,
              borderRadius: 10,
              fontSize: Math.round(ctx.style.typography.typeScale.bodyPx * 0.92),
              fontWeight: 700,
              color: ctx.accentColor,
            }}
          >
            {props.highlightPhrase}
          </div>
        ) : null}
      </div>
    </SceneCanvas>
  );
};
