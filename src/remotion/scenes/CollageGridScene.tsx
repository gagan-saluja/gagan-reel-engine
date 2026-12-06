import React from "react";
import { Freeze, Img, OffthreadVideo, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import type { StagedVisualAssetRef } from "../types";
import { computeMediaFramingStyle } from "./MotionPrimitives";
import { SceneCanvas, type SceneVisualContext } from "./SceneFrameLayout";

export interface CollageGridTile {
  assetId: string;
  label?: string;
  fitMode?: "cover" | "contain";
  objectPositionXPct?: number;
  objectPositionYPct?: number;
  rotationDeg?: number;
}

export interface CollageGridSceneProps {
  layout: "2up_vertical" | "2up_horizontal" | "3up_grid" | "4up_grid";
  heading?: string;
  tiles: CollageGridTile[];
  caption?: string;
}

export const CollageGridScene: React.FC<{
  props: CollageGridSceneProps;
  ctx: SceneVisualContext;
  assetSrcMap: Record<string, StagedVisualAssetRef>;
}> = ({ props, ctx, assetSrcMap }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const gridStyle: React.CSSProperties =
    props.layout === "2up_vertical"
      ? { display: "grid", gridTemplateRows: "1fr 1fr", gridTemplateColumns: "1fr", gap: 16 }
      : props.layout === "2up_horizontal"
        ? { display: "grid", gridTemplateColumns: "1fr 1fr", gridTemplateRows: "1fr", gap: 16 }
        : props.layout === "3up_grid"
          ? { display: "grid", gridTemplateColumns: "1fr 1fr", gridTemplateRows: "1fr 1fr", gap: 16 }
          : { display: "grid", gridTemplateColumns: "1fr 1fr", gridTemplateRows: "1fr 1fr", gap: 16 };

  return (
    <SceneCanvas ctx={ctx} justifyContent="space-between">
      {props.heading ? (
        <div
          style={{
            fontFamily: ctx.style.typography.headingFontFamily,
            fontWeight: ctx.style.typography.headingWeight,
            fontSize: Math.round(ctx.style.typography.typeScale.titlePx * 0.85),
            color: ctx.style.colors.textPrimary,
            marginBottom: Math.round(ctx.style.spacing.gapPx * 0.7),
          }}
        >
          {props.heading}
        </div>
      ) : (
        <div />
      )}

      <div style={{ flex: 1, minHeight: 360, width: "100%", ...gridStyle }}>
        {props.tiles.map((tile, idx) => {
          const asset = assetSrcMap[tile.assetId];
          if (!asset) {
            throw new Error(`Missing staged collage asset '${tile.assetId}'.`);
          }
          const src = staticFile(asset.stagedRelPath);
          const mediaStyle = computeMediaFramingStyle({
            frame,
            fps,
            durationInFrames,
            fitMode: tile.fitMode ?? "cover",
            objectPositionXPct: tile.objectPositionXPct,
            objectPositionYPct: tile.objectPositionYPct,
            rotationDeg: tile.rotationDeg,
          });

          const spanFull = props.layout === "3up_grid" && idx === 0;

          const renderTileMedia = () => {
            if (asset.mediaKind !== "video") {
              return <Img src={src} style={mediaStyle} />;
            }
            const vid = <OffthreadVideo src={src} muted volume={0} style={mediaStyle} />;
            if (asset.durationMs !== null && asset.durationMs > 0) {
              const sourceFrames = Math.max(1, Math.floor((asset.durationMs * fps) / 1000));
              const holdFrame = sourceFrames >= 2 ? sourceFrames - 2 : 0;
              if (frame >= holdFrame) {
                return <Freeze frame={holdFrame}>{vid}</Freeze>;
              }
            }
            return vid;
          };

          return (
            <div
              key={`${tile.assetId}-${idx}`}
              style={{
                position: "relative",
                overflow: "hidden",
                containerType: "size",
                borderRadius: Math.round(ctx.style.spacing.borderRadiusPx * 0.75),
                backgroundColor: ctx.style.colors.surface,
                border: `${ctx.style.infographic.strokeWidthPx}px solid ${ctx.style.colors.surfaceElevated}`,
                ...(spanFull ? { gridColumn: "1 / span 2" } : {}),
              }}
            >
              {renderTileMedia()}
              {tile.label ? (
                <div
                  style={{
                    position: "absolute",
                    left: 12,
                    bottom: 12,
                    padding: "6px 14px",
                    borderRadius: 10,
                    backgroundColor: "rgba(15, 23, 42, 0.82)",
                    color: "#F8FAFC",
                    fontFamily: ctx.style.typography.bodyFontFamily,
                    fontSize: 24,
                    fontWeight: 700,
                  }}
                >
                  {tile.label}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {props.caption ? (
        <div
          style={{
            marginTop: Math.round(ctx.style.spacing.gapPx * 0.7),
            fontFamily: ctx.style.typography.bodyFontFamily,
            fontSize: Math.round(ctx.style.typography.typeScale.bodyPx * 0.82),
            color: ctx.style.colors.textSecondary,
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
