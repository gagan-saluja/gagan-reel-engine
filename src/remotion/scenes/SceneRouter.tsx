import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import type { MotionPresetId } from "../../contracts/index.js";
import type { StagedVisualAssetRef, StylePackProp, TimelineSceneProp } from "../types";
import { resolveSceneVisualContext } from "./SceneFrameLayout";
import { computeEntranceMotionStyle } from "./MotionPrimitives";
import { HookKineticTitleScene, type HookKineticTitleProps } from "./HookKineticTitleScene";
import { NarrationCaptionCardScene, type NarrationCaptionCardProps } from "./NarrationCaptionCardScene";
import { InfographicProcessStepsScene, type InfographicProcessStepsProps } from "./InfographicProcessStepsScene";
import { MetricHighlightScene, type MetricHighlightProps } from "./MetricHighlightScene";
import { DataStatComparisonScene, type DataStatComparisonProps } from "./DataStatComparisonScene";
import { MediaAssetShowcaseScene, type MediaAssetShowcaseProps } from "./MediaAssetShowcaseScene";
import { TextEmphasisCardScene, type TextEmphasisCardProps } from "./TextEmphasisCardScene";
import { PauseBeatScene, type PauseBeatProps } from "./PauseBeatScene";
import { CtaEndcardScene, type CtaEndcardProps } from "./CtaEndcardScene";
import { DataChartScene, type DataChartSceneProps } from "./DataChartScene";
import { CollageGridScene, type CollageGridSceneProps } from "./CollageGridScene";
import { LocationBadgeCardScene, type LocationBadgeCardProps } from "./LocationBadgeCardScene";

export const SceneRenderer: React.FC<{
  scene: TimelineSceneProp;
  style: StylePackProp;
  assetSrcMap: Record<string, StagedVisualAssetRef>;
}> = ({ scene, style, assetSrcMap }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const ctx = resolveSceneVisualContext(style, scene.sceneType);
  const motionPreset = (scene.props as { motionPreset?: MotionPresetId }).motionPreset;
  const motionStyle = computeEntranceMotionStyle({
    preset: motionPreset,
    frame,
    fps,
    springDamping: style.motion.springDamping,
  });

  const renderInner = () => {
    switch (scene.sceneType) {
      case "hook-kinetic-title":
        return (
          <HookKineticTitleScene
            props={scene.props as unknown as HookKineticTitleProps}
            ctx={ctx}
          />
        );
      case "narration-caption-card":
        return (
          <NarrationCaptionCardScene
            props={scene.props as unknown as NarrationCaptionCardProps}
            ctx={ctx}
          />
        );
      case "infographic-process-steps":
        return (
          <InfographicProcessStepsScene
            props={scene.props as unknown as InfographicProcessStepsProps}
            ctx={ctx}
          />
        );
      case "metric-highlight":
        return (
          <MetricHighlightScene
            props={scene.props as unknown as MetricHighlightProps}
            ctx={ctx}
          />
        );
      case "data-stat-comparison":
        return (
          <DataStatComparisonScene
            props={scene.props as unknown as DataStatComparisonProps}
            ctx={ctx}
          />
        );
      case "media-asset-showcase":
        return (
          <MediaAssetShowcaseScene
            props={scene.props as unknown as MediaAssetShowcaseProps}
            ctx={ctx}
            assetSrcMap={assetSrcMap}
          />
        );
      case "text-emphasis-card":
        return (
          <TextEmphasisCardScene
            props={scene.props as unknown as TextEmphasisCardProps}
            ctx={ctx}
          />
        );
      case "pause-beat":
        return (
          <PauseBeatScene
            props={scene.props as unknown as PauseBeatProps}
            ctx={ctx}
          />
        );
      case "cta-endcard":
        return (
          <CtaEndcardScene
            props={scene.props as unknown as CtaEndcardProps}
            ctx={ctx}
          />
        );
      case "data-chart-scene":
        return (
          <DataChartScene
            props={scene.props as unknown as DataChartSceneProps}
            ctx={ctx}
          />
        );
      case "collage-grid-scene":
        return (
          <CollageGridScene
            props={scene.props as unknown as CollageGridSceneProps}
            ctx={ctx}
            assetSrcMap={assetSrcMap}
          />
        );
      case "location-badge-card":
        return (
          <LocationBadgeCardScene
            props={scene.props as unknown as LocationBadgeCardProps}
            ctx={ctx}
          />
        );
      default:
        throw new Error(`Unsupported sceneType '${scene.sceneType}' on scene '${scene.sceneId}'.`);
    }
  };

  if (!motionPreset || motionPreset === "none") {
    return renderInner();
  }

  return <AbsoluteFill style={motionStyle}>{renderInner()}</AbsoluteFill>;
};
