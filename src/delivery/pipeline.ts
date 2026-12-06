import { getVerifiedAssetFilePath, type InspectMediaOptions } from "../assets/index.js";
import {
  LocalEnergyBeatProvider,
  enhanceAudioAssetAndPersist,
  trimAudioWithPlanAndPersist,
  type FfmpegExecutor,
} from "../audio/index.js";
import { compileAndPersistTimeline, type CompileTimelineSuccess } from "../compiler/index.js";
import {
  EngineProjectSpecV1Schema,
  type AssetMatchPlanV1,
  type BeatAnalysisV1,
  type BrandKitV1,
  type EngineProjectSpecV1,
  type MediaAnalysisV1,
  type PlatformTechnicalSpec,
  type ReframePlanV1,
  type SafeJsonValue,
  type SpeechAlignmentV1,
  type SpeechTrimPlanV1,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import { sha256Canonical } from "../core/hashing.js";
import type { SqliteDb } from "../db/connection.js";
import type { AssetRepository } from "../db/repositories/asset-repo.js";
import type { IntelligenceRepository } from "../db/repositories/intelligence-repo.js";
import type { ProjectRepository } from "../db/repositories/project-repo.js";
import type { StyleRepository } from "../db/repositories/style-repo.js";
import type { TimelineRecord, TimelineRepository } from "../db/repositories/timeline-repo.js";
import {
  DeterministicReframingFocusProvider,
  FfmpegLocalMediaAnalyzer,
  analyzeAndCacheMediaAsset,
  buildSilenceCompressionPlan,
  matchAssetsToScenes,
  planAssetReframe,
  remapSpeechAlignmentWithTrimPlan,
  type AssetSemanticMatcherProvider,
  type AudioEnhancementProvider,
  type BeatTempoProvider,
  type CandidateMatchAsset,
  type MatchSceneRequirement,
  type MediaAnalysisProvider,
  type ReframingFocusProvider,
} from "../intelligence/index.js";
import { evaluateTimelineContentQc, type TimelineContentQcResult } from "../qc/index.js";
import { resolveProductionProfile, type ProductionProfile, type SceneDefinition } from "../registry/index.js";
import {
  buildProfileStyleOverrides,
  inferAspectLabel,
  resolvePlatformPreset,
  type PlatformDeliveryKey,
} from "./profiles.js";

export interface Stage5PipelinePreparationResult {
  effectiveSpec: EngineProjectSpecV1;
  effectiveSpecSnapshotId: string;
  specWasDerived: boolean;
  effectiveSpeechAlignment: SpeechAlignmentV1 | null;
  effectiveSpeechAlignmentId: string | null;
  audioEnhancementResult: {
    applied: boolean;
    sourceAssetId: string;
    transformedAssetId: string;
    transformedSha256: string;
    preset: string;
    filterChain: string;
    skippedReason?: string;
  } | null;
  silenceCompressionResult: {
    applied: boolean;
    sourceAssetId: string;
    transformedAssetId: string;
    transformedSha256: string;
    trimPlan: SpeechTrimPlanV1;
    trimPlanHash: string;
    actualDurationMs: number;
    skippedReason?: string;
  } | null;
  beatAnalysisResult: BeatAnalysisV1 | null;
  reframePlansByAssetId: ReadonlyMap<string, ReframePlanV1>;
  analysesByAssetId: ReadonlyMap<string, MediaAnalysisV1>;
  preRenderQc: TimelineContentQcResult;
  compiled: {
    result: CompileTimelineSuccess;
    persistedTimeline: TimelineRecord;
    styleSnapshotId: string;
  };
}

/**
 * Integrated Stage 5 Opt-In Production Pipeline Orchestrator.
 *
 * When `spec.stage5Processing` flags are enabled explicitly, safely executes:
 * 1. Opt-in voice enhancement (`FfmpegLocalAudioEnhancer`) -> new content-addressed WAV asset
 * 2. Opt-in speech-aware silence compression (cached `silencedetect` -> `buildSilenceCompressionPlan`
 *    -> `trimAudioWithPlanAndPersist` -> `remapSpeechAlignmentWithTrimPlan` with full provenance)
 * 3. Opt-in cached media analysis (`FfmpegLocalMediaAnalyzer`) & smart reframing (`planAssetReframe`)
 * 4. Opt-in music/audio beat analysis (`LocalEnergyBeatProvider`) -> beat-aligned scene snapping
 * 5. Deterministic `compileAndPersistTimeline` + blocking `evaluateTimelineContentQc`
 *
 * All original assets, alignments, and spec snapshots remain immutable and untouched.
 */
export async function prepareAndCompileStage5Project(params: {
  db: SqliteDb;
  projectId: string;
  specSnapshotId: string;
  spec: EngineProjectSpecV1;
  speechAlignmentId?: string | null;
  speechAlignment?: SpeechAlignmentV1 | null;
  brandKit?: BrandKitV1 | null;
  platformKeyOverride?: PlatformDeliveryKey;
  profileIdOverride?: string;
  assetRepo: AssetRepository;
  projectRepo: ProjectRepository;
  intelligenceRepo: IntelligenceRepository;
  styleRepo: StyleRepository;
  timelineRepo: TimelineRepository;
  dataDir?: string;
  customStylePacks?: ReadonlyMap<string, import("../contracts/index.js").StylePackV1>;
  customProfiles?: ReadonlyMap<string, ProductionProfile>;
  customScenes?: ReadonlyMap<string, SceneDefinition>;
  ffmpegBin?: string;
  ffprobeOptions?: InspectMediaOptions;
  ffmpegExecutor?: FfmpegExecutor;
  providers?: {
    mediaAnalysis?: MediaAnalysisProvider;
    reframingFocus?: ReframingFocusProvider;
    audioEnhancement?: AudioEnhancementProvider;
    beatTempo?: BeatTempoProvider;
  };
  abortSignal?: AbortSignal;
}): Promise<Stage5PipelinePreparationResult> {
  let workingSpec: EngineProjectSpecV1 = EngineProjectSpecV1Schema.parse(params.spec);
  let specWasDerived = false;
  let workingAlignment: SpeechAlignmentV1 | null = params.speechAlignment ?? null;
  let workingAlignmentId: string | null = params.speechAlignmentId ?? null;

  const cfg = workingSpec.stage5Processing;
  const analysesByAssetId = new Map<string, MediaAnalysisV1>();
  const stage5Transforms: Record<string, SafeJsonValue> = {};

  const targetProfileId =
    params.profileIdOverride ?? workingSpec.output.productionProfileId;
  const profile = resolveProductionProfile(targetProfileId, params.customProfiles);

  const platformKey = params.platformKeyOverride ?? cfg?.platformPresetKey;
  const platformPreset = platformKey ? resolvePlatformPreset(platformKey) : null;

  const brandKit =
    params.brandKit ??
    (cfg?.brandKitId
      ? params.intelligenceRepo.getBrandKit(cfg.brandKitId, cfg.brandKitVersion)?.kit ?? null
      : null);

  if (targetProfileId !== workingSpec.output.productionProfileId || (brandKit && brandKit.baseStylePackId !== workingSpec.output.stylePackId)) {
    workingSpec = {
      ...workingSpec,
      output: {
        ...workingSpec.output,
        productionProfileId: profile.id,
        stylePackId: brandKit?.baseStylePackId ?? workingSpec.output.stylePackId,
      },
    };
    specWasDerived = true;
  }

  // Track already-processed asset SHA guards so retries do not double-enhance or double-trim
  let audioEnhancementResult: Stage5PipelinePreparationResult["audioEnhancementResult"] = null;
  let silenceCompressionResult: Stage5PipelinePreparationResult["silenceCompressionResult"] = null;

  const analyzer =
    params.providers?.mediaAnalysis ??
    new FfmpegLocalMediaAnalyzer({
      ffmpegBin: params.ffmpegBin,
      ffprobeOptions: params.ffprobeOptions,
      ffmpegExecutor: params.ffmpegExecutor,
    });

  // Step 1: Opt-in Audio Enhancement on narration audio before silence compression & mixing
  if (cfg?.audioEnhancement?.enabled && workingSpec.narration.audioAssetId) {
    const srcId = workingSpec.narration.audioAssetId;
    const { asset: srcAsset, filePath: srcPath } = await getVerifiedAssetFilePath(
      params.assetRepo,
      srcId,
      { dataDir: params.dataDir }
    );

    const priorEnhTag = workingAlignment?.transformProvenance?.audioProcessorVersion;
    if (priorEnhTag && priorEnhTag.includes("enhanced:")) {
      audioEnhancementResult = {
        applied: false,
        sourceAssetId: srcId,
        transformedAssetId: srcId,
        transformedSha256: srcAsset.sha256,
        preset: cfg.audioEnhancement.preset ?? "clean_voice",
        filterChain: "skipped_already_enhanced",
        skippedReason: "Narration asset already includes enhancement provenance.",
      };
    } else {
      const enhPreset = cfg.audioEnhancement.preset ?? "clean_voice";
      const enh = await enhanceAudioAssetAndPersist({
        inputPath: srcPath,
        preset: enhPreset,
        assetRepo: params.assetRepo,
        dataDir: params.dataDir,
        abortSignal: params.abortSignal,
        provider: params.providers?.audioEnhancement,
        ffprobeOptions: params.ffprobeOptions,
      });

      const newAsset = enh.transformedAsset;
      const newMeta = {
        engineAssetId: newAsset.id,
        sha256: newAsset.sha256,
        kind: "audio" as const,
        mimeType: newAsset.mimeType,
        durationMs: newAsset.durationMs ?? srcAsset.durationMs ?? 1,
        sampleRateHz: newAsset.sampleRateHz ?? 48000,
        channels: newAsset.channels ?? 2,
      };
      workingSpec = {
        ...workingSpec,
        resolvedAssets: {
          ...workingSpec.resolvedAssets,
          [newAsset.id]: newMeta,
        },
        narration: {
          ...workingSpec.narration,
          audioAssetId: newAsset.id,
        },
      };
      specWasDerived = true;

      if (workingAlignment) {
        workingAlignment = {
          ...workingAlignment,
          audioAssetSha256: newAsset.sha256,
          audioDurationMs: newMeta.durationMs,
        };
      }

      audioEnhancementResult = {
        applied: true,
        sourceAssetId: srcId,
        transformedAssetId: newAsset.id,
        transformedSha256: newAsset.sha256,
        preset: enhPreset,
        filterChain: enh.enhancement.filterChain,
      };
      stage5Transforms.audioEnhancement = {
        sourceAssetId: srcId,
        sourceSha256: srcAsset.sha256,
        transformedAssetId: newAsset.id,
        transformedSha256: newAsset.sha256,
        preset: enhPreset,
        filterChain: enh.enhancement.filterChain,
        beforeMetrics: enh.enhancement.beforeMetrics,
        afterMetrics: enh.enhancement.afterMetrics,
      };
    }
  }

  // Step 2: Opt-in Speech-Aware Silence Compression (physical FFmpeg trim + alignment remap)
  if (cfg?.silenceCompression?.enabled && workingSpec.narration.audioAssetId) {
    const srcId = workingSpec.narration.audioAssetId;
    if (workingAlignment?.transformProvenance?.kind === "silence_compressed") {
      silenceCompressionResult = {
        applied: false,
        sourceAssetId: srcId,
        transformedAssetId: srcId,
        transformedSha256: workingAlignment.audioAssetSha256,
        trimPlan: {
          schemaVersion: "speech-trim-plan.v1",
          originalDurationMs: workingAlignment.transformProvenance.sourceDurationMs,
          trimmedDurationMs: workingAlignment.transformProvenance.trimmedDurationMs,
          removedSilenceMs: workingAlignment.transformProvenance.removedSilenceMs,
          keepRegions: [],
          removedIntervals: [],
          preservedPauseCount: 0,
        },
        trimPlanHash: workingAlignment.transformProvenance.trimPlanHash,
        actualDurationMs: workingAlignment.audioDurationMs,
        skippedReason: "Alignment already carries silence_compressed provenance.",
      };
    } else {
      const { asset: srcAsset, filePath: srcPath } = await getVerifiedAssetFilePath(
        params.assetRepo,
        srcId,
        { dataDir: params.dataDir }
      );
      const cachedAudioAnalysis = await analyzeAndCacheMediaAsset({
        assetRepo: params.assetRepo,
        intelligenceRepo: params.intelligenceRepo,
        assetId: srcId,
        dataDir: params.dataDir,
        provider: analyzer,
        abortSignal: params.abortSignal,
      });
      analysesByAssetId.set(srcId, cachedAudioAnalysis.analysis);

      const durationMs =
        cachedAudioAnalysis.analysis.durationMs ?? srcAsset.durationMs ?? 0;
      const silences = cachedAudioAnalysis.analysis.audio?.silenceIntervalsMs ?? [];

      const trimPlan = buildSilenceCompressionPlan({
        durationMs,
        silenceIntervalsMs: silences,
        speechAlignment: workingAlignment,
        minRemovableSilenceMs: cfg.silenceCompression.minRemovableSilenceMs,
        targetCompressedGapMs: cfg.silenceCompression.targetCompressedGapMs,
        wordEdgePaddingMs: cfg.silenceCompression.wordEdgePaddingMs,
        phrasePausePolicy: cfg.silenceCompression.phrasePausePolicy,
        maxIntraPhrasePauseMs: cfg.silenceCompression.maxIntraPhrasePauseMs,
        protectedIntervalsMs: cfg.silenceCompression.protectedIntervalsMs,
      });

      const trimPlanHash = sha256Canonical(trimPlan).sha256;
      if (trimPlan.removedSilenceMs > 0 && trimPlan.keepRegions.length > 0 && trimPlan.trimmedDurationMs > 0) {
        const trimmed = await trimAudioWithPlanAndPersist({
          sourceAudioPath: srcPath,
          trimPlan,
          assetRepo: params.assetRepo,
          dataDir: params.dataDir,
          ffmpegBin: params.ffmpegBin,
          abortSignal: params.abortSignal,
          executor: params.ffmpegExecutor,
          ffprobeOptions: params.ffprobeOptions,
        });

        const newAudio = trimmed.transformedAsset;
        workingSpec = {
          ...workingSpec,
          resolvedAssets: {
            ...workingSpec.resolvedAssets,
            [newAudio.id]: {
              engineAssetId: newAudio.id,
              sha256: newAudio.sha256,
              kind: "audio",
              mimeType: newAudio.mimeType,
              durationMs: trimmed.actualDurationMs,
              sampleRateHz: trimmed.sampleRateHz,
              channels: trimmed.channels,
            },
          },
          narration: {
            ...workingSpec.narration,
            audioAssetId: newAudio.id,
            trimStartMs: 0,
            trimEndMs: null,
          },
        };
        specWasDerived = true;

        if (workingAlignment) {
          const processorVersion = audioEnhancementResult?.applied
            ? `5.1.0+enhanced:${audioEnhancementResult.preset}`
            : "5.1.0";
          workingAlignment = remapSpeechAlignmentWithTrimPlan(workingAlignment, trimPlan, {
            transformedAudio: {
              sourceAudioAssetId: srcId,
              transformedAudioAssetId: newAudio.id,
              transformedAudioSha256: newAudio.sha256,
              actualDurationMs: trimmed.actualDurationMs,
              trimPlanHash: trimmed.trimPlanHash,
              audioProcessorVersion: processorVersion,
            },
          });

          const alnHash = workingAlignment.alignmentInputHash ?? trimmed.trimPlanHash;
          const existingAln =
            params.timelineRepo.getSpeechAlignmentByInputHash(alnHash) ??
            params.timelineRepo.getSpeechAlignmentByLookup({
              audioAssetId: newAudio.id,
              scriptHash: workingAlignment.scriptHash,
              providerKind: workingAlignment.provider.providerKind,
              language: workingAlignment.language,
            });
          const meanConf = workingAlignment.quality.meanConfidence;
          const savedAln =
            existingAln ??
            params.timelineRepo.saveSpeechAlignment({
              audioAssetId: newAudio.id,
              scriptHash: workingAlignment.scriptHash,
              providerKind: workingAlignment.provider.providerKind,
              language: workingAlignment.language,
              alignmentJson: JSON.stringify(workingAlignment),
              wordCount: workingAlignment.words.length,
              meanConfidence: meanConf,
              alignmentInputHash: alnHash,
            });
          workingAlignmentId = savedAln.id;
        }

        silenceCompressionResult = {
          applied: true,
          sourceAssetId: srcId,
          transformedAssetId: newAudio.id,
          transformedSha256: newAudio.sha256,
          trimPlan,
          trimPlanHash: trimmed.trimPlanHash,
          actualDurationMs: trimmed.actualDurationMs,
        };
        stage5Transforms.silenceCompression = {
          sourceAssetId: srcId,
          sourceSha256: srcAsset.sha256,
          transformedAssetId: newAudio.id,
          transformedSha256: newAudio.sha256,
          trimPlanHash: trimmed.trimPlanHash,
          originalDurationMs: trimPlan.originalDurationMs,
          trimmedDurationMs: trimPlan.trimmedDurationMs,
          removedSilenceMs: trimPlan.removedSilenceMs,
          actualDurationMs: trimmed.actualDurationMs,
        };
      } else {
        silenceCompressionResult = {
          applied: false,
          sourceAssetId: srcId,
          transformedAssetId: srcId,
          transformedSha256: srcAsset.sha256,
          trimPlan,
          trimPlanHash,
          actualDurationMs: durationMs,
          skippedReason: "no_eligible_silence_removed",
        };
      }
    }
  }

  // Step 3: Opt-in Media Analysis & Smart Reframing
  const reframePlansByAssetId = new Map<string, ReframePlanV1>();
  if (cfg?.reframing?.enabled) {
    const reframer =
      params.providers?.reframingFocus ?? new DeterministicReframingFocusProvider();
    const targetAspect =
      profile.aspectRatioLabel ?? inferAspectLabel(profile.width, profile.height);

    const visualAssetIds = new Set<string>();
    for (const dir of workingSpec.sceneDirectives) {
      if (dir.sceneType === "media-asset-showcase" && typeof dir.props.assetId === "string") {
        visualAssetIds.add(dir.props.assetId);
      }
    }

    for (const assetId of [...visualAssetIds].sort()) {
      const analyzed = await analyzeAndCacheMediaAsset({
        assetRepo: params.assetRepo,
        intelligenceRepo: params.intelligenceRepo,
        assetId,
        dataDir: params.dataDir,
        provider: analyzer,
        abortSignal: params.abortSignal,
      });
      analysesByAssetId.set(assetId, analyzed.analysis);
      const vis = analyzed.analysis.visual;
      const plan = await planAssetReframe(
        {
          assetId,
          sourceWidth: vis?.displayWidth ?? workingSpec.resolvedAssets[assetId]?.width ?? profile.width,
          sourceHeight: vis?.displayHeight ?? workingSpec.resolvedAssets[assetId]?.height ?? profile.height,
          rotationDeg: vis?.rotationDeg ?? 0,
          sourceAlreadyAutoOriented: cfg.reframing.sourceAlreadyAutoOriented ?? true,
          targetAspectRatio: targetAspect,
          targetWidth: profile.width,
          targetHeight: profile.height,
          durationMs: analyzed.analysis.durationMs,
          preferredFitMode: cfg.reframing.preferredFitMode ?? "auto",
          focalOverridePct: cfg.reframing.focalOverridePct ?? null,
          safeAreaProtected: cfg.reframing.safeAreaProtected ?? true,
          mediaAnalysis: analyzed.analysis,
        },
        reframer
      );
      reframePlansByAssetId.set(assetId, plan);
    }

    if (reframePlansByAssetId.size > 0) {
      stage5Transforms.reframePlans = [...reframePlansByAssetId.values()].map((p) => ({
        assetId: p.assetId,
        strategy: p.strategy,
        fitMode: p.fitMode,
        objectPositionPct: p.objectPositionPct,
        rotationAppliedDeg: p.rotationAppliedDeg,
        cssRotationDeg: p.cssRotationDeg ?? 0,
        hasActiveSubjectTracking: p.hasActiveSubjectTracking,
      }));
    }
  }

  // Step 4: Opt-in Beat Detection on BGM or selected rhythm audio
  let beatAnalysisResult: BeatAnalysisV1 | null = null;
  if (cfg?.beatAlignment?.enabled) {
    const beatAudioId =
      cfg.beatAlignment.audioAssetId ??
      workingSpec.audioMix.bgm?.engineAssetId ??
      null;
    if (beatAudioId) {
      const { asset, filePath } = await getVerifiedAssetFilePath(
        params.assetRepo,
        beatAudioId,
        { dataDir: params.dataDir }
      );
      const beatProvider =
        params.providers?.beatTempo ??
        new LocalEnergyBeatProvider({
          ffmpegBin: params.ffmpegBin,
          ffmpegExecutor: params.ffmpegExecutor,
        });
      beatAnalysisResult = await beatProvider.detectBeats({
        audioPath: filePath,
        assetSha256: asset.sha256,
        abortSignal: params.abortSignal,
      });
      stage5Transforms.beatAnalysis = {
        audioAssetId: beatAudioId,
        estimatedBpm: beatAnalysisResult.estimatedBpm,
        confidence: beatAnalysisResult.confidence,
        tempoStability: beatAnalysisResult.tempoStability ?? "uncertain",
        beatsDetected: beatAnalysisResult.beatsMs.length,
      };
    }
  }

  // Persist derived spec_snapshot if any transformed audio or output profile/style was derived
  const effectiveSpecSnapshotId = specWasDerived
    ? params.projectRepo.createSpecSnapshot({
        projectId: params.projectId,
        spec: workingSpec,
      }).id
    : params.specSnapshotId;

  // Build style overrides & technical specs (adapting composition & safe areas whenever non-9:16 profile, brandKit, or platformPreset is used)
  const needsProfileCompositionAdapt =
    profile.width !== 1080 ||
    profile.height !== 1920 ||
    Boolean(profile.defaultCaptionPlacement);
  const styleOverrides =
    brandKit || platformPreset || needsProfileCompositionAdapt
      ? buildProfileStyleOverrides({
          profile,
          platformPreset,
          brandKit,
        })
      : undefined;

  const platformTechnicalSpec: PlatformTechnicalSpec | undefined = platformPreset
    ? {
        platformKey: platformPreset.platformKey,
        recommendedCrf: platformPreset.technicalSpec.recommendedCrf,
        audioBitrate: platformPreset.technicalSpec.audioBitrate,
        targetIntegratedLufs:
          profile.targetIntegratedLufs ?? platformPreset.technicalSpec.targetIntegratedLufs,
        maxTruePeakDbtp:
          profile.targetTruePeakDbtp ?? platformPreset.technicalSpec.maxTruePeakDbtp,
      }
    : undefined;

  const brandOverlay =
    cfg?.brandOverlay ??
    (brandKit?.logoOverlay &&
    (brandKit.logoOverlay.assetId !== null || brandKit.logoOverlay.labelText !== null)
      ? {
          ...(brandKit.logoOverlay.assetId !== null
            ? { logoAssetId: brandKit.logoOverlay.assetId }
            : {}),
          ...(brandKit.logoOverlay.labelText !== null
            ? { labelText: brandKit.logoOverlay.labelText }
            : {}),
          corner: brandKit.logoOverlay.corner,
          opacity: brandKit.logoOverlay.opacity,
          sizePx: brandKit.logoOverlay.sizePx,
        }
      : undefined);

  const captionStyleExtended =
    cfg?.captionStyleExtended ??
    (brandKit
      ? {
          animation: brandKit.captionStyle.animation,
          textOutlinePx: brandKit.captionStyle.textOutlinePx,
          textOutlineColor: brandKit.captionStyle.textOutlineColor,
          boxShadowEnabled: brandKit.captionStyle.boxShadowEnabled,
          ...(brandKit.captionStyle.emphasisKeywords.length > 0
            ? { emphasisKeywords: brandKit.captionStyle.emphasisKeywords }
            : {}),
        }
      : undefined);

  const motionPreset =
    cfg?.defaultMotionPreset ??
    brandKit?.defaultMotionPreset ??
    profile.defaultMotionPreset;

  const compiled = compileAndPersistTimeline({
    db: params.db,
    styleRepo: params.styleRepo,
    timelineRepo: params.timelineRepo,
    projectId: params.projectId,
    specSnapshotId: effectiveSpecSnapshotId,
    speechAlignmentId: workingAlignmentId,
    compileInput: {
      spec: workingSpec,
      speechAlignment: workingAlignment,
      speechAlignmentId: workingAlignmentId,
      styleOverrides,
      customStylePacks: params.customStylePacks,
      customProfiles: params.customProfiles,
      customScenes: params.customScenes,
      ...(motionPreset
        ? { motionPresetOverride: motionPreset, applyProfileDefaultMotionPreset: true }
        : {}),
      ...(brandOverlay ? { brandOverlay } : {}),
      ...(captionStyleExtended ? { captionStyleExtended } : {}),
      ...(platformTechnicalSpec ? { platformTechnicalSpec } : {}),
      ...(beatAnalysisResult ? { beatAnalysis: beatAnalysisResult } : {}),
      ...(reframePlansByAssetId.size > 0 ? { reframePlansByAssetId } : {}),
      ...(Object.keys(stage5Transforms).length > 0
        ? { stage5Transformations: stage5Transforms }
        : {}),
    },
  });

  const verifiedImageAssetIds = new Set<string>();
  if (brandOverlay?.logoAssetId) {
    const logoAsset = params.assetRepo.getAssetById(brandOverlay.logoAssetId);
    if (logoAsset?.mediaKind === "image") {
      verifiedImageAssetIds.add(logoAsset.id);
    }
  }

  // Pre-render timeline/content QC
  const preRenderQc = evaluateTimelineContentQc({
    ir: compiled.result.ir,
    spec: workingSpec,
    style: compiled.result.resolvedStyle.resolved,
    profile,
    brandOverlay: brandOverlay ?? null,
    verifiedImageAssetIds,
    analysesByAssetId,
    creativeExceptions: cfg?.preRenderQc,
  });

  if ((cfg?.preRenderQc?.enforce ?? true) && !preRenderQc.passed) {
    throw new EngineError({
      code: "ERR_QC_FAILED",
      category: "qc",
      stage: "qc_verify",
      retryable: false,
      message: `Stage 5 pipeline pre-render content QC failed (${preRenderQc.errors.join("; ")})`,
      details: { checks: preRenderQc.checks },
    });
  }

  return {
    effectiveSpec: workingSpec,
    effectiveSpecSnapshotId,
    specWasDerived,
    effectiveSpeechAlignment: workingAlignment,
    effectiveSpeechAlignmentId: workingAlignmentId,
    audioEnhancementResult,
    silenceCompressionResult,
    beatAnalysisResult,
    reframePlansByAssetId,
    analysesByAssetId,
    preRenderQc,
    compiled,
  };
}

/**
 * Advisory asset matcher wrapper for an `EngineProjectSpecV1`.
 * Never mutates editorial specs or assigned assets; returns recommendations, coverage gaps,
 * reuse warnings, and an explicit helper `applyAcceptedAssetRecommendations()` when a
 * caller/editor explicitly accepts specific recommendations into a new immutable spec snapshot.
 */
export async function adviseAssetMatchesForSpec(params: {
  spec: EngineProjectSpecV1;
  candidates: readonly CandidateMatchAsset[];
  semanticProvider?: AssetSemanticMatcherProvider;
  customProfiles?: ReadonlyMap<string, ProductionProfile>;
}): Promise<{
  plan: AssetMatchPlanV1;
  applyAcceptedRecommendations: (
    acceptedBySceneId: ReadonlyMap<string, string>
  ) => EngineProjectSpecV1;
}> {
  const profile = resolveProductionProfile(
    params.spec.output.productionProfileId,
    params.customProfiles
  );
  const targetAspectRatio = profile.width / profile.height;
  const segById = new Map(params.spec.segments.map((s) => [s.segmentId, s]));
  const candById = new Map(params.candidates.map((c) => [c.asset.id, c]));

  const reqs: MatchSceneRequirement[] = params.spec.sceneDirectives.map((dir, i) => {
    const firstSeg = segById.get(dir.sourceSegmentIds[0]!);
    const estDur = dir.timingAnchor.kind === "explicit_ms"
      ? dir.timingAnchor.durationMs
      : dir.sourceSegmentIds.reduce((sum, id) => sum + (segById.get(id)?.estimatedDurationMs ?? 0), 0) || 2500;
    const assigned = typeof dir.props.assetId === "string" ? dir.props.assetId : null;
    const requiresVisual = dir.sceneType === "media-asset-showcase" || dir.sceneType === "collage-grid-scene";
    return {
      sceneId: `scn_${String(i + 1).padStart(3, "0")}_${dir.directiveId}`,
      segmentIds: [...dir.sourceSegmentIds],
      segmentMode: firstSeg?.mode ?? "b_roll",
      sceneType: dir.sceneType,
      textContent: `${firstSeg?.narrationText ?? ""} ${firstSeg?.visualDirection ?? ""} ${firstSeg?.onScreenText ?? ""}`.trim(),
      expectedDurationMs: estDur,
      targetAspectRatio,
      currentAssignedAssetId: assigned,
      requiresVisualAsset: requiresVisual,
    };
  });

  const plan = await matchAssetsToScenes({
    scenes: reqs,
    candidates: params.candidates,
    semanticProvider: params.semanticProvider,
  });

  const applyAcceptedRecommendations = (
    acceptedBySceneId: ReadonlyMap<string, string>
  ): EngineProjectSpecV1 => {
    const nextResolved = { ...params.spec.resolvedAssets };
    const nextDirectives = params.spec.sceneDirectives.map((dir, idx) => {
      const scnId = reqs[idx]!.sceneId;
      const acceptedAssetId = acceptedBySceneId.get(scnId) ?? acceptedBySceneId.get(dir.directiveId);
      if (!acceptedAssetId) return dir;
      const cand = candById.get(acceptedAssetId);
      if (!cand || (cand.asset.mediaKind !== "image" && cand.asset.mediaKind !== "video")) {
        throw new EngineError({
          code: "ERR_ASSET_MISSING",
          category: "asset_integrity",
          stage: "timeline_compiler",
          retryable: false,
          message: `Accepted asset '${acceptedAssetId}' is not a valid image/video candidate.`,
        });
      }
      nextResolved[cand.asset.id] = {
        engineAssetId: cand.asset.id,
        sha256: cand.asset.sha256,
        kind: cand.asset.mediaKind,
        mimeType: cand.asset.mimeType,
        ...(cand.asset.durationMs !== null ? { durationMs: cand.asset.durationMs } : {}),
        ...(cand.asset.width !== null ? { width: cand.asset.width } : {}),
        ...(cand.asset.height !== null ? { height: cand.asset.height } : {}),
      };
      return {
        ...dir,
        props: {
          ...dir.props,
          assetId: cand.asset.id,
        },
      };
    });

    return EngineProjectSpecV1Schema.parse({
      ...params.spec,
      resolvedAssets: nextResolved,
      sceneDirectives: nextDirectives,
    });
  };

  return { plan, applyAcceptedRecommendations };
}
