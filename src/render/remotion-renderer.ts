import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { bundle } from "@remotion/bundler";
import { makeCancelSignal, openBrowser, renderMedia, selectComposition } from "@remotion/renderer";
import {
  inspectMediaWithFfprobe,
  resolveSafeContainedPath,
  type InspectMediaOptions,
  type ProbedMediaMetadata,
} from "../assets/index.js";
import { EngineError } from "../core/errors.js";
import type {
  ReelCompositionInputProps,
  StagedVisualAssetRef,
  StylePackProp,
} from "../remotion/types.js";
import { RenderResourceLimiter, type RenderPlanV1 } from "./planner.js";

export interface RemotionRenderRequest {
  plan: RenderPlanV1;
  outputVideoPath: string;
  workDir: string;
  remotionEntryPoint?: string;
  resourceLimiter?: RenderResourceLimiter;
  abortSignal?: AbortSignal;
  onProgress?: (progress: { progress: number; renderedFrames: number; encodedFrames: number }) => void;
  ffprobeOptions?: InspectMediaOptions;
  /** Optional injectable executor for deterministic error/cancel unit tests without launching Chrome. */
  executor?: RemotionExecutor;
}

export interface RemotionExecutor {
  render(params: {
    entryPoint: string;
    publicDir: string;
    bundleOutDir: string;
    outputVideoPath: string;
    compositionId: string;
    inputProps: ReelCompositionInputProps;
    plan: RenderPlanV1;
    abortSignal?: AbortSignal;
    onProgress?: RemotionRenderRequest["onProgress"];
  }): Promise<{ bundleMs: number; renderMs: number }>;
}

export interface RemotionRenderResult {
  outputVideoPath: string;
  bytes: number;
  bundleMs: number;
  renderMs: number;
  peakRssBytes: number;
  stagedAssetCount: number;
  stagedFontCount: number;
  probe: ProbedMediaMetadata;
}

const DEFAULT_LIMITER = new RenderResourceLimiter(1);

export function buildRemotionInputProps(plan: RenderPlanV1): ReelCompositionInputProps {
  const { ir, style, fonts, visualAssetMap } = plan;

  const assetSrcMap: Record<string, StagedVisualAssetRef> = {};
  for (const [assetId, dep] of visualAssetMap.entries()) {
    if (dep.mediaKind !== "image" && dep.mediaKind !== "video") {
      throw new EngineError({
        code: "ERR_RENDER_PLAN_INVALID",
        category: "render",
        stage: "video_render",
        retryable: false,
        message: `Visual asset '${assetId}' has unsupported mediaKind '${dep.mediaKind}'.`,
      });
    }
    assetSrcMap[assetId] = {
      stagedRelPath: dep.stagedFilename,
      mediaKind: dep.mediaKind,
      width: dep.width,
      height: dep.height,
      durationMs: dep.durationMs,
    };
  }

  const styleProp: StylePackProp = {
    styleVersion: style.styleVersion,
    id: style.id,
    name: style.name,
    composition: style.composition,
    typography: style.typography,
    colors: style.colors,
    safeArea: style.safeArea,
    spacing: style.spacing,
    captions: style.captions,
    motion: style.motion,
    infographic: style.infographic,
    sceneDefaults: style.sceneDefaults,
  };

  return {
    video: {
      width: ir.video.width,
      height: ir.video.height,
      fps: ir.video.fps,
      totalFrames: ir.video.totalFrames,
      backgroundColor: ir.video.backgroundColor,
    },
    scenes: ir.scenes.map((scene) => ({
      sceneId: scene.sceneId,
      sceneType: scene.sceneType,
      sourceSegmentIds: [...scene.sourceSegmentIds],
      startFrame: scene.startFrame,
      endFrame: scene.endFrame,
      durationFrames: scene.durationFrames,
      props: { ...scene.props },
      transitionIn: scene.transitionIn ? { ...scene.transitionIn } : null,
      transitionOut: scene.transitionOut ? { ...scene.transitionOut } : null,
    })),
    captions: ir.captions.map((cue) => ({
      cueId: cue.cueId,
      sceneId: cue.sceneId,
      text: cue.text,
      startFrame: cue.startFrame,
      endFrame: cue.endFrame,
      words: cue.words.map((w) => ({ ...w })),
    })),
    captionsEnabled: ir.captions.length > 0,
    style: styleProp,
    fonts: fonts.map((f) => ({
      family: f.family,
      weight: f.weight,
      style: f.style,
      publicRelPath: f.publicRelPath,
      format: f.format,
    })),
    assetSrcMap,
    ...(plan.brandOverlay ? { brandOverlay: plan.brandOverlay } : {}),
    ...(plan.captionStyleExtended ? { captionStyleExtended: plan.captionStyleExtended } : {}),
  };
}

/**
 * Stages ONLY the plan's referenced verified fonts and visual asset blobs into an isolated
 * temporary `publicDir` so Chromium never receives direct access to the global store.
 */
function stageIsolatedPublicDir(plan: RenderPlanV1, publicDir: string): {
  stagedFontCount: number;
  stagedAssetCount: number;
} {
  mkdirSync(publicDir, { recursive: true });
  let stagedFontCount = 0;
  let stagedAssetCount = 0;

  for (const font of plan.fonts) {
    if (!existsSync(font.sourcePath)) {
      throw new EngineError({
        code: "ERR_FONT_MISSING_OR_UNSUPPORTED",
        category: "render",
        stage: "video_render",
        retryable: false,
        message: `Local font file missing before staging: ${font.sourcePath}`,
      });
    }
    const target = resolveSafeContainedPath(publicDir, font.publicRelPath);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(font.sourcePath, target);
    stagedFontCount += 1;
  }

  for (const dep of plan.visualAssetMap.values()) {
    if (!existsSync(dep.storageAbsPath)) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "video_render",
        retryable: false,
        message: `Referenced visual asset blob missing before staging: ${dep.storageAbsPath}`,
      });
    }
    const target = resolveSafeContainedPath(publicDir, dep.stagedFilename);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(dep.storageAbsPath, target);
    stagedAssetCount += 1;
  }

  return { stagedFontCount, stagedAssetCount };
}

const DEFAULT_REMOTION_EXECUTOR: RemotionExecutor = {
  async render({
    entryPoint,
    publicDir,
    bundleOutDir,
    outputVideoPath,
    compositionId,
    inputProps,
    plan,
    abortSignal,
    onProgress,
  }) {
    if (abortSignal?.aborted) {
      throw new EngineError({
        code: "ERR_JOB_CANCELLED",
        category: "render",
        stage: "video_render",
        retryable: false,
        message: "Render cancelled before Remotion bundling started.",
      });
    }

    const tBundle0 = performance.now();
    const serveUrl = await bundle({
      entryPoint,
      publicDir,
      outDir: bundleOutDir,
      enableCaching: false,
    });
    const bundleMs = Math.round(performance.now() - tBundle0);

    if (abortSignal?.aborted) {
      throw new EngineError({
        code: "ERR_JOB_CANCELLED",
        category: "render",
        stage: "video_render",
        retryable: false,
        message: "Render cancelled after Remotion bundling before browser launch.",
      });
    }

    const { cancelSignal, cancel } = makeCancelSignal();
    const onAbort = () => {
      cancel();
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    const browser = await openBrowser("chrome");
    const tRender0 = performance.now();
    try {
      const composition = await selectComposition({
        serveUrl,
        id: compositionId,
        inputProps,
        puppeteerInstance: browser,
        timeoutInMilliseconds: plan.encoding.renderTimeoutMs,
      });

      if (abortSignal?.aborted) {
        throw new EngineError({
          code: "ERR_JOB_CANCELLED",
          category: "render",
          stage: "video_render",
          retryable: false,
          message: "Render cancelled right after composition selection.",
        });
      }

      await renderMedia({
        composition,
        serveUrl,
        inputProps,
        puppeteerInstance: browser,
        cancelSignal,
        muted: true,
        codec: "h264",
        crf: plan.encoding.crf,
        pixelFormat: plan.encoding.pixelFormat,
        imageFormat: plan.encoding.imageFormat,
        concurrency: plan.encoding.remotionConcurrency,
        timeoutInMilliseconds: plan.encoding.renderTimeoutMs,
        overwrite: true,
        outputLocation: outputVideoPath,
        onProgress: onProgress
          ? (info) => {
              onProgress({
                progress: info.progress,
                renderedFrames: info.renderedFrames,
                encodedFrames: info.encodedFrames,
              });
            }
          : undefined,
      });

      const renderMs = Math.round(performance.now() - tRender0);
      return { bundleMs, renderMs };
    } finally {
      abortSignal?.removeEventListener("abort", onAbort);
      await browser.close({ silent: true }).catch(() => undefined);
    }
  },
};

function safeUnlinkPartial(filePath: string): void {
  try {
    if (existsSync(filePath)) {
      rmSync(filePath, { force: true });
    }
  } catch {
    // Best-effort cleanup of failed attempt output
  }
}

function safeRemoveDir(dirPath: string): void {
  try {
    if (existsSync(dirPath)) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup of isolated temp staging directory
  }
}

/**
 * Renders the silent visual video track via Remotion (`muted: true`) using an isolated
 * temporary `publicDir`, bounded concurrency slot, explicit browser cleanup, and FFprobe verification.
 */
export async function renderSilentVideoWithRemotion(
  request: RemotionRenderRequest
): Promise<RemotionRenderResult> {
  const {
    plan,
    outputVideoPath,
    workDir,
    remotionEntryPoint = resolve(process.cwd(), "src/remotion/index.ts"),
    resourceLimiter = DEFAULT_LIMITER,
    abortSignal,
    onProgress,
    ffprobeOptions,
    executor = DEFAULT_REMOTION_EXECUTOR,
  } = request;

  if (abortSignal?.aborted) {
    throw new EngineError({
      code: "ERR_JOB_CANCELLED",
      category: "render",
      stage: "video_render",
      retryable: false,
      message: "Render job cancelled before acquiring Remotion slot.",
    });
  }

  if (!existsSync(remotionEntryPoint)) {
    throw new EngineError({
      code: "ERR_REMOTION_RENDER_FAILED",
      category: "render",
      stage: "video_render",
      retryable: false,
      message: `Remotion entry point does not exist: ${remotionEntryPoint}`,
    });
  }

  mkdirSync(dirname(outputVideoPath), { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const publicDir = join(workDir, "public");
  const bundleOutDir = join(workDir, "bundle");
  const inputProps = buildRemotionInputProps(plan);

  resourceLimiter.acquire();
  let peakRssBytes = process.memoryUsage().rss;
  try {
    const staged = stageIsolatedPublicDir(plan, publicDir);
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);

    const { bundleMs, renderMs } = await executor.render({
      entryPoint: remotionEntryPoint,
      publicDir,
      bundleOutDir,
      outputVideoPath,
      compositionId: "StageReel",
      inputProps,
      plan,
      abortSignal,
      onProgress,
    });
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);

    if (abortSignal?.aborted) {
      safeUnlinkPartial(outputVideoPath);
      throw new EngineError({
        code: "ERR_JOB_CANCELLED",
        category: "render",
        stage: "video_render",
        retryable: false,
        message: "Render cancelled during or right after Remotion render.",
      });
    }

    if (!existsSync(outputVideoPath)) {
      throw new EngineError({
        code: "ERR_REMOTION_RENDER_FAILED",
        category: "render",
        stage: "video_render",
        retryable: true,
        message: `Remotion exited cleanly without creating output video at ${outputVideoPath}.`,
      });
    }

    const bytes = statSync(outputVideoPath).size;
    if (bytes === 0) {
      safeUnlinkPartial(outputVideoPath);
      throw new EngineError({
        code: "ERR_REMOTION_RENDER_FAILED",
        category: "render",
        stage: "video_render",
        retryable: true,
        message: `Remotion produced an empty 0-byte video at ${outputVideoPath}.`,
      });
    }

    const probe = await inspectMediaWithFfprobe(outputVideoPath, "video", ffprobeOptions);
    if (!probe.hasVideo) {
      safeUnlinkPartial(outputVideoPath);
      throw new EngineError({
        code: "ERR_REMOTION_RENDER_FAILED",
        category: "render",
        stage: "video_render",
        retryable: false,
        message: `Remotion output '${outputVideoPath}' is missing a valid video stream.`,
      });
    }

    return {
      outputVideoPath,
      bytes,
      bundleMs,
      renderMs,
      peakRssBytes,
      stagedAssetCount: staged.stagedAssetCount,
      stagedFontCount: staged.stagedFontCount,
      probe,
    };
  } catch (err) {
    safeUnlinkPartial(outputVideoPath);
    if (err instanceof EngineError) {
      throw err;
    }
    if (abortSignal?.aborted) {
      throw new EngineError(
        {
          code: "ERR_JOB_CANCELLED",
          category: "render",
          stage: "video_render",
          retryable: false,
          message: "Remotion render cancelled.",
        },
        { cause: err }
      );
    }
    const msg =
      err instanceof Error
        ? err.message
        : typeof err === "object" && err !== null && "message" in err && typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message
          : String(err);
    const isCancelText = /cancel/i.test(msg);
    throw new EngineError(
      {
        code: isCancelText ? "ERR_JOB_CANCELLED" : "ERR_REMOTION_RENDER_FAILED",
        category: "render",
        stage: "video_render",
        retryable: !isCancelText,
        message: `Remotion render failed: ${msg}`,
      },
      { cause: err }
    );
  } finally {
    resourceLimiter.release();
    safeRemoveDir(publicDir);
    safeRemoveDir(bundleOutDir);
  }
}
