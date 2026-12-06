import React, { useEffect, useState } from "react";
import { AbsoluteFill, Img, Sequence, staticFile } from "remotion";
import { CaptionOverlay } from "./CaptionOverlay";
import { acquireFontDelayRenderHandle, loadStagedFontsBlocking } from "./fonts-loader";
import { SceneTransitionWrapper } from "./scenes/SceneFrameLayout";
import { SceneRenderer } from "./scenes/SceneRouter";
import type { ReelCompositionInputProps } from "./types";

export const StageReelComposition: React.FC<ReelCompositionInputProps> = (props) => {
  const {
    video,
    scenes,
    captions,
    captionsEnabled,
    style,
    fonts,
    assetSrcMap,
    brandOverlay,
    captionStyleExtended,
  } = props;
  const [fontHandle] = useState<number | null>(() => acquireFontDelayRenderHandle(fonts));

  useEffect(() => {
    void loadStagedFontsBlocking(fonts, fontHandle);
  }, [fonts, fontHandle]);

  const logoAsset = brandOverlay?.logoAssetId ? assetSrcMap[brandOverlay.logoAssetId] : null;
  const cornerStyle: React.CSSProperties | undefined = brandOverlay
    ? {
        position: "absolute",
        pointerEvents: "none",
        opacity: brandOverlay.opacity,
        ...(brandOverlay.corner.includes("top")
          ? { top: Math.max(24, Math.round(style.safeArea.topPx * 0.45)) }
          : { bottom: Math.max(24, Math.round(style.safeArea.bottomPx * 0.45)) }),
        ...(brandOverlay.corner.includes("left")
          ? { left: Math.max(24, style.safeArea.leftPx) }
          : { right: Math.max(24, style.safeArea.rightPx) }),
        display: "flex",
        alignItems: "center",
        gap: 10,
      }
    : undefined;

  return (
    <AbsoluteFill style={{ backgroundColor: video.backgroundColor || style.colors.background }}>
      {scenes.map((scene, idx) => {
        if (scene.durationFrames <= 0) {
          return null;
        }
        const prevScene = idx > 0 ? scenes[idx - 1] : null;
        const nextScene = idx < scenes.length - 1 ? scenes[idx + 1] : null;
        const hasOverlappingPredecessor = Boolean(prevScene && prevScene.endFrame > scene.startFrame);
        const hasOverlappingSuccessor = Boolean(nextScene && nextScene.startFrame < scene.endFrame);

        return (
          <Sequence
            key={scene.sceneId}
            from={scene.startFrame}
            durationInFrames={scene.durationFrames}
            name={`${scene.sceneType}:${scene.sceneId}`}
          >
            <SceneTransitionWrapper
              transitionIn={scene.transitionIn}
              transitionOut={scene.transitionOut}
              durationInFrames={scene.durationFrames}
              hasOverlappingPredecessor={hasOverlappingPredecessor}
              hasOverlappingSuccessor={hasOverlappingSuccessor}
            >
              <SceneRenderer scene={scene} style={style} assetSrcMap={assetSrcMap} />
            </SceneTransitionWrapper>
          </Sequence>
        );
      })}
      {brandOverlay && (logoAsset || brandOverlay.labelText) && cornerStyle ? (
        <div style={cornerStyle}>
          {logoAsset ? (
            <Img
              src={staticFile(logoAsset.stagedRelPath)}
              style={{
                width: brandOverlay.sizePx,
                height: brandOverlay.sizePx,
                objectFit: "contain",
                borderRadius: 10,
              }}
            />
          ) : null}
          {brandOverlay.labelText ? (
            <span
              style={{
                fontFamily: style.typography.headingFontFamily,
                fontWeight: 700,
                fontSize: 22,
                color: style.colors.textPrimary,
                backgroundColor: `${style.colors.surface}CC`,
                padding: "6px 12px",
                borderRadius: 999,
              }}
            >
              {brandOverlay.labelText}
            </span>
          ) : null}
        </div>
      ) : null}
      {captionsEnabled && captions.length > 0 ? (
        <CaptionOverlay
          captions={captions}
          style={style}
          extended={captionStyleExtended}
        />
      ) : null}
    </AbsoluteFill>
  );
};
