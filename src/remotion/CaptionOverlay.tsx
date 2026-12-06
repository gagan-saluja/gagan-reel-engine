import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import type { StylePackProp, TimelineCaptionProp } from "./types";

export const CaptionOverlay: React.FC<{
  captions: readonly TimelineCaptionProp[];
  style: StylePackProp;
}> = ({ captions, style }) => {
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

  return (
    <AbsoluteFill style={{ pointerEvents: "none" }}>
      <div
        style={{
          position: "absolute",
          left: style.safeArea.leftPx,
          right: style.safeArea.rightPx,
          display: "flex",
          justifyContent: "center",
          ...placementStyle,
        }}
      >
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
            boxShadow: "0 12px 32px rgba(0,0,0,0.35)",
          }}
        >
          {activeCue.words.length > 0 ? (
            activeCue.words.map((word) => {
              const isActive = frame >= word.startFrame && frame < word.endFrame;
              const wordStyle: React.CSSProperties =
                isActive && style.captions.highlightMode === "pill"
                  ? {
                      backgroundColor: style.colors.captionHighlightBg,
                      color: style.colors.captionHighlightText,
                      padding: "2px 10px",
                      borderRadius: Math.max(6, Math.round(borderRadius * 0.7)),
                    }
                  : isActive && style.captions.highlightMode === "underline"
                    ? {
                        color: style.colors.captionHighlightBg,
                        borderBottom: `4px solid ${style.colors.captionHighlightBg}`,
                        paddingBottom: 2,
                      }
                    : isActive
                      ? {
                          color: style.colors.captionHighlightBg,
                          transform: "scale(1.06)",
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
