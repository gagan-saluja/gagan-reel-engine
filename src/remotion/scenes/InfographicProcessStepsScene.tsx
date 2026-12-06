import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface InfographicProcessStepsProps {
  heading: string;
  steps: Array<{ label: string; detail?: string }>;
  activeStepIndex?: number;
}

export const InfographicProcessStepsScene: React.FC<{
  props: InfographicProcessStepsProps;
  ctx: SceneVisualContext;
}> = ({ props, ctx }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  return (
    <SceneCanvas ctx={ctx} justifyContent="flex-start">
      <h2
        style={{
          marginTop: 0,
          marginBottom: ctx.style.spacing.gapPx * 1.4,
          fontFamily: ctx.style.typography.headingFontFamily,
          fontWeight: ctx.style.typography.headingWeight,
          fontSize: ctx.style.typography.typeScale.titlePx,
          lineHeight: 1.12,
        }}
      >
        {props.heading}
      </h2>

      <div style={{ display: "flex", flexDirection: "column", gap: ctx.style.spacing.gapPx }}>
        {props.steps.map((step, i) => {
          const enter = spring({
            frame: frame - i * 6,
            fps,
            config: { damping: ctx.style.motion.springDamping, stiffness: 165 },
            durationInFrames: 18,
          });
          const isActive = props.activeStepIndex === i;

          return (
            <div
              key={`${i}-${step.label}`}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 20,
                backgroundColor: isActive ? ctx.style.colors.surfaceElevated : ctx.style.colors.surface,
                border: `${ctx.style.infographic.strokeWidthPx}px solid ${
                  isActive ? ctx.accentColor : ctx.style.colors.surfaceElevated
                }`,
                borderRadius: ctx.style.spacing.borderRadiusPx,
                padding: Math.max(20, Math.round(ctx.style.spacing.paddingPx * 0.65)),
                opacity: i === 0 ? 0.85 + 0.15 * enter : enter,
                transform: `translateX(${(1 - enter) * 28}px)`,
              }}
            >
              <div
                style={{
                  minWidth: 52,
                  height: 52,
                  borderRadius: ctx.style.infographic.badgeStyle === "pill" ? 999 : 12,
                  backgroundColor: isActive ? ctx.accentColor : `${ctx.accentColor}26`,
                  color: isActive ? ctx.style.colors.background : ctx.accentColor,
                  fontWeight: 800,
                  fontSize: 26,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {String(i + 1).padStart(2, "0")}
              </div>
              <div style={{ flex: 1 }}>
                <div
                  style={{
                    fontFamily: ctx.style.typography.headingFontFamily,
                    fontWeight: 700,
                    fontSize: ctx.style.typography.typeScale.bodyPx,
                    lineHeight: 1.2,
                  }}
                >
                  {step.label}
                </div>
                {step.detail ? (
                  <div
                    style={{
                      marginTop: 6,
                      fontSize: Math.max(20, Math.round(ctx.style.typography.typeScale.bodyPx * 0.75)),
                      color: ctx.style.colors.textSecondary,
                      lineHeight: 1.35,
                    }}
                  >
                    {step.detail}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </SceneCanvas>
  );
};
