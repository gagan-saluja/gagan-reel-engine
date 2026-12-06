import {
  AssetMatchPlanV1Schema,
  type AssetMatchPlanV1,
  type AssetMatchRecommendation,
  type MediaAnalysisV1,
  type SegmentMode,
} from "../contracts/index.js";
import type { AssetRecord } from "../db/repositories/asset-repo.js";
import type { AssetSemanticMatcherProvider } from "./providers.js";

export interface CandidateMatchAsset {
  asset: AssetRecord;
  title: string;
  tags: readonly string[];
  description?: string;
  roleHint?: string;
  analysis?: MediaAnalysisV1 | null;
}

export interface MatchSceneRequirement {
  sceneId: string;
  segmentIds: readonly string[];
  segmentMode: SegmentMode;
  sceneType: string;
  textContent: string;
  topicTags?: readonly string[];
  expectedDurationMs: number;
  targetAspectRatio: number; // width / height
  currentAssignedAssetId?: string | null;
  requiresVisualAsset: boolean;
}

function tokenizeWords(raw: string): Set<string> {
  return new Set(
    raw
      .toLowerCase()
      .replace(/[^a-z0-9\p{L}\p{N}\s]+/gu, " ")
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2)
  );
}

const MODE_COMPATIBLE_KINDS: Record<SegmentMode, ReadonlyArray<AssetRecord["mediaKind"]>> = {
  talking_head: ["video", "image"],
  voice_over: ["video", "image"],
  existing_footage: ["video"],
  screen_recording: ["video", "image"],
  ui_demo: ["video", "image"],
  product_demo: ["video", "image"],
  b_roll: ["video", "image"],
  text_card: ["image", "video"],
  image_screenshot: ["image"],
  carousel_slide: ["image"],
  custom: ["video", "image"],
};

export async function matchAssetsToScenes(params: {
  scenes: readonly MatchSceneRequirement[];
  candidates: readonly CandidateMatchAsset[];
  semanticProvider?: AssetSemanticMatcherProvider;
}): Promise<AssetMatchPlanV1> {
  const { scenes, candidates, semanticProvider } = params;
  const recommendations: AssetMatchRecommendation[] = [];
  const warnings: string[] = [];
  const usageCounts = new Map<string, number>();

  for (const scene of scenes) {
    const allowedKinds = MODE_COMPATIBLE_KINDS[scene.segmentMode] ?? ["video", "image"];
    const sceneTokens = tokenizeWords(
      `${scene.textContent} ${(scene.topicTags ?? []).join(" ")}`
    );

    const scoredCandidates: Array<{
      assetId: string;
      score: number;
      reasons: string[];
    }> = [];

    for (const cand of candidates) {
      if (!allowedKinds.includes(cand.asset.mediaKind)) continue;

      const reasons: string[] = [];
      let score = 0.25; // baseline compatible media kind

      // 1. Topic/keyword overlap
      const candTokens = tokenizeWords(
        `${cand.title} ${cand.tags.join(" ")} ${cand.description ?? ""} ${cand.roleHint ?? ""}`
      );
      let overlap = 0;
      for (const tok of sceneTokens) {
        if (candTokens.has(tok)) overlap += 1;
      }
      if (sceneTokens.size > 0 && overlap > 0) {
        const lexBoost = Math.min(0.3, (overlap / Math.min(6, sceneTokens.size)) * 0.3);
        score += lexBoost;
        reasons.push(`keyword_overlap(${overlap})`);
      }

      // 2. Role hint compatibility
      if (cand.roleHint && cand.roleHint.toLowerCase().includes(scene.segmentMode)) {
        score += 0.12;
        reasons.push(`role_match(${scene.segmentMode})`);
      }

      // 3. Duration coverage check for video
      if (cand.asset.mediaKind === "video") {
        const srcDur = cand.asset.durationMs ?? cand.analysis?.durationMs ?? 0;
        if (srcDur >= scene.expectedDurationMs) {
          score += 0.14;
          reasons.push("duration_sufficient");
        } else if (srcDur > 0) {
          const ratio = srcDur / scene.expectedDurationMs;
          score += ratio * 0.08;
          if (ratio < 0.7) {
            reasons.push(`duration_short(${srcDur}ms<${scene.expectedDurationMs}ms)`);
          }
        }
      } else {
        score += 0.1;
        reasons.push("still_image_duration_flexible");
      }

      // 4. Resolution / suitability check from analysis or probe
      const w = cand.analysis?.visual?.displayWidth ?? cand.asset.width ?? 0;
      const h = cand.analysis?.visual?.displayHeight ?? cand.asset.height ?? 0;
      if (w > 0 && h > 0) {
        if (Math.min(w, h) >= 720) {
          score += 0.1;
          reasons.push(`hd_ready(${w}x${h})`);
        } else {
          score -= 0.15;
          reasons.push(`low_resolution(${w}x${h})`);
        }
        const candAspect = w / h;
        const aspectDelta = Math.abs(candAspect - scene.targetAspectRatio);
        if (aspectDelta <= 0.2) {
          score += 0.08;
          reasons.push("aspect_close");
        }
      }

      if (cand.analysis && !cand.analysis.suitability.suitableForProduction) {
        score -= 0.25;
        reasons.push("analysis_suitability_penalty");
      }

      // 5. Optional semantic provider boost
      if (semanticProvider) {
        const sem = await semanticProvider.scoreMatch({
          sceneText: scene.textContent,
          sceneTopicTags: scene.topicTags ?? [],
          asset: {
            assetId: cand.asset.id,
            title: cand.title,
            tags: cand.tags,
            description: cand.description,
            mediaKind: cand.asset.mediaKind,
          },
        });
        score = score * 0.65 + sem.semanticScore * 0.35;
        reasons.push(`semantic:${sem.reason}`);
      }

      // 6. Asset repetition fatigue penalty
      const usedBefore = usageCounts.get(cand.asset.id) ?? 0;
      if (usedBefore > 0) {
        const penalty = Math.min(0.35, usedBefore * 0.18);
        score -= penalty;
        reasons.push(`reuse_fatigue_penalty(prev=${usedBefore})`);
      }

      scoredCandidates.push({
        assetId: cand.asset.id,
        score: Number(Math.max(0, Math.min(1, score)).toFixed(4)),
        reasons,
      });
    }

    scoredCandidates.sort((a, b) => b.score - a.score || a.assetId.localeCompare(b.assetId));

    const best = scoredCandidates[0] ?? null;
    const alternatives = scoredCandidates.slice(1, 4).map((c) => ({
      assetId: c.assetId,
      score: c.score,
      reason: c.reasons.join(", "),
    }));

    const selectedId = scene.currentAssignedAssetId ?? best?.assetId ?? null;
    if (selectedId) {
      usageCounts.set(selectedId, (usageCounts.get(selectedId) ?? 0) + 1);
    }

    let coverageStatus: AssetMatchRecommendation["coverageStatus"] = "matched";
    let placeholderSuggestion: string | null = null;

    if (scene.requiresVisualAsset && !selectedId) {
      coverageStatus = "missing";
      placeholderSuggestion = `Supply ${allowedKinds.join(" or ")} matching "${scene.textContent.slice(0, 60)}" (~${scene.expectedDurationMs}ms).`;
      warnings.push(
        `Scene '${scene.sceneId}' (${scene.segmentMode}) needs a visual asset; none matched.`
      );
    } else if (
      scene.currentAssignedAssetId &&
      (usageCounts.get(scene.currentAssignedAssetId) ?? 0) > 1
    ) {
      coverageStatus = "reused_warning";
      warnings.push(
        `Asset '${scene.currentAssignedAssetId}' is reused across multiple scenes including '${scene.sceneId}'.`
      );
    } else if (!best || best.score < 0.45) {
      coverageStatus = scene.requiresVisualAsset ? "weak_coverage" : "matched";
      if (coverageStatus === "weak_coverage") {
        placeholderSuggestion = `Consider higher-relevance or higher-resolution B-roll for "${scene.textContent.slice(0, 60)}".`;
      }
    }

    recommendations.push({
      sceneId: scene.sceneId,
      segmentIds: [...scene.segmentIds],
      recommendedAssetId: best?.assetId ?? null,
      score: best?.score ?? 0,
      confidence: !best
        ? "none"
        : best.score >= 0.72
          ? "high"
          : best.score >= 0.48
            ? "medium"
            : "low",
      reasons: best?.reasons ?? ["no_compatible_candidate_assets"],
      alternatives,
      coverageStatus,
      placeholderSuggestion,
    });
  }

  return AssetMatchPlanV1Schema.parse({
    schemaVersion: "asset-match-plan.v1",
    providerId: semanticProvider?.providerId ?? "deterministic-rule-matcher",
    providerKind: semanticProvider ? "pluggable_semantic" : "deterministic_rule",
    recommendations,
    warnings,
  });
}
