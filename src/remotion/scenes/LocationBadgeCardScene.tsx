import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface LocationBadgeCardProps {
  placeName: string;
  regionLabel?: string;
  coordinatesLabel?: string;
  calloutText?: string;
  pins?: Array<{ label: string; xPct: number; yPct: number }>;
}

export const LocationBadgeCardScene: React.FC<{
  props: LocationBadgeCardProps;
  ctx: SceneVisualContext;
}> = ({ props, ctx }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const anim = spring({
    frame,
    fps,
    config: { damping: ctx.style.motion.springDamping, stiffness: 120 },
  });

  const pins =
    props.pins && props.pins.length > 0
      ? props.pins
      : [{ label: props.placeName, xPct: 50, yPct: 48 }];

  return (
    <SceneCanvas ctx={ctx} justifyContent="center">
      <div
        style={{
          position: "relative",
          padding: ctx.style.spacing.paddingPx,
          borderRadius: ctx.style.spacing.borderRadiusPx,
          backgroundColor: ctx.style.colors.surface,
          border: `${ctx.style.infographic.strokeWidthPx}px solid ${ctx.accentColor}`,
          display: "flex",
          flexDirection: "column",
          gap: 18,
        }}
      >
        <div
          style={{
            position: "relative",
            width: "100%",
            height: 280,
            borderRadius: Math.round(ctx.style.spacing.borderRadiusPx * 0.7),
            backgroundColor: ctx.style.colors.background,
            overflow: "hidden",
            border: `1px solid ${ctx.style.colors.surfaceElevated}`,
          }}
        >
          <svg viewBox="0 0 600 280" style={{ width: "100%", height: "100%", opacity: 0.45 }}>
            {[60, 120, 180, 240, 300, 360, 420, 480, 540].map((x) => (
              <line key={`vx-${x}`} x1={x} y1={0} x2={x} y2={280} stroke={ctx.style.colors.surfaceElevated} strokeWidth={1.5} />
            ))}
            {[56, 112, 168, 224].map((y) => (
              <line key={`hy-${y}`} x1={0} y1={y} x2={600} y2={y} stroke={ctx.style.colors.surfaceElevated} strokeWidth={1.5} />
            ))}
          </svg>

          {pins.map((pin, idx) => {
            const x = (pin.xPct / 100) * 100;
            const y = (pin.yPct / 100) * 100;
            return (
              <div
                key={idx}
                style={{
                  position: "absolute",
                  left: `${x}%`,
                  top: `${y}%`,
                  transform: `translate(-50%, -50%) scale(${(0.75 + 0.25 * anim).toFixed(3)})`,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                }}
              >
                <div
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: "50%",
                    backgroundColor: ctx.accentColor,
                    border: `4px solid ${ctx.style.colors.textPrimary}`,
                    boxShadow: `0 0 0 8px ${ctx.accentColor}33`,
                  }}
                />
                <span
                  style={{
                    marginTop: 6,
                    padding: "4px 10px",
                    borderRadius: 8,
                    backgroundColor: ctx.style.colors.surfaceElevated,
                    color: ctx.style.colors.textPrimary,
                    fontSize: 20,
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                  }}
                >
                  {pin.label}
                </span>
              </div>
            );
          })}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {props.regionLabel ? (
            <span
              style={{
                fontFamily: ctx.style.typography.bodyFontFamily,
                fontSize: 24,
                fontWeight: 700,
                color: ctx.accentColor,
                textTransform: "uppercase",
                letterSpacing: "0.06em",
              }}
            >
              {props.regionLabel}
            </span>
          ) : null}
          <div
            style={{
              fontFamily: ctx.style.typography.headingFontFamily,
              fontWeight: ctx.style.typography.headingWeight,
              fontSize: ctx.style.typography.typeScale.titlePx,
              color: ctx.style.colors.textPrimary,
            }}
          >
            {props.placeName}
          </div>
          {props.coordinatesLabel ? (
            <div style={{ color: ctx.style.colors.textSecondary, fontSize: 22, fontFamily: "monospace" }}>
              {props.coordinatesLabel}
            </div>
          ) : null}
          {props.calloutText ? (
            <div
              style={{
                marginTop: 6,
                fontFamily: ctx.style.typography.bodyFontFamily,
                fontSize: ctx.style.typography.typeScale.bodyPx,
                color: ctx.style.colors.textSecondary,
              }}
            >
              {props.calloutText}
            </div>
          ) : null}
        </div>
      </div>
    </SceneCanvas>
  );
};
