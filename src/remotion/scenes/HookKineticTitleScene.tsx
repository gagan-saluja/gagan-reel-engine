import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface HookKineticTitleProps {
  headline: string;
  eyebrow?: string;
  subheadline?: string;
  emphasisWord?: string;
}

export const HookKineticTitleScene: React.FC<{
  props: HookKineticTitleProps;
  ctx: SceneVisualContext;
}> = ({ props, ctx }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({
    frame,
    fps,
    config: { damping: ctx.style.motion.springDamping, stiffness: 160 },
    durationInFrames: 18,
  });

  const renderHeadline = () => {
    if (!props.emphasisWord) return props.headline;
    const idx = props.headline.toLowerCase().indexOf(props.emphasisWord.toLowerCase());
    if (idx < 0) return props.headline;
    const before = props.headline.slice(0, idx);
    const match = props.headline.slice(idx, idx + props.emphasisWord.length);
    const after = props.headline.slice(idx + props.emphasisWord.length);
    return (
      <>
        {before}
        <span style={{ color: ctx.accentColor }}>{match}</span>
        {after}
      </>
    );
  };

  return (
    <SceneCanvas ctx={ctx} justifyContent="center">
      {props.eyebrow ? (
        <div
          style={{
            fontSize: Math.max(22, Math.round(ctx.style.typography.typeScale.bodyPx * 0.72)),
            fontWeight: 700,
            color: ctx.accentColor,
            letterSpacing: "0.12em",
            textTransform: "uppercase",
            marginBottom: ctx.style.spacing.gapPx,
            opacity: 0.85 + 0.15 * enter,
            transform: `translateY(${(1 - enter) * 18}px)`,
          }}
        >
          {props.eyebrow}
        </div>
      ) : null}

      <h1
        style={{
          margin: 0,
          fontFamily: ctx.style.typography.headingFontFamily,
          fontWeight: ctx.style.typography.headingWeight,
          fontSize: ctx.style.typography.typeScale.hookPx,
          lineHeight: 1.06,
          letterSpacing: "-0.025em",
          opacity: 0.85 + 0.15 * enter,
          transform: `translateY(${(1 - enter) * 28}px)`,
          textShadow:
            ctx.emphasisTreatment === "glow" ? `0 0 28px ${ctx.accentColor}44` : undefined,
        }}
      >
        {renderHeadline()}
      </h1>

      {props.subheadline ? (
        <p
          style={{
            marginTop: ctx.style.spacing.gapPx,
            marginBottom: 0,
            fontSize: ctx.style.typography.typeScale.bodyPx,
            fontWeight: ctx.style.typography.bodyWeight,
            color: ctx.style.colors.textSecondary,
            lineHeight: 1.38,
            opacity: 0.85 + 0.15 * enter,
          }}
        >
          {props.subheadline}
        </p>
      ) : null}
    </SceneCanvas>
  );
};
