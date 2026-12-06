export interface RationalFrameRateProp {
  numerator: number;
  denominator: number;
}

export interface StagedFontFace {
  family: string;
  weight: string;
  style: "normal" | "italic";
  publicRelPath: string;
  format: "woff2" | "truetype" | "opentype";
}

export interface StagedVisualAssetRef {
  stagedRelPath: string;
  mediaKind: "image" | "video";
  width: number | null;
  height: number | null;
  durationMs: number | null;
}

export interface TransitionRefProp {
  type: "cut" | "fade" | "slide";
  durationFrames: number;
}

export interface TimelineSceneProp {
  sceneId: string;
  sceneType: string;
  sourceSegmentIds: string[];
  startFrame: number;
  endFrame: number;
  durationFrames: number;
  props: Record<string, unknown>;
  transitionIn: TransitionRefProp | null;
  transitionOut: TransitionRefProp | null;
}

export interface CaptionWordProp {
  wordIndex: number;
  text: string;
  normalized: string;
  startFrame: number;
  endFrame: number;
  confidence: number;
  source: "aligned" | "interpolated" | "external";
}

export interface TimelineCaptionProp {
  cueId: string;
  sceneId: string | null;
  text: string;
  speakerLabel?: string | null;
  startFrame: number;
  endFrame: number;
  words: CaptionWordProp[];
}

export interface StylePackProp {
  styleVersion: "style-pack.v1";
  id: string;
  name: string;
  composition: {
    width: number;
    height: number;
    aspectRatioLabel: "9:16" | "4:5" | "16:9" | "1:1";
  };
  typography: {
    headingFontFamily: string;
    bodyFontFamily: string;
    captionFontFamily: string;
    headingWeight: number;
    bodyWeight: number;
    captionWeight: number;
    typeScale: {
      hookPx: number;
      titlePx: number;
      bodyPx: number;
      statPx: number;
      captionPx: number;
    };
  };
  colors: {
    background: string;
    surface: string;
    surfaceElevated: string;
    textPrimary: string;
    textSecondary: string;
    accent: string;
    accentSecondary: string;
    danger: string;
    success: string;
    captionBg: string;
    captionText: string;
    captionHighlightBg: string;
    captionHighlightText: string;
  };
  safeArea: {
    topPx: number;
    bottomPx: number;
    leftPx: number;
    rightPx: number;
  };
  spacing: {
    paddingPx: number;
    gapPx: number;
    borderRadiusPx: number;
  };
  captions: {
    placement: "lower_third" | "center" | "top_safe";
    maxWordsPerLine: number;
    maxLinesPerCue: number;
    highlightMode: "pill" | "underline" | "color_pop";
    pillBorderRadiusPx: number;
    showSpeakerLabel: boolean;
  };
  motion: {
    defaultTransitionType: "cut" | "fade" | "slide";
    defaultTransitionMs: number;
    entranceDurationMs: number;
    springDamping: number;
  };
  infographic: {
    gridStyle: "subtle_dots" | "clean_lines" | "none";
    strokeWidthPx: number;
    cardElevation: "flat" | "bordered" | "elevated";
    badgeStyle: "pill" | "square" | "minimal";
  };
  sceneDefaults: Record<
    string,
    {
      backgroundOverride?: string;
      accentOverride?: string;
      emphasisTreatment?: "glow" | "outline" | "solid_fill" | "none";
    }
  >;
}

export interface ReelCompositionInputProps extends Record<string, unknown> {
  video: {
    width: number;
    height: number;
    fps: RationalFrameRateProp;
    totalFrames: number;
    backgroundColor: string;
  };
  scenes: TimelineSceneProp[];
  captions: TimelineCaptionProp[];
  captionsEnabled: boolean;
  style: StylePackProp;
  fonts: StagedFontFace[];
  assetSrcMap: Record<string, StagedVisualAssetRef>;
  brandOverlay?: {
    logoAssetId?: string | null;
    labelText?: string | null;
    corner: "top_left" | "top_right" | "bottom_left" | "bottom_right";
    opacity: number;
    sizePx: number;
  } | null;
  captionStyleExtended?: {
    animation?: "none" | "pop_scale" | "slide_up" | "karaoke_fill";
    textOutlinePx?: number;
    textOutlineColor?: string;
    boxShadowEnabled?: boolean;
    emphasisKeywords?: string[];
  } | null;
}
