import React from "react";
import { AbsoluteFill, Freeze, Img, OffthreadVideo, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import type { ImageMotionPreset, SubjectTrackKeyframe } from "../../contracts/index.js";
import type { StagedVisualAssetRef } from "../types";
import { computeMediaFramingStyle } from "./MotionPrimitives";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface MediaAssetShowcaseProps {
  assetId: string;
  overlayTitle?: string;
  caption?: string;
  fitMode?: "cover" | "contain";
  muted?: boolean;
  objectPositionXPct?: number;
  objectPositionYPct?: number;
  imageMotion?: ImageMotionPreset;
  rotationDeg?: number;
  subjectKeyframes?: SubjectTrackKeyframe[];
}

export const MediaAssetShowcaseScene: React.FC<{
  props: MediaAssetShowcaseProps;
  ctx: SceneVisualContext;
  assetSrcMap: Record<string, StagedVisualAssetRef>;
}> = ({ props, ctx, assetSrcMap }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const asset = assetSrcMap[props.assetId];
  if (!asset) {
    throw new Error(`Missing staged visual asset '${props.assetId}' in Remotion inputProps.`);
  }

  const fit = props.fitMode ?? "contain";
  const src = staticFile(asset.stagedRelPath);
  const mediaStyle = computeMediaFramingStyle({
    frame,
    fps,
    durationInFrames,
    fitMode: fit,
    imageMotion: props.imageMotion,
    objectPositionXPct: props.objectPositionXPct,
    objectPositionYPct: props.objectPositionYPct,
    rotationDeg: props.rotationDeg,
    subjectKeyframes: props.subjectKeyframes,
  });

  const renderMediaContent = () => {
    if (asset.mediaKind !== "video") {
      return <Img src={src} style={mediaStyle} />;
    }

    const videoEl = (
      <OffthreadVideo
        src={src}
        muted
        volume={0}
        style={mediaStyle}
      />
    );

    if (asset.durationMs !== null && asset.durationMs > 0) {
      const sourceFrames = Math.max(1, Math.floor((asset.durationMs * fps) / 1000));
      const holdFrame = sourceFrames >= 2 ? sourceFrames - 2 : 0;
      if (frame >= holdFrame) {
        return <Freeze frame={holdFrame}>{videoEl}</Freeze>;
      }
    }

    return videoEl;
  };

  return (
    <SceneCanvas ctx={ctx} justifyContent="space-between">
      {props.overlayTitle ? (
        <div
          style={{
            fontFamily: ctx.style.typography.headingFontFamily,
            fontWeight: ctx.style.typography.headingWeight,
            fontSize: Math.round(ctx.style.typography.typeScale.titlePx * 0.85),
            color: ctx.style.colors.textPrimary,
            marginBottom: ctx.style.spacing.gapPx,
            zIndex: 2,
          }}
        >
          {props.overlayTitle}
        </div>
      ) : (
        <div />
      )}

      <div
        style={{
          position: "relative",
          flex: 1,
          width: "100%",
          minHeight: 320,
          borderRadius: ctx.style.spacing.borderRadiusPx,
          overflow: "hidden",
          containerType: "size",
          backgroundColor: ctx.style.colors.surface,
          border: `${ctx.style.infographic.strokeWidthPx}px solid ${ctx.style.colors.surfaceElevated}`,
        }}
      >
        <AbsoluteFill style={{ overflow: "hidden" }}>{renderMediaContent()}</AbsoluteFill>
      </div>

      {props.caption ? (
        <div
          style={{
            marginTop: ctx.style.spacing.gapPx,
            fontSize: Math.round(ctx.style.typography.typeScale.bodyPx * 0.88),
            color: ctx.style.colors.textSecondary,
            lineHeight: 1.35,
          }}
        >
          {props.caption}
        </div>
      ) : (
        <div />
      )}
    </SceneCanvas>
  );
};
