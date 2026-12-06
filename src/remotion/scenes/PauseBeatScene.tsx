import React from "react";
import { interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface PauseBeatProps {
  label?: string;
  visualHold?: "ambient" | "minimal";
}

export const PauseBeatScene: React.FC<{
  props: PauseBeatProps;
  ctx: SceneVisualContext;
}> = ({ props, ctx }) => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const pulse =
    props.visualHold === "minimal"
      ? 1
      : 0.92 +
        0.08 *
          Math.sin(
            interpolate(frame, [0, Math.max(1, durationInFrames)], [0, Math.PI * 2], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            })
          );

  return (
    <SceneCanvas ctx={ctx} justifyContent="center" alignItems="center">
      <div
        style={{
          width: 240,
          height: 240,
          borderRadius: 999,
          border: `4px solid ${ctx.accentColor}66`,
          backgroundColor: `${ctx.accentColor}16`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          transform: `scale(${pulse})`,
          padding: 24,
          textAlign: "center",
          boxSizing: "border-box",
        }}
      >
        <div
          style={{
            fontSize: Math.max(22, Math.round(ctx.style.typography.typeScale.bodyPx * 0.78)),
            fontWeight: 700,
            color: ctx.accentColor,
          }}
        >
          {props.label || "·"}
        </div>
      </div>
    </SceneCanvas>
  );
};
