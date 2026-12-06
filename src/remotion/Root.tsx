import React from "react";
import { Composition, type CalculateMetadataFunction } from "remotion";
import { StageReelComposition } from "./StageReelComposition";
import type { ReelCompositionInputProps, StylePackProp } from "./types";

const DEFAULT_STYLE_PROP: StylePackProp = {
  styleVersion: "style-pack.v1",
  id: "default-dark-editorial",
  name: "Default Dark Editorial",
  composition: {
    width: 1080,
    height: 1920,
    aspectRatioLabel: "9:16",
  },
  typography: {
    headingFontFamily: "Plus Jakarta Sans",
    bodyFontFamily: "Plus Jakarta Sans",
    captionFontFamily: "Plus Jakarta Sans",
    headingWeight: 700,
    bodyWeight: 500,
    captionWeight: 700,
    typeScale: {
      hookPx: 84,
      titlePx: 62,
      bodyPx: 38,
      statPx: 112,
      captionPx: 44,
    },
  },
  colors: {
    background: "#0B0F17",
    surface: "#121826",
    surfaceElevated: "#1C2538",
    textPrimary: "#F8FAFC",
    textSecondary: "#94A3B8",
    accent: "#38BDF8",
    accentSecondary: "#818CF8",
    danger: "#F87171",
    success: "#34D399",
    captionBg: "rgba(11, 15, 23, 0.85)",
    captionText: "#F8FAFC",
    captionHighlightBg: "#38BDF8",
    captionHighlightText: "#0B0F17",
  },
  safeArea: {
    topPx: 140,
    bottomPx: 260,
    leftPx: 64,
    rightPx: 64,
  },
  spacing: {
    paddingPx: 36,
    gapPx: 24,
    borderRadiusPx: 24,
  },
  captions: {
    placement: "lower_third",
    maxWordsPerLine: 5,
    maxLinesPerCue: 2,
    highlightMode: "pill",
    pillBorderRadiusPx: 14,
    showSpeakerLabel: false,
  },
  motion: {
    defaultTransitionType: "fade",
    defaultTransitionMs: 250,
    entranceDurationMs: 220,
    springDamping: 16,
  },
  infographic: {
    gridStyle: "subtle_dots",
    strokeWidthPx: 2,
    cardElevation: "bordered",
    badgeStyle: "pill",
  },
  sceneDefaults: {},
};

const DEFAULT_REEL_PROPS: ReelCompositionInputProps = {
  video: {
    width: 1080,
    height: 1920,
    fps: { numerator: 30, denominator: 1 },
    totalFrames: 30,
    backgroundColor: "#0B0F17",
  },
  scenes: [],
  captions: [],
  captionsEnabled: false,
  style: DEFAULT_STYLE_PROP,
  fonts: [],
  assetSrcMap: {},
};

const calculateReelMetadata: CalculateMetadataFunction<ReelCompositionInputProps> = async ({
  props,
}) => {
  const fpsNum = props.video.fps.numerator;
  const fpsDen = props.video.fps.denominator;
  const computedFps = fpsNum / fpsDen;
  return {
    durationInFrames: Math.max(1, props.video.totalFrames),
    fps: computedFps,
    width: props.video.width,
    height: props.video.height,
  };
};

export const StageRoot: React.FC = () => {
  return (
    <Composition
      id="StageReel"
      component={StageReelComposition}
      durationInFrames={DEFAULT_REEL_PROPS.video.totalFrames}
      fps={DEFAULT_REEL_PROPS.video.fps.numerator / DEFAULT_REEL_PROPS.video.fps.denominator}
      width={DEFAULT_REEL_PROPS.video.width}
      height={DEFAULT_REEL_PROPS.video.height}
      defaultProps={DEFAULT_REEL_PROPS}
      calculateMetadata={calculateReelMetadata}
    />
  );
};
