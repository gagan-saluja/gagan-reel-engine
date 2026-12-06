import React from "react";
import { spring, useCurrentFrame, useVideoConfig } from "remotion";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface DataChartSceneProps {
  chartType: "bar" | "line" | "progress_ring";
  heading: string;
  unit?: string;
  points: Array<{ label: string; value: number; highlight?: boolean }>;
  caption?: string;
}

export const DataChartScene: React.FC<{
  props: DataChartSceneProps;
  ctx: SceneVisualContext;
}> = ({ props, ctx }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const progress = spring({
    frame,
    fps,
    config: { damping: ctx.style.motion.springDamping, stiffness: 100 },
  });

  const maxAbs = Math.max(
    1,
    ...props.points.map((p) => Math.abs(p.value))
  );

  return (
    <SceneCanvas ctx={ctx} justifyContent="center">
      <div
        style={{
          fontFamily: ctx.style.typography.headingFontFamily,
          fontWeight: ctx.style.typography.headingWeight,
          fontSize: ctx.style.typography.typeScale.titlePx,
          color: ctx.style.colors.textPrimary,
          marginBottom: ctx.style.spacing.gapPx,
          lineHeight: 1.15,
        }}
      >
        {props.heading}
      </div>

      {props.chartType === "bar" && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: Math.round(ctx.style.spacing.gapPx * 0.75),
            padding: ctx.style.spacing.paddingPx,
            borderRadius: ctx.style.spacing.borderRadiusPx,
            backgroundColor: ctx.style.colors.surface,
            border: `${ctx.style.infographic.strokeWidthPx}px solid ${ctx.style.colors.surfaceElevated}`,
          }}
        >
          {props.points.map((pt, idx) => {
            const itemProg = spring({
              frame: Math.max(0, frame - idx * 3),
              fps,
              config: { damping: ctx.style.motion.springDamping, stiffness: 110 },
            });
            const pct = Math.max(6, Math.round((Math.abs(pt.value) / maxAbs) * 100 * itemProg));
            const barColor = pt.highlight ? ctx.accentColor : ctx.style.colors.accentSecondary;

            return (
              <div key={`${pt.label}-${idx}`} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                  <span
                    style={{
                      fontFamily: ctx.style.typography.bodyFontFamily,
                      fontWeight: 700,
                      fontSize: Math.round(ctx.style.typography.typeScale.bodyPx * 0.85),
                      color: ctx.style.colors.textPrimary,
                    }}
                  >
                    {pt.label}
                  </span>
                  <span
                    style={{
                      fontFamily: ctx.style.typography.headingFontFamily,
                      fontWeight: ctx.style.typography.headingWeight,
                      fontSize: Math.round(ctx.style.typography.typeScale.bodyPx * 0.9),
                      color: barColor,
                    }}
                  >
                    {pt.value}
                    {props.unit ? ` ${props.unit}` : ""}
                  </span>
                </div>
                <div
                  style={{
                    width: "100%",
                    height: 22,
                    borderRadius: 12,
                    backgroundColor: ctx.style.colors.surfaceElevated,
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      width: `${pct}%`,
                      height: "100%",
                      borderRadius: 12,
                      backgroundColor: barColor,
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {props.chartType === "line" && (
        <div
          style={{
            padding: ctx.style.spacing.paddingPx,
            borderRadius: ctx.style.spacing.borderRadiusPx,
            backgroundColor: ctx.style.colors.surface,
            border: `${ctx.style.infographic.strokeWidthPx}px solid ${ctx.style.colors.surfaceElevated}`,
          }}
        >
          <svg viewBox="0 0 600 280" style={{ width: "100%", height: "auto" }}>
            {(() => {
              const pts = props.points.map((p, i) => {
                const x = 40 + (i / Math.max(1, props.points.length - 1)) * 520;
                const normY = 1 - Math.abs(p.value) / maxAbs;
                const y = 30 + normY * 180;
                return { x, y, ...p };
              });
              const pathD = pts
                .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
                .join(" ");
              return (
                <>
                  <path
                    d={pathD}
                    fill="none"
                    stroke={ctx.accentColor}
                    strokeWidth={6}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray="1200"
                    strokeDashoffset={Math.round(1200 * (1 - progress))}
                  />
                  {pts.map((p, i) => (
                    <g key={i} opacity={progress}>
                      <circle cx={p.x} cy={p.y} r={p.highlight ? 11 : 8} fill={ctx.style.colors.textPrimary} stroke={ctx.accentColor} strokeWidth={4} />
                      <text x={p.x} y={258} textAnchor="middle" fill={ctx.style.colors.textSecondary} fontSize={20} fontWeight={600}>
                        {p.label.slice(0, 12)}
                      </text>
                    </g>
                  ))}
                </>
              );
            })()}
          </svg>
        </div>
      )}

      {props.chartType === "progress_ring" && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-around",
            flexWrap: "wrap",
            gap: ctx.style.spacing.gapPx,
            padding: ctx.style.spacing.paddingPx,
            borderRadius: ctx.style.spacing.borderRadiusPx,
            backgroundColor: ctx.style.colors.surface,
            border: `${ctx.style.infographic.strokeWidthPx}px solid ${ctx.style.colors.surfaceElevated}`,
          }}
        >
          {props.points.slice(0, 4).map((pt, idx) => {
            const pct = Math.min(100, Math.max(0, Math.abs(pt.value)));
            const radius = 56;
            const circumference = 2 * Math.PI * radius;
            const offset = circumference * (1 - (pct / 100) * progress);
            return (
              <div key={idx} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
                <svg width={144} height={144} viewBox="0 0 144 144">
                  <circle cx={72} cy={72} r={radius} fill="none" stroke={ctx.style.colors.surfaceElevated} strokeWidth={14} />
                  <circle
                    cx={72}
                    cy={72}
                    r={radius}
                    fill="none"
                    stroke={pt.highlight ? ctx.accentColor : ctx.style.colors.accentSecondary}
                    strokeWidth={14}
                    strokeLinecap="round"
                    strokeDasharray={circumference}
                    strokeDashoffset={offset}
                    transform="rotate(-90 72 72)"
                  />
                  <text x={72} y={78} textAnchor="middle" fill={ctx.style.colors.textPrimary} fontSize={26} fontWeight={800}>
                    {pt.value}
                    {props.unit ?? ""}
                  </text>
                </svg>
                <span style={{ color: ctx.style.colors.textSecondary, fontSize: 22, fontWeight: 700 }}>
                  {pt.label}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {props.caption ? (
        <div
          style={{
            marginTop: Math.round(ctx.style.spacing.gapPx * 0.8),
            fontFamily: ctx.style.typography.bodyFontFamily,
            fontSize: Math.round(ctx.style.typography.typeScale.bodyPx * 0.85),
            color: ctx.style.colors.textSecondary,
          }}
        >
          {props.caption}
        </div>
      ) : null}
    </SceneCanvas>
  );
};
