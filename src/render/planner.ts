import { z } from "zod";
import {
  StylePackV1Schema,
  TimelineIRV1Schema,
  type StylePackV1,
  type TimelineIRV1,
} from "../contracts/index.js";
import { verifyStoredAsset, resolveEngineDataDir, resolveSafeContainedPath, type InspectMediaOptions } from "../assets/index.js";
import { EngineError } from "../core/errors.js";
import { hashTimelineIrPayload, sha256Canonical } from "../core/hashing.js";
import type { AssetRepository, AssetRecord } from "../db/repositories/asset-repo.js";
import type { StyleRepository } from "../db/repositories/style-repo.js";
import { validateSceneDirectiveAgainstRegistry, type SceneDefinition } from "../registry/index.js";
import { listBuiltInStylePacks } from "../styles/index.js";
import type { ReelCompositionInputProps } from "../remotion/types.js";
import { resolveAndVerifyStyleFonts, type LocalFontFaceSpec } from "./fonts.js";

export const STAGE3_RENDERER_VERSION = "3.0.0" as const;

export const SUPPORTED_STAGE3_SCENE_TYPES = [
  "hook-kinetic-title",
  "narration-caption-card",
  "infographic-process-steps",
  "metric-highlight",
  "data-stat-comparison",
  "media-asset-showcase",
  "text-emphasis-card",
  "pause-beat",
  "cta-endcard",
] as const;

export const SUPPORTED_BUILT_IN_SCENE_TYPES = [
  ...SUPPORTED_STAGE3_SCENE_TYPES,
  "data-chart-scene",
  "collage-grid-scene",
  "location-badge-card",
] as const;

export const EncodingConfigSchema = z.strictObject({
  videoCodec: z.literal("libx264").default("libx264"),
  audioCodec: z.literal("aac").default("aac"),
  pixelFormat: z.enum(["yuv420p", "yuv444p"]).default("yuv420p"),
  crf: z.number().int().min(0).max(51).default(18),
  imageFormat: z.enum(["jpeg", "png"]).default("jpeg"),
  audioBitrate: z.string().regex(/^\d+k$/).default("192k"),
  loudnormEnabled: z.boolean().default(true),
  loudnormTwoPass: z.boolean().default(true),
  remotionConcurrency: z.number().int().min(1).max(8).default(2),
  renderTimeoutMs: z.number().int().min(5000).max(1_800_000).default(180_000),
  ffmpegTimeoutMs: z.number().int().min(1000).max(600_000).default(60_000),
});
export type EncodingConfig = z.infer<typeof EncodingConfigSchema>;

export interface ResolvedMediaDependency {
  engineAssetId: string;
  sha256: string;
  mediaKind: AssetRecord["mediaKind"];
  mimeType: string;
  storageAbsPath: string;
  stagedFilename: string;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

export interface RenderPlanV1 {
  planVersion: "render-plan.v1";
  rendererVersion: string;
  renderInputHash: string;
  ir: TimelineIRV1;
  styleSnapshotId: string | null;
  styleHash: string;
  style: StylePackV1;
  fonts: LocalFontFaceSpec[];
  visualAssetMap: Map<string, ResolvedMediaDependency>;
  audioAssetMap: Map<string, ResolvedMediaDependency>;
  allAssets: ResolvedMediaDependency[];
  encoding: EncodingConfig;
  brandOverlay?: ReelCompositionInputProps["brandOverlay"];
  captionStyleExtended?: ReelCompositionInputProps["captionStyleExtended"];
  creativeExceptions?: {
    allowCreativeBlackOrFreeze?: boolean;
    allowIntentionalLetterbox?: boolean;
    allowAssetRepetition?: boolean;
  };
}

/**
 * Concurrency semaphore bounding simultaneous Chrome/Remotion render execution
 * cleanly on CPU-only Windows hosts.
 */
export class RenderResourceLimiter {
  private active = 0;

  constructor(readonly maxConcurrentJobs: number = 1) {
    if (!Number.isInteger(maxConcurrentJobs) || maxConcurrentJobs <= 0) {
      throw new EngineError({
        code: "ERR_CONCURRENCY_LIMIT_EXCEEDED",
        category: "render",
        stage: "video_render",
        retryable: false,
        message: `maxConcurrentJobs must be a positive integer, got ${maxConcurrentJobs}.`,
      });
    }
  }

  get activeCount(): number {
    return this.active;
  }

  acquire(): void {
    if (this.active >= this.maxConcurrentJobs) {
      throw new EngineError({
        code: "ERR_CONCURRENCY_LIMIT_EXCEEDED",
        category: "render",
        stage: "video_render",
        retryable: true,
        message: `Render concurrency limit (${this.active}/${this.maxConcurrentJobs}) reached; retry once an active render completes.`,
        details: { active: this.active, maxConcurrentJobs: this.maxConcurrentJobs },
      });
    }
    this.active += 1;
  }

  release(): void {
    if (this.active > 0) {
      this.active -= 1;
    }
  }
}

function extensionFromMimeType(mimeType: string, kind: AssetRecord["mediaKind"]): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("png")) return ".png";
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("gif")) return ".gif";
  if (lower.includes("quicktime")) return ".mov";
  if (lower.includes("webm")) return ".webm";
  if (lower.includes("matroska")) return ".mkv";
  if (lower.includes("mp4")) return kind === "audio" ? ".m4a" : ".mp4";
  if (lower.includes("wav")) return ".wav";
  if (lower.includes("mpeg")) return ".mp3";
  if (lower.includes("aac")) return ".aac";
  if (lower.includes("flac")) return ".flac";
  if (lower.includes("ogg")) return ".ogg";
  return kind === "image" ? ".png" : kind === "video" ? ".mp4" : ".wav";
}

/**
 * Validates `TimelineIRV1`, resolves immutable `StylePackV1` snapshot, verifies every
 * visual & audio asset on disk (DB metadata, byte size, SHA-256, and FFprobe integrity),
 * verifies fonts cleanly, and computes deterministic `renderInputHash`.
 */
export async function buildValidatedRenderPlan(input: {
  ir: TimelineIRV1;
  assetRepo: AssetRepository;
  styleRepo?: StyleRepository;
  dataDir?: string;
  styleSnapshotId?: string | null;
  explicitStyle?: StylePackV1;
  encoding?: Partial<EncodingConfig>;
  customScenes?: ReadonlyMap<string, SceneDefinition>;
  supportedSceneTypes?: ReadonlySet<string>;
  customFonts?: ReadonlyMap<string, readonly Omit<LocalFontFaceSpec, "publicRelPath">[]>;
  ffprobeOptions?: InspectMediaOptions;
  verifyAssetsWithFfprobe?: boolean;
  brandOverlay?: ReelCompositionInputProps["brandOverlay"];
  captionStyleExtended?: ReelCompositionInputProps["captionStyleExtended"];
  creativeExceptions?: {
    allowCreativeBlackOrFreeze?: boolean;
    allowIntentionalLetterbox?: boolean;
    allowAssetRepetition?: boolean;
  };
}): Promise<RenderPlanV1> {
  // 1. Validate TimelineIRV1 contract & irHash
  const parsedIr = TimelineIRV1Schema.safeParse(input.ir);
  if (!parsedIr.success) {
    throw new EngineError({
      code: "ERR_RENDER_PLAN_INVALID",
      category: "validation",
      stage: "timeline_compiler",
      retryable: false,
      message: `TimelineIRV1 failed pre-render validation: ${parsedIr.error.message}`,
    });
  }
  const ir = parsedIr.data;
  if (!ir.determinism.irHash) {
    throw new EngineError({
      code: "ERR_RENDER_PLAN_INVALID",
      category: "validation",
      stage: "timeline_compiler",
      retryable: false,
      message: "TimelineIRV1 is missing computed determinism.irHash.",
    });
  }
  const recomputedIrHash = hashTimelineIrPayload(ir).sha256;
  if (recomputedIrHash !== ir.determinism.irHash) {
    throw new EngineError({
      code: "ERR_RENDER_PLAN_INVALID",
      category: "validation",
      stage: "timeline_compiler",
      retryable: false,
      message: `TimelineIRV1 irHash mismatch (expected '${recomputedIrHash}', got '${ir.determinism.irHash}').`,
    });
  }

  // 2. Resolve & verify immutable style snapshot
  let resolvedStyle: StylePackV1 | null = null;
  let resolvedStyleHash = ir.video.styleHash ?? "";
  let resolvedStyleSnapshotId: string | null = input.styleSnapshotId ?? null;

  if (input.explicitStyle) {
    resolvedStyle = StylePackV1Schema.parse(input.explicitStyle);
    if (!resolvedStyleHash) {
      resolvedStyleHash = sha256Canonical(resolvedStyle).sha256;
    }
  } else if (input.styleRepo && input.styleSnapshotId) {
    const persisted = input.styleRepo.getStyleSnapshotById(input.styleSnapshotId);
    if (!persisted) {
      throw new EngineError({
        code: "ERR_STYLE_PACK_NOT_FOUND",
        category: "validation",
        stage: "video_render",
        retryable: false,
        message: `StyleSnapshot '${input.styleSnapshotId}' was not found.`,
      });
    }
    if (ir.video.styleHash && persisted.styleHash !== ir.video.styleHash) {
      throw new EngineError({
        code: "ERR_INVALID_STYLE_PACK",
        category: "validation",
        stage: "video_render",
        retryable: false,
        message: `StyleSnapshot hash '${persisted.styleHash}' disagrees with TimelineIR video.styleHash '${ir.video.styleHash}'.`,
      });
    }
    resolvedStyle = StylePackV1Schema.parse(persisted.resolvedStyle);
    resolvedStyleHash = persisted.styleHash;
  } else if (input.styleRepo && ir.video.styleHash) {
    const byHash = input.styleRepo.getStyleSnapshotByHash(ir.video.styleHash);
    if (!byHash) {
      throw new EngineError({
        code: "ERR_STYLE_PACK_NOT_FOUND",
        category: "validation",
        stage: "video_render",
        retryable: false,
        message: `No persisted StyleSnapshot found for video.styleHash '${ir.video.styleHash}'.`,
      });
    }
    resolvedStyle = StylePackV1Schema.parse(byHash.resolvedStyle);
    resolvedStyleHash = byHash.styleHash;
    resolvedStyleSnapshotId = byHash.id;
  } else {
    const builtIn = listBuiltInStylePacks().find((p) => p.id === ir.video.stylePackId);
    if (!builtIn) {
      throw new EngineError({
        code: "ERR_STYLE_PACK_NOT_FOUND",
        category: "validation",
        stage: "video_render",
        retryable: false,
        message: `StylePack '${ir.video.stylePackId}' not found and no immutable StyleSnapshot was provided.`,
      });
    }
    resolvedStyle = builtIn;
    resolvedStyleHash = ir.video.styleHash ?? sha256Canonical(builtIn).sha256;
  }

  if (
    resolvedStyle.composition.width !== ir.video.width ||
    resolvedStyle.composition.height !== ir.video.height
  ) {
    throw new EngineError({
      code: "ERR_RENDER_PLAN_INVALID",
      category: "validation",
      stage: "video_render",
      retryable: false,
      message: `Style composition (${resolvedStyle.composition.width}x${resolvedStyle.composition.height}) mismatches TimelineIR video (${ir.video.width}x${ir.video.height}).`,
    });
  }

  // 3. Verify fonts cleanly before rendering
  const fonts = resolveAndVerifyStyleFonts(resolvedStyle, input.customFonts);

  // 4. Validate every scene's type/props & gather asset dependencies
  const supportedRenderers =
    input.supportedSceneTypes ?? new Set<string>(SUPPORTED_BUILT_IN_SCENE_TYPES);
  const visualRequests = new Map<string, ReadonlyArray<"image" | "video">>();

  const effectiveBrandOverlay = input.brandOverlay ?? ir.video.brandOverlay ?? undefined;
  const effectiveCaptionExt =
    input.captionStyleExtended ?? ir.video.captionStyleExtended ?? undefined;

  for (const scene of ir.scenes) {
    if (!supportedRenderers.has(scene.sceneType)) {
      throw new EngineError({
        code: "ERR_UNKNOWN_SCENE_TYPE",
        category: "validation",
        stage: "video_render",
        retryable: false,
        message: `Scene '${scene.sceneId}' has unsupported Stage 3 renderer type '${scene.sceneType}'.`,
        details: { sceneId: scene.sceneId, sceneType: scene.sceneType },
      });
    }
    const checked = validateSceneDirectiveAgainstRegistry(
      scene.sceneType,
      scene.props,
      input.customScenes
    );
    for (const dep of checked.assetDependencies) {
      visualRequests.set(dep.assetId, dep.allowedKinds);
    }
  }
  if (effectiveBrandOverlay?.logoAssetId) {
    visualRequests.set(effectiveBrandOverlay.logoAssetId, ["image"]);
  }

  // 5. Verify every required visual & audio asset via Stage 1.4 verifyStoredAsset (honoring platformTechnicalSpec encoding defaults)
  const encoding = EncodingConfigSchema.parse({
    ...(ir.video.platformTechnicalSpec
      ? {
          crf: ir.video.platformTechnicalSpec.recommendedCrf,
          audioBitrate: ir.video.platformTechnicalSpec.audioBitrate,
        }
      : {}),
    ...(input.encoding ?? {}),
  });
  const verifiedCache = new Map<string, ResolvedMediaDependency>();
  const visualAssetMap = new Map<string, ResolvedMediaDependency>();
  const audioAssetMap = new Map<string, ResolvedMediaDependency>();

  const verifyAndResolve = async (
    assetId: string,
    allowedKinds: ReadonlyArray<AssetRecord["mediaKind"]>,
    expectedSha?: string
  ): Promise<ResolvedMediaDependency> => {
    const cached = verifiedCache.get(assetId);
    if (cached) {
      if (!allowedKinds.includes(cached.mediaKind)) {
        throw new EngineError({
          code: "ERR_UNSUPPORTED_MEDIA_TYPE",
          category: "asset_integrity",
          stage: "video_render",
          retryable: false,
          message: `Asset '${assetId}' has kind '${cached.mediaKind}', expected ${allowedKinds.join(" or ")}.`,
        });
      }
      if (expectedSha && cached.sha256 !== expectedSha) {
        throw new EngineError({
          code: "ERR_ASSET_SHA256_MISMATCH",
          category: "asset_integrity",
          stage: "video_render",
          retryable: false,
          message: `Asset '${assetId}' SHA-256 '${cached.sha256}' disagrees with TimelineIR '${expectedSha}'.`,
        });
      }
      return cached;
    }

    const res = await verifyStoredAsset(
      input.assetRepo,
      { assetId },
      {
        dataDir: input.dataDir,
        probeMedia: input.verifyAssetsWithFfprobe !== false,
        ffprobeOptions: input.ffprobeOptions,
      }
    );

    if (res.status === "missing_db_record" || res.status === "missing_file") {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "video_render",
        retryable: false,
        message: `Required asset '${assetId}' missing (${res.status}): ${res.details}`,
      });
    }
    if (res.status === "hash_mismatch") {
      throw new EngineError({
        code: "ERR_ASSET_SHA256_MISMATCH",
        category: "asset_integrity",
        stage: "video_render",
        retryable: false,
        message: `Asset '${assetId}' integrity check failed: ${res.details}`,
      });
    }
    if (res.status !== "ok" || !res.storageAbsPath) {
      throw new EngineError({
        code: "ERR_ASSET_CORRUPT",
        category: "asset_integrity",
        stage: "video_render",
        retryable: false,
        message: `Asset '${assetId}' failed verification (${res.status}): ${res.details}`,
      });
    }

    const assetRecord = input.assetRepo.getAssetById(assetId)!;
    if (!allowedKinds.includes(assetRecord.mediaKind)) {
      throw new EngineError({
        code: "ERR_UNSUPPORTED_MEDIA_TYPE",
        category: "asset_integrity",
        stage: "video_render",
        retryable: false,
        message: `Asset '${assetId}' has mediaKind '${assetRecord.mediaKind}', expected ${allowedKinds.join(" or ")}.`,
      });
    }
    if (expectedSha && assetRecord.sha256 !== expectedSha) {
      throw new EngineError({
        code: "ERR_ASSET_SHA256_MISMATCH",
        category: "asset_integrity",
        stage: "video_render",
        retryable: false,
        message: `Asset '${assetId}' SHA-256 '${assetRecord.sha256}' disagrees with TimelineIR '${expectedSha}'.`,
      });
    }

    resolveSafeContainedPath(
      resolveEngineDataDir({ dataDir: input.dataDir }),
      assetRecord.storageRelpath
    );

    const dep: ResolvedMediaDependency = {
      engineAssetId: assetRecord.id,
      sha256: assetRecord.sha256,
      mediaKind: assetRecord.mediaKind,
      mimeType: assetRecord.mimeType,
      storageAbsPath: res.storageAbsPath,
      stagedFilename: `media/${assetRecord.sha256}${extensionFromMimeType(assetRecord.mimeType, assetRecord.mediaKind)}`,
      durationMs: assetRecord.durationMs,
      width: assetRecord.width,
      height: assetRecord.height,
    };
    verifiedCache.set(assetId, dep);
    return dep;
  };

  for (const [assetId, allowedKinds] of [...visualRequests.entries()].sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    const dep = await verifyAndResolve(assetId, allowedKinds);
    visualAssetMap.set(assetId, dep);
  }

  for (const clip of ir.audioClips) {
    const allowed: ReadonlyArray<AssetRecord["mediaKind"]> =
      clip.track === "original_video" ? ["video"] : ["audio"];
    const dep = await verifyAndResolve(clip.engineAssetId, allowed, clip.assetSha256);
    audioAssetMap.set(clip.engineAssetId, dep);
  }

  const allAssets = Array.from(verifiedCache.values()).sort((a, b) =>
    a.engineAssetId.localeCompare(b.engineAssetId)
  );

  // 6. Compute canonical renderInputHash covering IR + style + fonts + assets + encoding + ALL render-time overlays/settings
  const renderInputHash = sha256Canonical({
    rendererVersion: STAGE3_RENDERER_VERSION,
    irHash: ir.determinism.irHash,
    styleHash: resolvedStyleHash,
    fonts: fonts.map((f) => ({ family: f.family, weight: f.weight, style: f.style })),
    assets: allAssets.map((a) => ({ id: a.engineAssetId, sha256: a.sha256 })),
    encoding,
    brandOverlay: effectiveBrandOverlay ?? null,
    captionStyleExtended: effectiveCaptionExt ?? null,
    platformTechnicalSpec: ir.video.platformTechnicalSpec ?? null,
    creativeExceptions: input.creativeExceptions ?? null,
  }).sha256;

  return {
    planVersion: "render-plan.v1",
    rendererVersion: STAGE3_RENDERER_VERSION,
    renderInputHash,
    ir,
    styleSnapshotId: resolvedStyleSnapshotId,
    styleHash: resolvedStyleHash,
    style: resolvedStyle,
    fonts,
    visualAssetMap,
    audioAssetMap,
    allAssets,
    encoding,
    ...(effectiveBrandOverlay ? { brandOverlay: effectiveBrandOverlay } : {}),
    ...(effectiveCaptionExt ? { captionStyleExtended: effectiveCaptionExt } : {}),
    ...(input.creativeExceptions ? { creativeExceptions: input.creativeExceptions } : {}),
  };
}
