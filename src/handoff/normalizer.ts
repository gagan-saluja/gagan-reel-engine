import {
  EngineProjectSpecV1Schema,
  containsUnsafeMarkupOrCode,
  type AttestationStatus,
  type CreatorHandoffV1,
  type EngineProjectSpecV1,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import type { AssetRecord } from "../db/repositories/asset-repo.js";
import {
  BUILT_IN_SCENE_REGISTRY,
  resolveProductionProfile,
} from "../registry/index.js";
import { resolveStylePack } from "../styles/index.js";

export interface IngestedHandoffAsset {
  sourceAssetId: string;
  asset: AssetRecord;
  storageAbsPath: string;
}

export interface NormalizeCreatorHandoffInput {
  handoff: CreatorHandoffV1;
  projectId: string;
  attestationStatus: AttestationStatus;
  ingestedAssetsBySourceId: ReadonlyMap<string, IngestedHandoffAsset>;
  defaultDurationPerSegmentMs?: number;
  allowTtsPendingAsNoNarration?: boolean;
}

const VISUAL_MEDIA_KINDS = new Set<AssetRecord["mediaKind"]>(["image", "video"]);

function assertSafeText(value: string | null | undefined, fieldPath: string): string {
  const trimmed = (value ?? "").normalize("NFC").trim();
  if (trimmed && containsUnsafeMarkupOrCode(trimmed)) {
    throw new EngineError({
      code: "ERR_UNSAFE_CONTRACT_PAYLOAD",
      category: "validation",
      stage: "handoff_ingest",
      retryable: false,
      message: `Unsafe markup or script pattern detected in handoff field '${fieldPath}'.`,
    });
  }
  return trimmed;
}

function clampDurationMs(rawMs: number, minMs: number): number {
  return Math.max(minMs, Math.round(rawMs));
}

export function resolveStylePackIdFromHandoff(handoff: CreatorHandoffV1): string {
  const override = handoff.requestedOutput.stylePackIdOverride;
  if (override) {
    return resolveStylePack({ stylePackId: override }).basePack.id;
  }

  const sp = handoff.creativeIntent.styleProfile;
  if (!sp) {
    return resolveStylePack({ stylePackId: "clean-tech-dark" }).basePack.id;
  }

  const tokens = [
    sp.name,
    sp.captionStyle ?? "",
    sp.onScreenTextPreferences ?? "",
    JSON.stringify(sp.visualLanguage),
    JSON.stringify(sp.overrides ?? {}),
  ]
    .join(" ")
    .toLowerCase();

  if (/\b(editorial|paper|light|minimal|serif|warm)\b/.test(tokens)) {
    return resolveStylePack({ stylePackId: "editorial-paper-light" }).basePack.id;
  }
  if (/\b(high[-_\s]?contrast|vibrant|neon|punchy|kinetic|creator)\b/.test(tokens)) {
    return resolveStylePack({ stylePackId: "high-contrast-creator" }).basePack.id;
  }
  return resolveStylePack({ stylePackId: "clean-tech-dark" }).basePack.id;
}

type HandoffSeg = CreatorHandoffV1["productionPlan"]["segments"][number];

function parseExplicitCombineGroup(seg: HandoffSeg): string | null {
  const haystack = `${seg.visualDirection ?? ""}\n${seg.productionNotes ?? ""}`;
  const match = haystack.match(/\[combine_group:([a-zA-Z0-9_-]+)\]/);
  return match ? match[1]! : null;
}

function isStepCombineCandidate(seg: HandoffSeg, hasVisualAsset: boolean): boolean {
  if (hasVisualAsset) return false;
  if (seg.segmentMode !== "text_card" && seg.segmentMode !== "carousel_slide") {
    return false;
  }
  const lower = `${seg.title} ${seg.purpose ?? ""}`.toLowerCase();
  if (/\b(hook|intro|opening|cta|outro|closing|pause)\b/.test(lower)) {
    return false;
  }
  const durMs = (seg.durationEstimateSec ?? 2.5) * 1000;
  return durMs <= 2800;
}

function sceneSupportsAllModes(
  sceneType: string,
  segments: readonly HandoffSeg[]
): boolean {
  const def = BUILT_IN_SCENE_REGISTRY.get(sceneType);
  if (!def) return false;
  return segments.every((s) => def.supportedSegmentModes.includes(s.segmentMode));
}

function detectComparePair(text: string): {
  leftLabel: string;
  leftValue: string;
  rightLabel: string;
  rightValue: string;
} | null {
  const match = text.match(/(.+?):\s*([^\n|]+?)\s+(?:vs\.?|versus|\|)\s+(.+?):\s*([^\n]+)$/i);
  if (!match) return null;
  return {
    leftLabel: match[1]!.trim(),
    leftValue: match[2]!.trim(),
    rightLabel: match[3]!.trim(),
    rightValue: match[4]!.trim(),
  };
}

function detectMetric(text: string): { value: string; unit?: string; label: string } | null {
  const match = text.match(/^\s*([+-]?\d+(?:[.,]\d+)?)\s*(%|x|ms|s|sec|k|m|b|\+)?\s*[-:\u2014|]\s*(.+)$/i);
  if (!match) return null;
  const value = `${match[1]}${match[2] ?? ""}`.trim();
  const label = match[3]!.trim();
  if (!value || !label) return null;
  return { value, label };
}

function splitDurationProportionally(totalMs: number, weights: readonly number[]): number[] {
  const sumWeight = weights.reduce((a, b) => a + b, 0) || weights.length;
  const allocated: number[] = [];
  let remaining = Math.round(totalMs);
  for (let i = 0; i < weights.length; i++) {
    if (i === weights.length - 1) {
      allocated.push(Math.max(500, remaining));
    } else {
      const share = Math.max(500, Math.round((totalMs * weights[i]!) / sumWeight));
      allocated.push(share);
      remaining -= share;
    }
  }
  return allocated;
}

export function normalizeCreatorHandoffToProjectSpec(
  input: NormalizeCreatorHandoffInput
): EngineProjectSpecV1 {
  const { handoff, projectId, attestationStatus, ingestedAssetsBySourceId } = input;
  const defaultSegMs = input.defaultDurationPerSegmentMs ?? 3000;

  if (
    handoff.narrationInput.sourceMode === "tts_pending" &&
    input.allowTtsPendingAsNoNarration === false
  ) {
    throw new EngineError({
      code: "ERR_SPEECH_WORKER_FAILED",
      category: "speech",
      stage: "handoff_ingest",
      retryable: false,
      message:
        "narrationInput.sourceMode is 'tts_pending' without supplied audio, and no_narration storyboard fallback was disabled.",
    });
  }

  const productionProfile = resolveProductionProfile(
    handoff.requestedOutput.productionProfileId
  );
  const stylePackId = resolveStylePackIdFromHandoff(handoff);

  // Build resolvedAssets keyed by ingested engineAssetId
  const resolvedAssets: EngineProjectSpecV1["resolvedAssets"] = {};
  for (const hAsset of handoff.assets) {
    if (hAsset.renderEligibility !== "renderable") {
      continue;
    }
    if (hAsset.storageKind === "external_url") {
      throw new EngineError({
        code: "ERR_UNMATERIALIZED_RENDER_URL",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: `Renderable asset '${hAsset.assetId}' cannot use storageKind 'external_url'.`,
      });
    }
    const ingested = ingestedAssetsBySourceId.get(hAsset.assetId);
    if (!ingested) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: `Renderable handoff asset '${hAsset.assetId}' was not ingested into engine asset store.`,
      });
    }
    const rec = ingested.asset;
    resolvedAssets[rec.id] = {
      engineAssetId: rec.id,
      sha256: rec.sha256,
      kind: rec.mediaKind,
      mimeType: rec.mimeType,
      ...(rec.durationMs !== null ? { durationMs: rec.durationMs } : {}),
      ...(rec.width !== null ? { width: rec.width } : {}),
      ...(rec.height !== null ? { height: rec.height } : {}),
      ...(rec.sampleRateHz !== null ? { sampleRateHz: rec.sampleRateHz } : {}),
      ...(rec.channels !== null ? { channels: rec.channels } : {}),
      ...(rec.mediaKind === "video" || rec.mediaKind === "audio"
        ? { hasAudio: rec.channels !== null && rec.channels > 0 }
        : {}),
    };
  }

  const mapAssetRef = (sourceAssetId: string): IngestedHandoffAsset | null => {
    return ingestedAssetsBySourceId.get(sourceAssetId) ?? null;
  };

  // Narration configuration
  let narrationMode: EngineProjectSpecV1["narration"]["mode"] = "no_narration";
  let narrationAudioAssetId: string | null = null;
  let externalTimingAssetId: string | null = null;

  if (handoff.narrationInput.sourceMode === "supplied_audio") {
    narrationMode = "audio_with_asr";
    const audioRef = handoff.narrationInput.audioAssetId
      ? mapAssetRef(handoff.narrationInput.audioAssetId)
      : null;
    if (!audioRef || audioRef.asset.mediaKind !== "audio") {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: "Supplied narration audio asset is missing or is not an audio file.",
      });
    }
    narrationAudioAssetId = audioRef.asset.id;
  } else if (handoff.narrationInput.sourceMode === "external_timing") {
    narrationMode = "audio_with_external_timing";
    const audioRef = handoff.narrationInput.audioAssetId
      ? mapAssetRef(handoff.narrationInput.audioAssetId)
      : null;
    const timingRef = handoff.narrationInput.externalTimingAssetId
      ? mapAssetRef(handoff.narrationInput.externalTimingAssetId)
      : null;
    if (!audioRef || audioRef.asset.mediaKind !== "audio") {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: "external_timing narration requires a valid audioAssetId in assets[].",
      });
    }
    if (!timingRef) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: "external_timing narration requires externalTimingAssetId in assets[].",
      });
    }
    narrationAudioAssetId = audioRef.asset.id;
    externalTimingAssetId = timingRef.asset.id;
  }

  const scriptSections = handoff.script.sections
    .slice()
    .sort((a, b) => a.sectionOrder - b.sectionOrder)
    .map((sec) => ({
      sectionKey: sec.sectionKey,
      sectionType: sec.sectionType,
      text: assertSafeText(sec.contentText, `script.sections[${sec.sectionKey}].contentText`),
    }));

  const validSectionKeys = new Set(scriptSections.map((s) => s.sectionKey));

  const sortedSegments = handoff.productionPlan.segments
    .slice()
    .sort((a, b) => a.segmentOrder - b.segmentOrder);

  const normalizedSegments: EngineProjectSpecV1["segments"] = sortedSegments.map((seg, idx) => {
    const assetRefs = seg.assetLinks.flatMap((link) => {
      const ingested = mapAssetRef(link.assetId);
      if (!ingested) return [];
      return [{ engineAssetId: ingested.asset.id, role: link.roleKind }];
    });

    const estMs = seg.durationEstimateSec
      ? Math.max(500, Math.round(seg.durationEstimateSec * 1000))
      : defaultSegMs;

    return {
      segmentId: seg.id,
      order: idx,
      mode: seg.segmentMode,
      scriptSectionKey:
        seg.scriptSectionKey && validSectionKeys.has(seg.scriptSectionKey)
          ? seg.scriptSectionKey
          : null,
      narrationText: seg.narrationDialogue
        ? assertSafeText(seg.narrationDialogue, `segments[${seg.id}].narrationDialogue`)
        : null,
      visualDirection: seg.visualDirection
        ? assertSafeText(seg.visualDirection, `segments[${seg.id}].visualDirection`)
        : null,
      onScreenText: seg.onScreenText
        ? assertSafeText(seg.onScreenText, `segments[${seg.id}].onScreenText`)
        : null,
      estimatedDurationMs: estMs,
      assetRefs,
    };
  });

  // Track which scriptSectionKey was already claimed as a primary phrase_range anchor
  // to avoid double-counting duration across split directives.
  const usedPhraseKeys = new Set<string>();

  const buildTimingAnchor = (
    durationMs: number,
    startKey: string | null,
    endKey: string | null,
    preferPhraseRange: boolean
  ): EngineProjectSpecV1["sceneDirectives"][number]["timingAnchor"] => {
    if (
      preferPhraseRange &&
      narrationMode !== "no_narration" &&
      startKey &&
      validSectionKeys.has(startKey) &&
      !usedPhraseKeys.has(startKey)
    ) {
      usedPhraseKeys.add(startKey);
      if (endKey && endKey !== startKey && validSectionKeys.has(endKey)) {
        usedPhraseKeys.add(endKey);
        return { kind: "phrase_range", startSectionKey: startKey, endSectionKey: endKey };
      }
      return { kind: "phrase_range", startSectionKey: startKey };
    }
    return { kind: "explicit_ms", durationMs: clampDurationMs(durationMs, 500) };
  };

  // Many-to-many segment -> sceneDirective compilation
  const sceneDirectives: EngineProjectSpecV1["sceneDirectives"] = [];
  let dirIdx = 0;

  const getVisualAssets = (seg: HandoffSeg): IngestedHandoffAsset[] => {
    return seg.assetLinks
      .map((l) => mapAssetRef(l.assetId))
      .filter(
        (a): a is IngestedHandoffAsset =>
          a !== null && VISUAL_MEDIA_KINDS.has(a.asset.mediaKind)
      );
  };

  let i = 0;
  while (i < sortedSegments.length) {
    const current = sortedSegments[i]!;
    const currentVisuals = getVisualAssets(current);
    const currentGroup = parseExplicitCombineGroup(current);

    // Check N:1 merge eligibility across consecutive segments
    if (currentGroup) {
      const group: HandoffSeg[] = [current];
      let j = i + 1;
      while (j < sortedSegments.length && parseExplicitCombineGroup(sortedSegments[j]!) === currentGroup) {
        group.push(sortedSegments[j]!);
        j++;
      }
      if (group.length > 1 && sceneSupportsAllModes("infographic-process-steps", group)) {
        const totalMs = group.reduce(
          (sum, g) => sum + (g.durationEstimateSec ? Math.round(g.durationEstimateSec * 1000) : defaultSegMs),
          0
        );
        const firstKey = group[0]!.scriptSectionKey;
        const lastKey = group[group.length - 1]!.scriptSectionKey;
        dirIdx += 1;
        sceneDirectives.push({
          directiveId: `dir_${dirIdx}_${group[0]!.id}`,
          sourceSegmentIds: group.map((g) => g.id),
          sceneType: "infographic-process-steps",
          timingAnchor: buildTimingAnchor(
            clampDurationMs(totalMs, 800),
            firstKey,
            lastKey,
            Boolean(firstKey && lastKey)
          ),
          transitionAfter: null,
          props: {
            heading: assertSafeText(group[0]!.title, "combined.heading") || "Key Points",
            steps: group.slice(0, 8).map((g) => ({
              label: assertSafeText(g.onScreenText || g.title, "combined.step.label") || g.title,
              ...(g.narrationDialogue
                ? { detail: assertSafeText(g.narrationDialogue, "combined.step.detail") }
                : {}),
            })),
          },
        });
        i = j;
        continue;
      }
    } else if (isStepCombineCandidate(current, currentVisuals.length > 0)) {
      const group: HandoffSeg[] = [current];
      let j = i + 1;
      while (
        j < sortedSegments.length &&
        group.length < 4 &&
        !parseExplicitCombineGroup(sortedSegments[j]!) &&
        isStepCombineCandidate(
          sortedSegments[j]!,
          getVisualAssets(sortedSegments[j]!).length > 0
        )
      ) {
        group.push(sortedSegments[j]!);
        j++;
      }
      if (group.length >= 2 && sceneSupportsAllModes("infographic-process-steps", group)) {
        const totalMs = group.reduce(
          (sum, g) => sum + (g.durationEstimateSec ? Math.round(g.durationEstimateSec * 1000) : 2000),
          0
        );
        const firstKey = group[0]!.scriptSectionKey;
        const lastKey = group[group.length - 1]!.scriptSectionKey;
        dirIdx += 1;
        sceneDirectives.push({
          directiveId: `dir_${dirIdx}_${group[0]!.id}`,
          sourceSegmentIds: group.map((g) => g.id),
          sceneType: "infographic-process-steps",
          timingAnchor: buildTimingAnchor(
            clampDurationMs(totalMs, 800),
            firstKey,
            lastKey,
            false
          ),
          transitionAfter: null,
          props: {
            heading: assertSafeText(group[0]!.purpose || handoff.contentItem.title, "combined.heading"),
            steps: group.map((g) => ({
              label: assertSafeText(g.onScreenText || g.title, "combined.step.label") || g.title,
              ...(g.narrationDialogue
                ? { detail: assertSafeText(g.narrationDialogue, "combined.step.detail").slice(0, 120) }
                : {}),
            })),
          },
        });
        i = j;
        continue;
      }
    }

    // Single segment (possibly 1:N expansion or 1:1 compilation)
    const seg = current;
    const estMs = seg.durationEstimateSec
      ? Math.max(500, Math.round(seg.durationEstimateSec * 1000))
      : defaultSegMs;
    const titleText = assertSafeText(seg.title, `segments[${seg.id}].title`) || "Scene";
    const onScreen = assertSafeText(seg.onScreenText, `segments[${seg.id}].onScreenText`);
    const dialogue = assertSafeText(seg.narrationDialogue, `segments[${seg.id}].narrationDialogue`);
    const purposeLower = `${seg.title} ${seg.purpose ?? ""} ${seg.scriptSectionKey ?? ""}`.toLowerCase();

    // Case 1: 1:N multiple visual assets attached to one segment -> showcase each visual
    if (
      currentVisuals.length > 1 &&
      sceneSupportsAllModes("media-asset-showcase", [seg])
    ) {
      const shares = splitDurationProportionally(
        Math.max(estMs, currentVisuals.length * 600),
        currentVisuals.map(() => 1)
      );
      for (let vIdx = 0; vIdx < currentVisuals.length; vIdx++) {
        const visual = currentVisuals[vIdx]!;
        dirIdx += 1;
        sceneDirectives.push({
          directiveId: `dir_${dirIdx}_${seg.id}_v${vIdx + 1}`,
          sourceSegmentIds: [seg.id],
          sceneType: "media-asset-showcase",
          timingAnchor: buildTimingAnchor(shares[vIdx]!, seg.scriptSectionKey, null, false),
          transitionAfter: null,
          props: {
            assetId: visual.asset.id,
            overlayTitle: vIdx === 0 ? titleText : `${titleText} (${vIdx + 1})`,
            ...(onScreen ? { caption: onScreen } : {}),
            fitMode: "cover",
            muted: true,
          },
        });
      }
      i += 1;
      continue;
    }

    // Case 2: 1:N single visual asset + substantive onScreenText callout when segmentMode supports emphasis card too
    if (
      currentVisuals.length === 1 &&
      onScreen.length >= 24 &&
      estMs >= 1600 &&
      sceneSupportsAllModes("media-asset-showcase", [seg]) &&
      sceneSupportsAllModes("text-emphasis-card", [seg])
    ) {
      const [showcaseMs, cardMs] = splitDurationProportionally(estMs, [3, 2]);
      const visual = currentVisuals[0]!;
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}_media`,
        sourceSegmentIds: [seg.id],
        sceneType: "media-asset-showcase",
        timingAnchor: buildTimingAnchor(showcaseMs!, seg.scriptSectionKey, null, false),
        transitionAfter: null,
        props: {
          assetId: visual.asset.id,
          overlayTitle: titleText,
          fitMode: "cover",
          muted: true,
        },
      });
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}_callout`,
        sourceSegmentIds: [seg.id],
        sceneType: "text-emphasis-card",
        timingAnchor: { kind: "explicit_ms", durationMs: cardMs! },
        transitionAfter: null,
        props: {
          statement: onScreen,
          ...(dialogue ? { supportingLine: dialogue.slice(0, 140) } : {}),
          tone: "accent",
        },
      });
      i += 1;
      continue;
    }

    // Case 3: 1:1 visual asset showcase
    if (
      currentVisuals.length >= 1 &&
      sceneSupportsAllModes("media-asset-showcase", [seg])
    ) {
      const visual = currentVisuals[0]!;
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}`,
        sourceSegmentIds: [seg.id],
        sceneType: "media-asset-showcase",
        timingAnchor: buildTimingAnchor(estMs, seg.scriptSectionKey, null, true),
        transitionAfter: null,
        props: {
          assetId: visual.asset.id,
          overlayTitle: titleText,
          ...(onScreen ? { caption: onScreen } : {}),
          fitMode: "cover",
          muted: true,
        },
      });
      i += 1;
      continue;
    }

    // Case 4: Hook scene
    if (
      (i === 0 || /\b(hook|opening)\b/.test(purposeLower)) &&
      sceneSupportsAllModes("hook-kinetic-title", [seg])
    ) {
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}`,
        sourceSegmentIds: [seg.id],
        sceneType: "hook-kinetic-title",
        timingAnchor: buildTimingAnchor(clampDurationMs(estMs, 500), seg.scriptSectionKey, null, true),
        transitionAfter: null,
        props: {
          headline: onScreen || handoff.script.selectedHook || titleText,
          eyebrow: handoff.contentItem.pillarCategory || handoff.contentItem.topic,
          ...(dialogue ? { subheadline: dialogue.slice(0, 140) } : {}),
        },
      });
      i += 1;
      continue;
    }

    // Case 5: CTA / Closing scene
    if (
      (i === sortedSegments.length - 1 && /\b(cta|ending|outro|closing|follow|subscribe)\b/.test(purposeLower)) &&
      sceneSupportsAllModes("cta-endcard", [seg])
    ) {
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}`,
        sourceSegmentIds: [seg.id],
        sceneType: "cta-endcard",
        timingAnchor: buildTimingAnchor(clampDurationMs(estMs, 600), seg.scriptSectionKey, null, true),
        transitionAfter: null,
        props: {
          headline: onScreen || titleText,
          ctaText: handoff.script.ctaText?.trim() || dialogue || "Follow for more",
        },
      });
      i += 1;
      continue;
    }

    // Case 6: Comparison split
    const compare = detectComparePair(onScreen);
    if (compare && sceneSupportsAllModes("data-stat-comparison", [seg])) {
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}`,
        sourceSegmentIds: [seg.id],
        sceneType: "data-stat-comparison",
        timingAnchor: buildTimingAnchor(clampDurationMs(estMs, 800), seg.scriptSectionKey, null, true),
        transitionAfter: null,
        props: {
          heading: titleText,
          leftLabel: compare.leftLabel,
          leftValue: compare.leftValue,
          rightLabel: compare.rightLabel,
          rightValue: compare.rightValue,
          highlightSide: "right",
        },
      });
      i += 1;
      continue;
    }

    // Case 7: Metric highlight
    const metric = detectMetric(onScreen);
    if (metric && sceneSupportsAllModes("metric-highlight", [seg])) {
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}`,
        sourceSegmentIds: [seg.id],
        sceneType: "metric-highlight",
        timingAnchor: buildTimingAnchor(clampDurationMs(estMs, 600), seg.scriptSectionKey, null, true),
        transitionAfter: null,
        props: {
          label: metric.label,
          value: metric.value,
          ...(dialogue ? { caption: dialogue.slice(0, 120) } : {}),
        },
      });
      i += 1;
      continue;
    }

    // Case 8: Pause beat if explicit pause segment with text_card/b_roll
    if (
      /\bpause\b/.test(purposeLower) &&
      !dialogue &&
      sceneSupportsAllModes("pause-beat", [seg])
    ) {
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}`,
        sourceSegmentIds: [seg.id],
        sceneType: "pause-beat",
        timingAnchor: buildTimingAnchor(clampDurationMs(estMs, 250), seg.scriptSectionKey, null, false),
        transitionAfter: null,
        props: {
          label: onScreen || titleText,
          visualHold: "ambient",
        },
      });
      i += 1;
      continue;
    }

    // Case 9: Default caption card vs text-emphasis-card respecting segmentMode compatibility
    if (sceneSupportsAllModes("narration-caption-card", [seg])) {
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}`,
        sourceSegmentIds: [seg.id],
        sceneType: "narration-caption-card",
        timingAnchor: buildTimingAnchor(clampDurationMs(estMs, 500), seg.scriptSectionKey, null, true),
        transitionAfter: null,
        props: {
          title: onScreen || titleText,
          ...(dialogue ? { body: dialogue } : {}),
          ...(seg.purpose ? { badge: assertSafeText(seg.purpose, `segments[${seg.id}].purpose`) } : {}),
        },
      });
    } else if (sceneSupportsAllModes("text-emphasis-card", [seg])) {
      dirIdx += 1;
      sceneDirectives.push({
        directiveId: `dir_${dirIdx}_${seg.id}`,
        sourceSegmentIds: [seg.id],
        sceneType: "text-emphasis-card",
        timingAnchor: buildTimingAnchor(clampDurationMs(estMs, 400), seg.scriptSectionKey, null, true),
        transitionAfter: null,
        props: {
          statement: onScreen || titleText,
          ...(dialogue ? { supportingLine: dialogue } : {}),
          tone: "neutral",
        },
      });
    } else {
      throw new EngineError({
        code: "ERR_UNSUPPORTED_SEGMENT_MODE",
        category: "timeline",
        stage: "handoff_ingest",
        retryable: false,
        message: `Segment '${seg.id}' (mode='${seg.segmentMode}') has no renderable media asset and no compatible fallback sceneType in SceneRegistry.`,
      });
    }

    i += 1;
  }

  // Optional BGM & SFX wiring
  const bgmIngested = handoff.audioPreferences.bgmAssetId
    ? mapAssetRef(handoff.audioPreferences.bgmAssetId)
    : null;
  if (handoff.audioPreferences.bgmAssetId && (!bgmIngested || bgmIngested.asset.mediaKind !== "audio")) {
    throw new EngineError({
      code: "ERR_ASSET_MISSING",
      category: "asset_integrity",
      stage: "handoff_ingest",
      retryable: false,
      message: `BGM asset '${handoff.audioPreferences.bgmAssetId}' is missing or not an audio asset.`,
    });
  }

  const sfxEntries: EngineProjectSpecV1["audioMix"]["sfx"] = [];
  for (let sIdx = 0; sIdx < handoff.audioPreferences.sfxAssets.length; sIdx++) {
    const sfx = handoff.audioPreferences.sfxAssets[sIdx]!;
    const sfxIngested = mapAssetRef(sfx.assetId);
    if (!sfxIngested || sfxIngested.asset.mediaKind !== "audio") {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: `SFX asset '${sfx.assetId}' is missing or not an audio asset.`,
      });
    }
    const targetDir = sfx.triggerSegmentId
      ? sceneDirectives.find((d) => d.sourceSegmentIds.includes(sfx.triggerSegmentId!))
      : sceneDirectives[0];

    sfxEntries.push({
      id: `sfx_${sIdx + 1}_${sfx.assetId}`,
      engineAssetId: sfxIngested.asset.id,
      anchor: targetDir
        ? { kind: "scene_start", directiveId: targetDir.directiveId, offsetMs: 0 }
        : { kind: "absolute_ms", timelineMs: 0 },
      gainDb: -6,
    });
  }

  const hasNarrationTiming = narrationMode !== "no_narration";
  const captionsEnabled =
    handoff.audioPreferences.captionsEnabled && hasNarrationTiming;

  const specPayload: EngineProjectSpecV1 = {
    schemaVersion: "engine-project-spec.v1",
    projectId,
    runMode: handoff.approvalGate.mode,
    origin: {
      kind: "creator_os_handoff",
      handoffId: handoff.handoffId,
      contentItemId: handoff.contentItem.id,
      scriptVersionId: handoff.script.versionId,
      productionPlanId: handoff.productionPlan.id,
      approvalRecordId: handoff.approvalGate.approvalRecordId,
      approvalMaterialFingerprint: handoff.approvalGate.materialFingerprint,
      attestationStatus,
    },
    output: {
      productionProfileId: productionProfile.id,
      stylePackId,
      language: handoff.contentItem.language,
    },
    resolvedAssets,
    narration: {
      mode: narrationMode,
      audioAssetId: narrationAudioAssetId,
      externalTimingAssetId,
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections,
    },
    segments: normalizedSegments,
    sceneDirectives,
    audioMix: {
      bgm: bgmIngested
        ? {
            engineAssetId: bgmIngested.asset.id,
            gainDb: -18,
            fadeInMs: 400,
            fadeOutMs: 600,
            ducking: {
              enabled: true,
              duckGainDb: -10,
              thresholdDb: -24,
              attackMs: 100,
              releaseMs: 300,
            },
          }
        : null,
      sfx: sfxEntries,
    },
    captions: {
      enabled: captionsEnabled,
      mode: captionsEnabled ? "word_highlight" : "off",
      maxWordsPerLine: 5,
      maxLinesPerCue: 2,
    },
  };

  return EngineProjectSpecV1Schema.parse(specPayload);
}
