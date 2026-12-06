import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface TextEmphasisCardProps {
  statement: string;
  supportingLine?: string;
  tone?: "neutral" | "accent" | "warning" | "success";
}

export const TextEmphasisCardScene: React.FC<{
  props: TextEmphasisCardProps;
  ctx: SceneVisualContext;
}> = ({ props, ctx }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({
    frame,
    fps,
    config: { damping: ctx.style.motion.springDamping, stiffness: 155 },
    durationInFrames: 16,
  });

  const toneColor =
    props.tone === "success"
      ? ctx.style.colors.success
      : props.tone === "warning"
        ? ctx.style.colors.danger
        : props.tone === "accent"
          ? ctx.accentColor
          : ctx.style.colors.surfaceElevated;

  return (
    <SceneCanvas ctx={ctx} justifyContent="center">
      <div
        style={{
          backgroundColor: ctx.style.colors.surface,
          borderRadius: ctx.style.spacing.borderRadiusPx,
          padding: ctx.style.spacing.paddingPx * 1.15,
          border: `${ctx.style.infographic.strokeWidthPx}px solid ${toneColor}`,
          opacity: 0.85 + 0.15 * enter,
          transform: `translateY(${(1 - enter) * 20}px)`,
        }}
      >
        <div
          style={{
            fontFamily: ctx.style.typography.headingFontFamily,
            fontWeight: ctx.style.typography.headingWeight,
            fontSize: ctx.style.typography.typeScale.titlePx,
            lineHeight: 1.18,
            color: ctx.style.colors.textPrimary,
          }}
        >
          {props.statement}
        </div>
        {props.supportingLine ? (
          <div
            style={{
              marginTop: ctx.style.spacing.gapPx,
              fontSize: ctx.style.typography.typeScale.bodyPx,
              color: ctx.style.colors.textSecondary,
              lineHeight: 1.4,
            }}
          >
            {props.supportingLine}
          </div>
        ) : null}
      </div>
    </SceneCanvas>
  );
};
