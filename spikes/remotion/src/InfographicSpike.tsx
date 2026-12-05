import React, { useEffect } from "react";
import {
  AbsoluteFill,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { TransitionSeries, linearTiming } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { slide } from "@remotion/transitions/slide";
import { ensureSpikeFontsLoaded, FONT_FAMILY } from "./fonts";

const BG = "#0B0F17";
const SURFACE = "#151C2C";
const ACCENT = "#38BDF8";
const ACCENT_ALT = "#34D399";
const INK = "#F8FAFC";
const MUTED = "#94A3B8";

const HeadlineSlide: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const badgeIn = spring({ frame, fps, config: { damping: 16, stiffness: 180 }, durationInFrames: 18 });
  const titleIn = spring({ frame: frame - 8, fps, config: { damping: 16, stiffness: 140 }, durationInFrames: 22 });
  const barWidth = interpolate(frame, [24, 65], [0, 760], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const counterVal = Math.round(
    interpolate(frame, [28, 95], [0, 312], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
      easing: (t) => 1 - Math.pow(1 - t, 3),
    })
  );

  return (
    <AbsoluteFill
      style={{
        background: `radial-gradient(circle at 50% 20%, #1E293B 0%, ${BG} 70%)`,
        fontFamily: FONT_FAMILY,
        color: INK,
        padding: "160px 72px",
        justifyContent: "space-between",
      }}
    >
      <div>
        <div
          style={{
            display: "inline-block",
            padding: "12px 24px",
            borderRadius: 999,
            background: "rgba(56, 189, 248, 0.14)",
            border: "1px solid rgba(56, 189, 248, 0.35)",
            color: ACCENT,
            fontSize: 28,
            fontWeight: 700,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            opacity: badgeIn,
            transform: `translateY(${(1 - badgeIn) * 20}px)`,
          }}
        >
          Stage 0 · Feasibility Spike
        </div>

        <h1
          style={{
            marginTop: 42,
            fontSize: 94,
            lineHeight: 1.04,
            fontWeight: 800,
            letterSpacing: "-0.03em",
            opacity: titleIn,
            transform: `translateY(${(1 - titleIn) * 32}px)`,
          }}
        >
          Deterministic
          <br />
          <span style={{ color: ACCENT }}>Frame-Exact</span>
          <br />
          Infographics
        </h1>

        <div
          style={{
            marginTop: 36,
            height: 8,
            width: barWidth,
            borderRadius: 999,
            background: `linear-gradient(90deg, ${ACCENT}, ${ACCENT_ALT})`,
          }}
        />
      </div>

      <div
        style={{
          background: SURFACE,
          borderRadius: 32,
          padding: "48px 44px",
          border: "1px solid rgba(148, 163, 184, 0.18)",
          boxShadow: "0 24px 64px rgba(0, 0, 0, 0.45)",
        }}
      >
        <div style={{ fontSize: 30, fontWeight: 600, color: MUTED, letterSpacing: "0.04em" }}>
          RENDER THROUGHPUT TARGET
        </div>
        <div style={{ fontSize: 132, fontWeight: 800, color: ACCENT_ALT, lineHeight: 1.05, marginTop: 12 }}>
          +{counterVal}%
        </div>
        <div style={{ fontSize: 32, fontWeight: 400, color: INK, marginTop: 14 }}>
          Consistent 30 fps frame cadence across local builds
        </div>
      </div>
    </AbsoluteFill>
  );
};

const MetricsSlide: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const metrics = [
    { label: "Frame Accuracy", target: 100, suffix: "%", color: ACCENT },
    { label: "LUFS Compliance", target: 98, suffix: "%", color: ACCENT_ALT },
    { label: "Asset Integrity", target: 100, suffix: "%", color: "#A78BFA" },
  ];

  return (
    <AbsoluteFill
      style={{
        background: `linear-gradient(180deg, #0F172A 0%, ${BG} 100%)`,
        fontFamily: FONT_FAMILY,
        color: INK,
        padding: "170px 72px",
        justifyContent: "center",
        gap: 44,
      }}
    >
      <div style={{ fontSize: 64, fontWeight: 800, letterSpacing: "-0.02em" }}>
        Pipeline Verification
      </div>
      {metrics.map((m, idx) => {
        const enter = spring({
          frame: frame - idx * 10,
          fps,
          config: { damping: 18, stiffness: 150 },
          durationInFrames: 20,
        });
        const pct = interpolate(frame, [10 + idx * 10, 55 + idx * 10], [0, m.target], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        });
        return (
          <div
            key={m.label}
            style={{
              background: SURFACE,
              borderRadius: 24,
              padding: "36px 38px",
              opacity: enter,
              transform: `translateY(${(1 - enter) * 28}px)`,
              border: "1px solid rgba(148, 163, 184, 0.16)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
              <span style={{ fontSize: 38, fontWeight: 700 }}>{m.label}</span>
              <span style={{ fontSize: 52, fontWeight: 800, color: m.color }}>
                {Math.round(pct)}
                {m.suffix}
              </span>
            </div>
            <div
              style={{
                marginTop: 22,
                height: 18,
                borderRadius: 999,
                background: "rgba(255,255,255,0.08)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${pct}%`,
                  height: "100%",
                  borderRadius: 999,
                  background: m.color,
                }}
              />
            </div>
          </div>
        );
      })}
    </AbsoluteFill>
  );
};

export const InfographicSpike: React.FC = () => {
  useEffect(() => {
    void ensureSpikeFontsLoaded();
  }, []);

  return (
    <AbsoluteFill style={{ background: BG }}>
      <TransitionSeries>
        {/* 180 frames (6s) + 195 frames (6.5s) - 15 frames overlap = 360 frames (12.0s @ 30fps) */}
        <TransitionSeries.Sequence durationInFrames={180}>
          <HeadlineSlide />
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition
          presentation={slide({ direction: "from-right" })}
          timing={linearTiming({ durationInFrames: 15 })}
        />
        <TransitionSeries.Sequence durationInFrames={195}>
          <MetricsSlide />
        </TransitionSeries.Sequence>
      </TransitionSeries>
      <TransitionSeries style={{ pointerEvents: "none" }}>
        <TransitionSeries.Sequence durationInFrames={360}>
          <div
            style={{
              position: "absolute",
              bottom: 70,
              left: 72,
              right: 72,
              display: "flex",
              justifyContent: "space-between",
              fontFamily: FONT_FAMILY,
              fontSize: 26,
              fontWeight: 600,
              color: MUTED,
            }}
          >
            <span>SPIKE-A · 1080×1920 @ 30FPS</span>
            <span>BUNDLED FONT</span>
          </div>
        </TransitionSeries.Sequence>
      </TransitionSeries>
    </AbsoluteFill>
  );
};
