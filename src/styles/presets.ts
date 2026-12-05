import { StylePackV1Schema, type StylePackV1 } from "../contracts/index.js";

/**
 * Built-in example StylePackV1 definitions demonstrating distinct vertical
 * infographic visual directions without constraining custom packs.
 */

export const CLEAN_TECH_DARK_STYLE: StylePackV1 = StylePackV1Schema.parse({
  styleVersion: "style-pack.v1",
  id: "clean-tech-dark",
  name: "Clean Tech Dark",
  description: "High-contrast dark slate canvas with cyan accent and pill word-highlight captions.",
  composition: {
    width: 1080,
    height: 1920,
    aspectRatioLabel: "9:16",
  },
  typography: {
    headingFontFamily: "Plus Jakarta Sans",
    bodyFontFamily: "Plus Jakarta Sans",
    captionFontFamily: "Plus Jakarta Sans",
    headingWeight: 800,
    bodyWeight: 500,
    captionWeight: 700,
    typeScale: {
      hookPx: 84,
      titlePx: 64,
      bodyPx: 38,
      statPx: 120,
      captionPx: 48,
    },
  },
  colors: {
    background: "#0B1120",
    surface: "#111827",
    surfaceElevated: "#1E293B",
    textPrimary: "#F8FAFC",
    textSecondary: "#94A3B8",
    accent: "#38BDF8",
    accentSecondary: "#818CF8",
    danger: "#F87171",
    success: "#34D399",
    captionBg: "#0F172AE6",
    captionText: "#F8FAFC",
    captionHighlightBg: "#38BDF8",
    captionHighlightText: "#0B1120",
  },
  safeArea: {
    topPx: 180,
    bottomPx: 320,
    leftPx: 64,
    rightPx: 140,
  },
  spacing: {
    paddingPx: 40,
    gapPx: 24,
    borderRadiusPx: 24,
  },
  captions: {
    placement: "lower_third",
    maxWordsPerLine: 4,
    maxLinesPerCue: 2,
    highlightMode: "pill",
    pillBorderRadiusPx: 14,
    showSpeakerLabel: false,
  },
  motion: {
    defaultTransitionType: "cut",
    defaultTransitionMs: 0,
    entranceDurationMs: 280,
    springDamping: 18,
  },
  infographic: {
    gridStyle: "clean_lines",
    strokeWidthPx: 3,
    cardElevation: "bordered",
    badgeStyle: "pill",
  },
  sceneDefaults: {
    "hook-kinetic-title": { emphasisTreatment: "glow" },
    "metric-highlight": { accentOverride: "#38BDF8", emphasisTreatment: "solid_fill" },
  },
});

export const EDITORIAL_PAPER_LIGHT_STYLE: StylePackV1 = StylePackV1Schema.parse({
  styleVersion: "style-pack.v1",
  id: "editorial-paper-light",
  name: "Editorial Paper Light",
  description: "Crisp light-mode editorial palette with deep slate typography and indigo accents.",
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
      hookPx: 78,
      titlePx: 60,
      bodyPx: 36,
      statPx: 112,
      captionPx: 44,
    },
  },
  colors: {
    background: "#F8FAFC",
    surface: "#FFFFFF",
    surfaceElevated: "#E2E8F0",
    textPrimary: "#0F172A",
    textSecondary: "#475569",
    accent: "#4F46E5",
    accentSecondary: "#EC4899",
    danger: "#DC2626",
    success: "#059669",
    captionBg: "#0F172AF2",
    captionText: "#F8FAFC",
    captionHighlightBg: "#4F46E5",
    captionHighlightText: "#FFFFFF",
  },
  safeArea: {
    topPx: 180,
    bottomPx: 320,
    leftPx: 64,
    rightPx: 140,
  },
  spacing: {
    paddingPx: 44,
    gapPx: 24,
    borderRadiusPx: 20,
  },
  captions: {
    placement: "lower_third",
    maxWordsPerLine: 4,
    maxLinesPerCue: 2,
    highlightMode: "underline",
    pillBorderRadiusPx: 10,
    showSpeakerLabel: false,
  },
  motion: {
    defaultTransitionType: "fade",
    defaultTransitionMs: 200,
    entranceDurationMs: 260,
    springDamping: 20,
  },
  infographic: {
    gridStyle: "subtle_dots",
    strokeWidthPx: 2,
    cardElevation: "elevated",
    badgeStyle: "square",
  },
  sceneDefaults: {
    "text-emphasis-card": { emphasisTreatment: "outline" },
  },
});

export const HIGH_CONTRAST_CREATOR_STYLE: StylePackV1 = StylePackV1Schema.parse({
  styleVersion: "style-pack.v1",
  id: "high-contrast-creator",
  name: "High Contrast Creator",
  description: "Punchy charcoal and warm yellow creator aesthetic built for fast-paced hooks and stats.",
  composition: {
    width: 1080,
    height: 1920,
    aspectRatioLabel: "9:16",
  },
  typography: {
    headingFontFamily: "Plus Jakarta Sans",
    bodyFontFamily: "Plus Jakarta Sans",
    captionFontFamily: "Plus Jakarta Sans",
    headingWeight: 800,
    bodyWeight: 600,
    captionWeight: 800,
    typeScale: {
      hookPx: 92,
      titlePx: 68,
      bodyPx: 40,
      statPx: 132,
      captionPx: 52,
    },
  },
  colors: {
    background: "#111827",
    surface: "#1F2937",
    surfaceElevated: "#374151",
    textPrimary: "#FFFFFF",
    textSecondary: "#D1D5DB",
    accent: "#FACC15",
    accentSecondary: "#22D3EE",
    danger: "#EF4444",
    success: "#22C55E",
    captionBg: "#000000E6",
    captionText: "#FFFFFF",
    captionHighlightBg: "#FACC15",
    captionHighlightText: "#111827",
  },
  safeArea: {
    topPx: 190,
    bottomPx: 340,
    leftPx: 60,
    rightPx: 140,
  },
  spacing: {
    paddingPx: 36,
    gapPx: 20,
    borderRadiusPx: 28,
  },
  captions: {
    placement: "center",
    maxWordsPerLine: 3,
    maxLinesPerCue: 2,
    highlightMode: "color_pop",
    pillBorderRadiusPx: 16,
    showSpeakerLabel: false,
  },
  motion: {
    defaultTransitionType: "cut",
    defaultTransitionMs: 0,
    entranceDurationMs: 220,
    springDamping: 16,
  },
  infographic: {
    gridStyle: "none",
    strokeWidthPx: 4,
    cardElevation: "flat",
    badgeStyle: "pill",
  },
  sceneDefaults: {
    "hook-kinetic-title": { accentOverride: "#FACC15", emphasisTreatment: "solid_fill" },
  },
});

export const BUILT_IN_STYLE_PACKS: ReadonlyMap<string, StylePackV1> = new Map([
  [CLEAN_TECH_DARK_STYLE.id, CLEAN_TECH_DARK_STYLE],
  [EDITORIAL_PAPER_LIGHT_STYLE.id, EDITORIAL_PAPER_LIGHT_STYLE],
  [HIGH_CONTRAST_CREATOR_STYLE.id, HIGH_CONTRAST_CREATOR_STYLE],
]);
