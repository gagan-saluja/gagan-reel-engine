import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface CtaEndcardProps {
  headline: string;
  ctaText: string;
  handle?: string;
}

export const CtaEndcardScene: React.FC<{
  props: CtaEndcardProps;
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
    <SceneCanvas ctx={ctx} justifyContent="center" alignItems="center">
      <div
        style={{
          textAlign: "center",
          opacity: 0.85 + 0.15 * enter,
          transform: `scale(${0.92 + 0.08 * enter})`,
        }}
      >
        <h2
          style={{
            margin: 0,
            fontFamily: ctx.style.typography.headingFontFamily,
            fontWeight: ctx.style.typography.headingWeight,
            fontSize: ctx.style.typography.typeScale.hookPx * 0.9,
            lineHeight: 1.1,
          }}
        >
          {props.headline}
        </h2>

        <div
          style={{
            display: "inline-block",
            marginTop: ctx.style.spacing.gapPx * 1.4,
            backgroundColor: ctx.accentColor,
            color: ctx.style.colors.background,
            borderRadius: ctx.style.infographic.badgeStyle === "pill" ? 999 : ctx.style.spacing.borderRadiusPx,
            padding: "20px 44px",
            fontFamily: ctx.style.typography.headingFontFamily,
            fontWeight: 800,
            fontSize: Math.round(ctx.style.typography.typeScale.bodyPx * 1.08),
          }}
        >
          {props.ctaText}
        </div>

        {props.handle ? (
          <div
            style={{
              marginTop: ctx.style.spacing.gapPx,
              fontSize: ctx.style.typography.typeScale.bodyPx * 0.9,
              color: ctx.style.colors.textSecondary,
              fontWeight: 600,
            }}
          >
            {props.handle}
          </div>
        ) : null}
      </div>
    </SceneCanvas>
  );
};
