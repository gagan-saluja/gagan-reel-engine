import type {
  AssetMatchPlanV1,
  BeatAnalysisV1,
  MediaAnalysisV1,
  ProviderAvailabilityStatus,
  ProviderCapabilityEntry,
  ReframePlanV1,
  TargetAspectRatio,
} from "../contracts/index.js";
import type { AssetRecord } from "../db/repositories/asset-repo.js";

/**
 * Provider-Independent Intelligence Interfaces & Registry (Stage 5).
 *
 * Isolates optional ML/embedding/CV/enhancement tools behind strict contracts
 * while guaranteeing deterministic local FFmpeg/FFprobe/rule-based execution
 * with honest capability and availability reporting.
 */

export interface AnalyzeMediaInput {
  asset: AssetRecord;
  filePath: string;
  config: {
    sceneDetectThreshold: number;
    silenceThresholdDb: number;
    minSilenceDurationSec: number;
    minFreezeDurationSec: number;
    blackPixelThreshold: number;
  };
  abortSignal?: AbortSignal;
}

export interface MediaAnalysisProvider {
  readonly providerId: string;
  readonly version: string;
  readonly implementationKind: ProviderCapabilityEntry["implementationKind"];
  readonly deterministic: boolean;
  getAvailability(): {
    status: ProviderAvailabilityStatus;
    notes: string;
  };
  analyze(input: AnalyzeMediaInput): Promise<MediaAnalysisV1>;
}

export interface PlanReframeInput {
  assetId: string;
  sourceWidth: number;
  sourceHeight: number;
  rotationDeg: number;
  /** True when the decoder/Chromium already auto-applies container orientation metadata to sourceWidth x sourceHeight. */
  sourceAlreadyAutoOriented?: boolean;
  targetAspectRatio: TargetAspectRatio;
  targetWidth: number;
  targetHeight: number;
  durationMs?: number | null;
  preferredFitMode?: "auto" | "cover" | "contain";
  focalOverridePct?: { xPct: number; yPct: number } | null;
  safeAreaProtected?: boolean;
  mediaAnalysis?: MediaAnalysisV1 | null;
}

export interface ReframingFocusProvider {
  readonly providerId: string;
  readonly version: string;
  readonly implementationKind: ProviderCapabilityEntry["implementationKind"];
  readonly supportsActiveSubjectTracking: boolean;
  getAvailability(): {
    status: ProviderAvailabilityStatus;
    notes: string;
  };
  planReframe(input: PlanReframeInput): Promise<ReframePlanV1> | ReframePlanV1;
}

export interface SemanticAssetScoreInput {
  sceneText: string;
  sceneTopicTags: readonly string[];
  asset: {
    assetId: string;
    title: string;
    tags: readonly string[];
    description?: string;
    mediaKind: AssetRecord["mediaKind"];
  };
}

export interface SemanticAssetScoreResult {
  semanticScore: number; // 0..1
  reason: string;
}

export interface AssetSemanticMatcherProvider {
  readonly providerId: string;
  readonly version: string;
  readonly implementationKind: ProviderCapabilityEntry["implementationKind"];
  getAvailability(): {
    status: ProviderAvailabilityStatus;
    notes: string;
  };
  scoreMatch(input: SemanticAssetScoreInput): Promise<SemanticAssetScoreResult> | SemanticAssetScoreResult;
}

export interface EnhanceAudioInput {
  inputPath: string;
  outputPath: string;
  sampleRateHz: number;
  channels: 2;
  preset: "clean_voice" | "broadcast_warm" | "light_denoise";
  abortSignal?: AbortSignal;
}

export interface EnhanceAudioResult {
  outputPath: string;
  sha256: string;
  byteSize: number;
  providerId: string;
  filterChain: string;
  beforeMetrics: {
    integratedLufs: number;
    truePeakDbtp: number;
    noiseFloorDb: number | null;
  };
  afterMetrics: {
    integratedLufs: number;
    truePeakDbtp: number;
    noiseFloorDb: number | null;
  };
}

export interface AudioEnhancementProvider {
  readonly providerId: string;
  readonly version: string;
  readonly implementationKind: ProviderCapabilityEntry["implementationKind"];
  getAvailability(): {
    status: ProviderAvailabilityStatus;
    notes: string;
  };
  enhance(input: EnhanceAudioInput): Promise<EnhanceAudioResult>;
}

export interface DetectBeatsInput {
  audioPath: string;
  assetSha256: string;
  minBpm?: number;
  maxBpm?: number;
  abortSignal?: AbortSignal;
}

export interface BeatTempoProvider {
  readonly providerId: string;
  readonly version: string;
  readonly implementationKind: ProviderCapabilityEntry["implementationKind"];
  getAvailability(): {
    status: ProviderAvailabilityStatus;
    notes: string;
  };
  detectBeats(input: DetectBeatsInput): Promise<BeatAnalysisV1>;
}

export interface IntelligenceProviderRegistry {
  mediaAnalysis?: MediaAnalysisProvider;
  reframingFocus?: ReframingFocusProvider;
  assetSemanticMatcher?: AssetSemanticMatcherProvider;
  audioEnhancement?: AudioEnhancementProvider;
  beatTempo?: BeatTempoProvider;
}

export function buildProviderCapabilityReport(
  registry: IntelligenceProviderRegistry
): ProviderCapabilityEntry[] {
  const entries: ProviderCapabilityEntry[] = [];

  if (registry.mediaAnalysis) {
    const avail = registry.mediaAnalysis.getAvailability();
    entries.push({
      domain: "media_analysis",
      providerId: registry.mediaAnalysis.providerId,
      implementationKind: registry.mediaAnalysis.implementationKind,
      status: avail.status,
      integrationMode: "opt_in_pipeline",
      defaultEnabledInRender: false,
      version: registry.mediaAnalysis.version,
      supportsCpuOnly: true,
      deterministic: registry.mediaAnalysis.deterministic,
      notes: avail.notes,
    });
  }

  if (registry.reframingFocus) {
    const avail = registry.reframingFocus.getAvailability();
    entries.push({
      domain: "reframing_focus",
      providerId: registry.reframingFocus.providerId,
      implementationKind: registry.reframingFocus.implementationKind,
      status: avail.status,
      integrationMode: "opt_in_pipeline",
      defaultEnabledInRender: false,
      version: registry.reframingFocus.version,
      supportsCpuOnly: true,
      deterministic: true,
      notes: avail.notes,
    });
  }

  if (registry.assetSemanticMatcher) {
    const avail = registry.assetSemanticMatcher.getAvailability();
    entries.push({
      domain: "asset_matching",
      providerId: registry.assetSemanticMatcher.providerId,
      implementationKind: registry.assetSemanticMatcher.implementationKind,
      status: avail.status,
      integrationMode: "advisory_only",
      defaultEnabledInRender: false,
      version: registry.assetSemanticMatcher.version,
      supportsCpuOnly: true,
      deterministic: true,
      notes: avail.notes,
    });
  }

  if (registry.audioEnhancement) {
    const avail = registry.audioEnhancement.getAvailability();
    entries.push({
      domain: "audio_enhancement",
      providerId: registry.audioEnhancement.providerId,
      implementationKind: registry.audioEnhancement.implementationKind,
      status: avail.status,
      integrationMode: "opt_in_pipeline",
      defaultEnabledInRender: false,
      version: registry.audioEnhancement.version,
      supportsCpuOnly: true,
      deterministic: true,
      notes: avail.notes,
    });
  }

  if (registry.beatTempo) {
    const avail = registry.beatTempo.getAvailability();
    entries.push({
      domain: "beat_tempo",
      providerId: registry.beatTempo.providerId,
      implementationKind: registry.beatTempo.implementationKind,
      status: avail.status,
      integrationMode: "opt_in_pipeline",
      defaultEnabledInRender: false,
      version: registry.beatTempo.version,
      supportsCpuOnly: true,
      deterministic: true,
      notes: avail.notes,
    });
  }

  return entries;
}

export type { AssetMatchPlanV1 };
