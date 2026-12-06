import React, { useEffect, useState } from "react";
import { AbsoluteFill, Sequence } from "remotion";
import { CaptionOverlay } from "./CaptionOverlay";
import { acquireFontDelayRenderHandle, loadStagedFontsBlocking } from "./fonts-loader";
import { SceneTransitionWrapper } from "./scenes/SceneFrameLayout";
import { SceneRenderer } from "./scenes/SceneRouter";
import type { ReelCompositionInputProps } from "./types";

export const StageReelComposition: React.FC<ReelCompositionInputProps> = (props) => {
  const { video, scenes, captions, captionsEnabled, style, fonts, assetSrcMap } = props;
  const [fontHandle] = useState<number | null>(() => acquireFontDelayRenderHandle(fonts));

  useEffect(() => {
    void loadStagedFontsBlocking(fonts, fontHandle);
  }, [fonts, fontHandle]);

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
      {captionsEnabled && captions.length > 0 ? (
        <CaptionOverlay captions={captions} style={style} />
      ) : null}
    </AbsoluteFill>
  );
};
