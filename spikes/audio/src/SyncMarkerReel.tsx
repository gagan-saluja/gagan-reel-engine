import React from "react";
import {
  AbsoluteFill,
  Audio,
  Sequence,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { TransitionSeries, linearTiming } from "@remotion/transitions";
import { slide } from "@remotion/transitions/slide";

export const MARKER_FRAMES = [15, 135, 168, 198, 330] as const;

export interface SyncMarkerProps {
  enableRemotionAudio?: boolean;
}

const ScenePanel: React.FC<{ label: string; bg: string; accent: string }> = ({
  label,
  bg,
  accent,
}) => {
  const frame = useCurrentFrame();
  return (
    <AbsoluteFill
      style={{
        background: bg,
        justifyContent: "center",
        alignItems: "center",
        fontFamily: "sans-serif",
        color: "#F8FAFC",
      }}
    >
      <div
        style={{
          padding: "28px 48px",
          borderRadius: 24,
          border: `3px solid ${accent}`,
          background: "rgba(15, 23, 42, 0.85)",
          textAlign: "center",
        }}
      >
        <div style={{ fontSize: 32, fontWeight: 700, color: accent }}>{label}</div>
        <div style={{ fontSize: 54, fontWeight: 800, marginTop: 12 }}>
          Local Frame {frame}
        </div>
      </div>
    </AbsoluteFill>
  );
};

export const SyncMarkerReel: React.FC<SyncMarkerProps> = ({
  enableRemotionAudio = false,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const isMarker = (MARKER_FRAMES as readonly number[]).includes(frame);

  return (
    <AbsoluteFill style={{ background: "#0A0E17" }}>
      <TransitionSeries>
        {/* 186 + 186 - 12 overlap = 360 frames (12.0s @ 30fps). Transition occurs on global frames 174..186 */}
        <TransitionSeries.Sequence durationInFrames={186}>
          <ScenePanel label="SCENE A (PRE-TRANSITION)" bg="#0A0E17" accent="#38BDF8" />
        </TransitionSeries.Sequence>
        <TransitionSeries.Transition
          presentation={slide({ direction: "from-right" })}
          timing={linearTiming({ durationInFrames: 12 })}
        />
        <TransitionSeries.Sequence durationInFrames={186}>
          <ScenePanel label="SCENE B (POST-TRANSITION)" bg="#0F172A" accent="#34D399" />
        </TransitionSeries.Sequence>
      </TransitionSeries>

      {/* High-contrast full-frame visual flash strictly on MARKER_FRAMES */}
      {isMarker && (
        <AbsoluteFill
          style={{
            background: "#FFFFFF",
            justifyContent: "center",
            alignItems: "center",
            color: "#000000",
            fontFamily: "sans-serif",
          }}
        >
          <div style={{ fontSize: 78, fontWeight: 900 }}>SYNC FLASH</div>
          <div style={{ fontSize: 52, fontWeight: 700, marginTop: 18 }}>
            FRAME {frame} ({(frame / fps).toFixed(3)}s)
          </div>
        </AbsoluteFill>
      )}

      {enableRemotionAudio && (
        <>
          {/* Music bed with frame-based ducking & fade */}
          <Audio
            src={staticFile("music-bed.mp3")}
            volume={(f) => {
              const t = f / fps;
              if (t < 0.4) return (t / 0.4) * 0.18;
              if (t > 11.1) return Math.max(0, ((12.0 - t) / 0.9) * 0.18);
              // Duck during VO-1 (0.5..4.0s) and VO-2 (6.0..9.0s)
              if ((t >= 0.5 && t <= 4.0) || (t >= 6.0 && t <= 9.0)) return 0.05;
              return 0.18;
            }}
          />
          {/* Trimmed VO-1 starting at frame 15 (0.500s) */}
          <Sequence from={15} durationInFrames={105}>
            <Audio src={staticFile("vo-1.wav")} startFrom={8} volume={0.95} />
          </Sequence>
          {/* VO-2 starting at frame 180 (6.000s) */}
          <Sequence from={180} durationInFrames={90}>
            <Audio src={staticFile("vo-2.wav")} volume={0.95} />
          </Sequence>
          {/* SFX cues */}
          <Sequence from={15} durationInFrames={8}>
            <Audio src={staticFile("sfx-1-pop.wav")} volume={0.35} />
          </Sequence>
          <Sequence from={167} durationInFrames={14}>
            <Audio src={staticFile("sfx-2-riser.wav")} volume={0.35} />
          </Sequence>
          <Sequence from={180} durationInFrames={12}>
            <Audio src={staticFile("sfx-3-impact.wav")} volume={0.4} />
          </Sequence>
          {/* 1kHz sync marker transients scheduled at exact MARKER_FRAMES */}
          {MARKER_FRAMES.map((mf) => (
            <Sequence key={mf} from={mf} durationInFrames={3}>
              <Audio src={staticFile("sync-beep-1khz.wav")} volume={0.95} />
            </Sequence>
          ))}
        </>
      )}
    </AbsoluteFill>
  );
};
