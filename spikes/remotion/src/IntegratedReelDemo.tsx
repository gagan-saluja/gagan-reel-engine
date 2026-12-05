import React, { useEffect } from "react";
import {
  AbsoluteFill,
  Audio,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { TransitionSeries, linearTiming } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { slide } from "@remotion/transitions/slide";
import { ensureSpikeFontsLoaded, FONT_FAMILY } from "./fonts";

export interface IntegratedDemoProps {
  audioSrc?: string;
}

const BG = "#090D16";
const CARD = "#131B2E";
const ACCENT = "#F59E0B";
const TEAL = "#2DD4BF";
const INK = "#F8FAFC";
const MUTED = "#94A3B8";

const HookScene: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const rise = spring({ frame, fps, config: { damping: 16, stiffness: 160 }, durationInFrames: 20 });
  const sub = spring({ frame: frame - 14, fps, config: { damping: 18, stiffness: 150 }, durationInFrames: 20 });

  return (
    <AbsoluteFill
      style={{
        background: `radial-gradient(circle at 50% 25%, #1E293B 0%, ${BG} 72%)`,
        fontFamily: FONT_FAMILY,
        color: INK,
        padding: "180px 76px",
        justifyContent: "center",
      }}
    >
      <div
        style={{
          fontSize: 28,
          fontWeight: 700,
          letterSpacing: "0.14em",
          color: ACCENT,
          textTransform: "uppercase",
          opacity: rise,
          transform: `translateY(${(1 - rise) * 20}px)`,
        }}
      >
        Local-First Reel Production
      </div>
      <h1
        style={{
          marginTop: 28,
          fontSize: 102,
          fontWeight: 800,
          lineHeight: 1.03,
          letterSpacing: "-0.03em",
          opacity: rise,
          transform: `translateY(${(1 - rise) * 30}px)`,
        }}
      >
        3 Pillars of
        <br />
        <span style={{ color: TEAL }}>Automated</span>
        <br />
        Video Code
      </h1>
      <p
        style={{
          marginTop: 42,
          fontSize: 38,
          lineHeight: 1.4,
          fontWeight: 400,
          color: MUTED,
          opacity: sub,
          transform: `translateY(${(1 - sub) * 22}px)`,
        }}
      >
        Predictable builds, verified assets, and mastered vertical output on Windows.
      </p>
    </AbsoluteFill>
  );
};

const PointsAndDataScene: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const points = [
    { num: "01", title: "Integer-Frame Timeline", detail: "Zero floating-point cut drift at 30 fps", pct: 100, color: TEAL },
    { num: "02", title: "Bundled Typography", detail: "Self-contained WOFF2 fonts across OS targets", pct: 95, color: ACCENT },
    { num: "03", title: "Broadcast Audio Master", detail: "FFmpeg loudnorm verified at -14 LUFS", pct: 99, color: "#60A5FA" },
  ];

  const statNumber = Math.round(
    interpolate(frame, [10, 75], [0, 1080], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
      easing: (t) => 1 - Math.pow(1 - t, 3),
    })
  );

  return (
    <AbsoluteFill
      style={{
        background: `linear-gradient(180deg, #0D1424 0%, ${BG} 100%)`,
        fontFamily: FONT_FAMILY,
        color: INK,
        padding: "130px 68px",
        justifyContent: "space-between",
      }}
    >
      <div>
        <div style={{ fontSize: 30, fontWeight: 700, color: ACCENT, letterSpacing: "0.08em" }}>
          ARCHITECTURE SNAPSHOT
        </div>
        <div style={{ fontSize: 74, fontWeight: 800, marginTop: 12, letterSpacing: "-0.02em" }}>
          {statNumber}×1920 Vertical
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 32 }}>
        {points.map((pt, i) => {
          const enter = spring({
            frame: frame - (12 + i * 16),
            fps,
            config: { damping: 17, stiffness: 155 },
            durationInFrames: 22,
          });
          const bar = interpolate(frame, [20 + i * 16, 60 + i * 16], [0, pt.pct], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });
          return (
            <div
              key={pt.num}
              style={{
                background: CARD,
                borderRadius: 28,
                padding: "34px 36px",
                border: "1px solid rgba(148, 163, 184, 0.16)",
                opacity: enter,
                transform: `translateX(${(1 - enter) * 40}px)`,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 22 }}>
                <span style={{ fontSize: 40, fontWeight: 800, color: pt.color }}>{pt.num}</span>
                <div>
                  <div style={{ fontSize: 38, fontWeight: 700 }}>{pt.title}</div>
                  <div style={{ fontSize: 28, fontWeight: 400, color: MUTED, marginTop: 6 }}>{pt.detail}</div>
                </div>
              </div>
              <div
                style={{
                  marginTop: 22,
                  height: 12,
                  borderRadius: 999,
                  background: "rgba(255,255,255,0.08)",
                  overflow: "hidden",
                }}
              >
                <div style={{ width: `${bar}%`, height: "100%", borderRadius: 999, background: pt.color }} />
              </div>
            </div>
          );
        })}
      </div>

      <div style={{ fontSize: 28, color: MUTED, fontWeight: 600, textAlign: "center" }}>
        Remotion 4.0.501 · FFmpeg 9.0.2 · Node 24
      </div>
    </AbsoluteFill>
  );
};

const ClosingScene: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pop = spring({ frame, fps, config: { damping: 16, stiffness: 140 }, durationInFrames: 22 });

  return (
    <AbsoluteFill
      style={{
        background: `radial-gradient(circle at 50% 50%, #172554 0%, ${BG} 70%)`,
        fontFamily: FONT_FAMILY,
        color: INK,
        justifyContent: "center",
        alignItems: "center",
        padding: "0 80px",
        textAlign: "center",
      }}
    >
      <div
        style={{
          opacity: pop,
          transform: `scale(${0.92 + 0.08 * pop})`,
        }}
      >
        <div
          style={{
            display: "inline-block",
            padding: "14px 32px",
            borderRadius: 999,
            background: "rgba(45, 212, 191, 0.14)",
            border: "1px solid rgba(45, 212, 191, 0.4)",
            color: TEAL,
            fontSize: 30,
            fontWeight: 700,
            letterSpacing: "0.1em",
          }}
        >
          STAGE 0 VERIFIED
        </div>
        <div style={{ fontSize: 82, fontWeight: 800, marginTop: 38, letterSpacing: "-0.03em", lineHeight: 1.08 }}>
          Gagan Reel
          <br />
          Engine
        </div>
        <div style={{ fontSize: 32, fontWeight: 400, color: MUTED, marginTop: 24 }}>
          Neutral Baseline · Ready for Speech &amp; Timeline Spikes
        </div>
      </div>
    </AbsoluteFill>
  );
};

export const IntegratedReelDemo: React.FC<IntegratedDemoProps> = ({ audioSrc }) => {
  useEffect(() => {
    void ensureSpikeFontsLoaded();
  }, []);

  return (
    <AbsoluteFill style={{ background: BG }}>
      {audioSrc ? <Audio src={staticFile(audioSrc)} volume={0.85} /> : null}
      <TransitionSeries>
        {/* 110 + 195 + 115 - 15 - 15 = 390 frames (13.0s @ 30fps) */}
        <TransitionSeries.Sequence durationInFrames={110}>
          <HookScene />
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition
          presentation={slide({ direction: "from-right" })}
          timing={linearTiming({ durationInFrames: 15 })}
        />
        <TransitionSeries.Sequence durationInFrames={195}>
          <PointsAndDataScene />
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition
          presentation={fade()}
          timing={linearTiming({ durationInFrames: 15 })}
        />
        <TransitionSeries.Sequence durationInFrames={115}>
          <ClosingScene />
        </TransitionSeries.Sequence>
      </TransitionSeries>
    </AbsoluteFill>
  );
};
