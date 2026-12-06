import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";
import type { ReelCompositionInputProps, StylePackProp, TimelineCaptionProp } from "./types";

export const CaptionOverlay: React.FC<{
  captions: readonly TimelineCaptionProp[];
  style: StylePackProp;
  extended?: ReelCompositionInputProps["captionStyleExtended"];
}> = ({ captions, style, extended }) => {
  const frame = useCurrentFrame();

  const activeCue = captions.find(
    (cue) => frame >= cue.startFrame && frame < cue.endFrame
  );
  if (!activeCue) return null;

  const placementStyle: React.CSSProperties =
    style.captions.placement === "top_safe"
      ? { top: style.safeArea.topPx + 12, bottom: undefined }
      : style.captions.placement === "center"
        ? { top: "50%", transform: "translateY(-50%)" }
        : { bottom: Math.max(48, style.safeArea.bottomPx - 140) };

  const borderRadius = style.captions.pillBorderRadiusPx;
  const fontSize = style.typography.typeScale.captionPx;
  const animation = extended?.animation ?? "none";
  const cueAge = Math.max(0, frame - activeCue.startFrame);
  const boxAnimStyle: React.CSSProperties =
    animation === "slide_up"
      ? {
          transform: `translateY(${interpolate(cueAge, [0, 6], [14, 0], { extrapolateRight: "clamp" }).toFixed(1)}px)`,
          opacity: interpolate(cueAge, [0, 5], [0.3, 1], { extrapolateRight: "clamp" }),
        }
      : {};

  const outlinePx = extended?.textOutlinePx ?? 0;
  const outlineColor = extended?.textOutlineColor ?? "#000000";
  const emphasisSet = new Set(
    (extended?.emphasisKeywords ?? []).map((k) => k.trim().toLowerCase())
  );

  return (
    <AbsoluteFill style={{ pointerEvents: "none" }}>
      <div
        style={{
          position: "absolute",
          left: style.safeArea.leftPx,
          right: style.safeArea.rightPx,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 10,
          ...placementStyle,
        }}
      >
        {style.captions.showSpeakerLabel && activeCue.speakerLabel ? (
          <div
            style={{
              backgroundColor: style.colors.accent,
              color: style.colors.background,
              fontFamily: style.typography.headingFontFamily,
              fontWeight: 800,
              fontSize: Math.max(20, Math.round(fontSize * 0.56)),
              padding: "4px 14px",
              borderRadius: 999,
            }}
          >
            {activeCue.speakerLabel}
          </div>
        ) : null}

        <div
          style={{
            backgroundColor: style.colors.captionBg,
            color: style.colors.captionText,
            fontFamily: style.typography.captionFontFamily,
            fontWeight: style.typography.captionWeight,
            fontSize,
            lineHeight: 1.28,
            padding: "16px 26px",
            borderRadius,
            textAlign: "center",
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "center",
            gap: "10px 12px",
            maxWidth: "100%",
            boxShadow:
              extended?.boxShadowEnabled === false
                ? undefined
                : "0 12px 32px rgba(0,0,0,0.35)",
            WebkitTextStroke: outlinePx > 0 ? `${outlinePx}px ${outlineColor}` : undefined,
            ...boxAnimStyle,
          }}
        >
          {activeCue.words.length > 0 ? (
            activeCue.words.map((word) => {
              const isActive = frame >= word.startFrame && frame < word.endFrame;
              const isKaraokePast = animation === "karaoke_fill" && frame >= word.endFrame;
              const isKeyword = emphasisSet.has(word.normalized.toLowerCase());
              const wordStyle: React.CSSProperties =
                isActive && style.captions.highlightMode === "pill"
                  ? {
                      backgroundColor: style.colors.captionHighlightBg,
                      color: style.colors.captionHighlightText,
                      padding: "2px 10px",
                      borderRadius: Math.max(6, Math.round(borderRadius * 0.7)),
                      ...(animation === "pop_scale" ? { transform: "scale(1.08)" } : {}),
                    }
                  : isActive && style.captions.highlightMode === "underline"
                    ? {
                        color: style.colors.captionHighlightBg,
                        borderBottom: `4px solid ${style.colors.captionHighlightBg}`,
                        paddingBottom: 2,
                      }
                    : isActive || isKaraokePast
                      ? {
                          color: style.colors.captionHighlightBg,
                          transform: isActive ? "scale(1.06)" : undefined,
                        }
                      : isKeyword
                        ? {
                            color: style.colors.accentSecondary,
                            fontWeight: 900,
                          }
                        : {};

              return (
                <span
                  key={`${activeCue.cueId}-${word.wordIndex}`}
                  style={{ display: "inline-block", ...wordStyle }}
                >
                  {word.text}
                </span>
              );
            })
          ) : (
            <span>{activeCue.text}</span>
          )}
        </div>
      </div>
    </AbsoluteFill>
  );
};
