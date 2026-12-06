import type { InspectMediaOptions } from "../assets/index.js";
import type { FfmpegExecutor } from "../audio/ffmpeg-exec.js";
import type {
  BrandKitV1,
  CaptionStyleExtendedConfig,
  EngineProjectSpecV1,
  PlatformTechnicalSpec,
  RenderBrandOverlayConfig,
  SpeechAlignmentV1,
  TimelineIRV1,
} from "../contracts/index.js";
import { withTransaction, type SqliteDb } from "../db/connection.js";
import type { AssetRepository } from "../db/repositories/asset-repo.js";
import type { IntelligenceRepository } from "../db/repositories/intelligence-repo.js";
import type { JobRepository } from "../db/repositories/job-repo.js";
import type { ProjectRepository } from "../db/repositories/project-repo.js";
import type { StyleRepository } from "../db/repositories/style-repo.js";
import type { TimelineRepository } from "../db/repositories/timeline-repo.js";
import { compileProjectTimeline, type CompileTimelineInput } from "../compiler/index.js";
import { resolveProductionProfile, type ProductionProfile, type SceneDefinition } from "../registry/index.js";
import { executeRenderJob, type ExecuteRenderJobResult, type LocalFontFaceSpec, type RemotionExecutor } from "../render/index.js";
import { resolveStylePack } from "../styles/index.js";
import {
  buildProfileStyleOverrides,
  resolvePlatformPreset,
  type PlatformDeliveryKey,
} from "./profiles.js";

export interface CompiledDeliveryVariant {
  platformKey: PlatformDeliveryKey;
  profileId: string;
  timelineId: string;
  inputContentHash: string;
  irHash: string;
  styleHash: string;
  speechAlignmentId: string | null;
  ir: TimelineIRV1;
  width: number;
  height: number;
  status: "compiled";
  reusedTimeline: boolean;
}

export interface RenderedDeliveryVariant extends CompiledDeliveryVariant {
  renderStatus: "rendered" | "failed";
  jobId: string;
  renderResult: ExecuteRenderJobResult;
}

function deriveBrandOverlayFromKit(
  brandKit?: BrandKitV1 | null
): RenderBrandOverlayConfig | null {
  if (!brandKit?.logoOverlay) return null;
  if (!brandKit.logoOverlay.assetId && !brandKit.logoOverlay.labelText) return null;
  return {
    ...(brandKit.logoOverlay.assetId !== null
      ? { logoAssetId: brandKit.logoOverlay.assetId }
      : {}),
    ...(brandKit.logoOverlay.labelText !== null
      ? { labelText: brandKit.logoOverlay.labelText }
      : {}),
    corner: brandKit.logoOverlay.corner,
    opacity: brandKit.logoOverlay.opacity,
    sizePx: brandKit.logoOverlay.sizePx,
  };
}

function deriveCaptionExtFromKit(
  brandKit?: BrandKitV1 | null
): CaptionStyleExtendedConfig | null {
  if (!brandKit) return null;
  return {
    animation: brandKit.captionStyle.animation,
    textOutlinePx: brandKit.captionStyle.textOutlinePx,
    textOutlineColor: brandKit.captionStyle.textOutlineColor,
    boxShadowEnabled: brandKit.captionStyle.boxShadowEnabled,
    ...(brandKit.captionStyle.emphasisKeywords.length > 0
      ? { emphasisKeywords: brandKit.captionStyle.emphasisKeywords }
      : {}),
  };
}

/**
 * Compiles one or more platform/aspect-ratio delivery variants from an
 * `EngineProjectSpecV1` and optional `SpeechAlignmentV1`.
 *
 * NOTE: This function ONLY compiles timelines (`status: "compiled"`). It never
 * marks a variant as `"rendered"` — use `renderPlatformDeliveryVariants()` to execute renders.
 *
 * Reuses an existing persisted timeline row ONLY when canonical `inputContentHash`,
 * `irHash`, and `speechAlignmentId` match identically across every output-affecting input.
 */
export function compilePlatformDeliveryVariants(params: {
  db: SqliteDb;
  projectId: string;
  specSnapshotId: string;
  speechAlignmentId?: string | null;
  speechAlignment?: SpeechAlignmentV1 | null;
  spec: EngineProjectSpecV1;
  styleRepo: StyleRepository;
  timelineRepo: TimelineRepository;
  intelligenceRepo: IntelligenceRepository;
  brandKit?: BrandKitV1 | null;
  brandKitDbId?: string | null;
  customProfiles?: ReadonlyMap<string, ProductionProfile>;
  targets: Array<{
    platformKey: PlatformDeliveryKey;
    profileId?: string;
    technicalSpecOverride?: Partial<Omit<PlatformTechnicalSpec, "platformKey">>;
  }>;
}): CompiledDeliveryVariant[] {
  const results: CompiledDeliveryVariant[] = [];
  const speechAlignmentId = params.speechAlignmentId ?? null;

  for (const target of params.targets) {
    const preset = resolvePlatformPreset(target.platformKey);
    const profileId = target.profileId ?? preset.defaultProfileId;
    const profile = resolveProductionProfile(profileId, params.customProfiles);

    const platformTechnicalSpec: PlatformTechnicalSpec = {
      platformKey: preset.platformKey,
      recommendedCrf:
        target.technicalSpecOverride?.recommendedCrf ?? preset.technicalSpec.recommendedCrf,
      audioBitrate:
        target.technicalSpecOverride?.audioBitrate ?? preset.technicalSpec.audioBitrate,
      targetIntegratedLufs:
        target.technicalSpecOverride?.targetIntegratedLufs ??
        profile.targetIntegratedLufs ??
        preset.technicalSpec.targetIntegratedLufs,
      maxTruePeakDbtp:
        target.technicalSpecOverride?.maxTruePeakDbtp ??
        profile.targetTruePeakDbtp ??
        preset.technicalSpec.maxTruePeakDbtp,
    };

    const variantSpec: EngineProjectSpecV1 = {
      ...params.spec,
      output: {
        ...params.spec.output,
        productionProfileId: profile.id,
        stylePackId: params.brandKit?.baseStylePackId ?? params.spec.output.stylePackId,
      },
    };

    const styleOverrides = buildProfileStyleOverrides({
      profile,
      platformPreset: preset,
      brandKit: params.brandKit,
    });

    const { basePack, snapshot: expectedStyleSnapshot } = resolveStylePack({
      stylePackId: variantSpec.output.stylePackId,
      overrides: styleOverrides,
      expectedComposition: { width: profile.width, height: profile.height },
    });

    const brandOverlay =
      deriveBrandOverlayFromKit(params.brandKit) ??
      params.spec.stage5Processing?.brandOverlay ??
      null;
    const captionStyleExtended =
      deriveCaptionExtFromKit(params.brandKit) ??
      params.spec.stage5Processing?.captionStyleExtended ??
      null;
    const motionPreset =
      params.brandKit?.defaultMotionPreset ??
      params.spec.stage5Processing?.defaultMotionPreset ??
      profile.defaultMotionPreset;

    const compileInput: CompileTimelineInput = {
      spec: variantSpec,
      speechAlignment: params.speechAlignment ?? null,
      speechAlignmentId,
      styleOverrides,
      resolvedStyleSnapshot: expectedStyleSnapshot,
      customProfiles: params.customProfiles,
      ...(motionPreset
        ? { motionPresetOverride: motionPreset, applyProfileDefaultMotionPreset: true }
        : {}),
      ...(brandOverlay ? { brandOverlay } : {}),
      ...(captionStyleExtended ? { captionStyleExtended } : {}),
      platformTechnicalSpec,
    };

    const pureCompiled = compileProjectTimeline(compileInput);
    if (!pureCompiled.ok) {
      throw pureCompiled.errors[0]!;
    }

    const existing = params.timelineRepo
      .listTimelinesByProject(params.projectId)
      .find(
        (t) =>
          t.specSnapshotId === params.specSnapshotId &&
          (t.speechAlignmentId ?? null) === speechAlignmentId &&
          t.inputContentHash === pureCompiled.inputContentHash &&
          t.irHash === pureCompiled.irHash
      );

    let timelineId: string;
    let ir: TimelineIRV1;
    let irHash: string;
    let reusedTimeline = false;

    if (existing) {
      timelineId = existing.id;
      ir = existing.ir;
      irHash = existing.irHash;
      reusedTimeline = true;
    } else {
      const saved = withTransaction(params.db, () => {
        const persistedStyle = params.styleRepo.saveOrGetStyleSnapshot({
          basePack,
          snapshot: expectedStyleSnapshot,
        });
        const persistedTimeline = params.timelineRepo.saveTimeline({
          projectId: params.projectId,
          specSnapshotId: params.specSnapshotId,
          speechAlignmentId,
          styleSnapshotId: persistedStyle.id,
          styleHash: persistedStyle.styleHash,
          ir: pureCompiled.ir,
        });
        return persistedTimeline;
      });
      timelineId = saved.id;
      ir = pureCompiled.ir;
      irHash = pureCompiled.irHash;
    }

    params.intelligenceRepo.upsertPlatformVariant({
      projectId: params.projectId,
      platformKey: target.platformKey,
      profileId: profile.id,
      timelineId,
      brandKitId: params.brandKitDbId ?? null,
      status: "compiled",
    });

    results.push({
      platformKey: target.platformKey,
      profileId: profile.id,
      timelineId,
      inputContentHash: pureCompiled.inputContentHash,
      irHash,
      styleHash: expectedStyleSnapshot.styleHash,
      speechAlignmentId,
      ir,
      width: ir.video.width,
      height: ir.video.height,
      status: "compiled",
      reusedTimeline,
    });
  }

  return results;
}

/**
 * Renders compiled platform delivery variants through the full Stage 3/5 job runner,
 * persisting each MP4 output, independent QC report, render receipt, and marking
 * `platform_delivery_variants.status` as `'rendered'` ONLY upon receipt commit.
 */
export async function renderPlatformDeliveryVariants(params: {
  variants: readonly CompiledDeliveryVariant[];
  projectId: string;
  jobRepo: JobRepository;
  projectRepo: ProjectRepository;
  timelineRepo: TimelineRepository;
  assetRepo: AssetRepository;
  styleRepo: StyleRepository;
  intelligenceRepo: IntelligenceRepository;
  dataDir?: string;
  brandKitDbId?: string | null;
  ffmpegBin?: string;
  ffprobeBin?: string;
  ffmpegExecutor?: FfmpegExecutor;
  remotionEntryPoint?: string;
  remotionExecutor?: RemotionExecutor;
  ffprobeOptions?: InspectMediaOptions;
  customScenes?: ReadonlyMap<string, SceneDefinition>;
  customProfiles?: ReadonlyMap<string, ProductionProfile>;
  customFonts?: ReadonlyMap<string, readonly Omit<LocalFontFaceSpec, "publicRelPath">[]>;
  abortSignal?: AbortSignal;
}): Promise<RenderedDeliveryVariant[]> {
  const rendered: RenderedDeliveryVariant[] = [];

  for (const variant of params.variants) {
    const job = params.jobRepo.enqueueJob({
      timelineId: variant.timelineId,
      outputDir: `renders/${params.projectId}/${variant.platformKey}-${variant.profileId}`,
    });

    const execRes = await executeRenderJob({
      jobId: job.id,
      jobRepo: params.jobRepo,
      projectRepo: params.projectRepo,
      timelineRepo: params.timelineRepo,
      assetRepo: params.assetRepo,
      styleRepo: params.styleRepo,
      dataDir: params.dataDir,
      ffmpegBin: params.ffmpegBin,
      ffprobeBin: params.ffprobeBin,
      ffmpegExecutor: params.ffmpegExecutor,
      remotionEntryPoint: params.remotionEntryPoint,
      remotionExecutor: params.remotionExecutor,
      ffprobeOptions: params.ffprobeOptions,
      customScenes: params.customScenes,
      customProfiles: params.customProfiles,
      customFonts: params.customFonts,
      abortSignal: params.abortSignal,
    });

    const succeeded = execRes.status === "succeeded";
    params.intelligenceRepo.upsertPlatformVariant({
      projectId: params.projectId,
      platformKey: variant.platformKey,
      profileId: variant.profileId,
      timelineId: variant.timelineId,
      jobId: execRes.job.id,
      brandKitId: params.brandKitDbId ?? null,
      status: succeeded ? "rendered" : "failed",
    });

    rendered.push({
      ...variant,
      renderStatus: succeeded ? "rendered" : "failed",
      jobId: execRes.job.id,
      renderResult: execRes,
    });
  }

  return rendered;
}
