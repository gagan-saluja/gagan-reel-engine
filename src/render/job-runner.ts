import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { InspectMediaOptions } from "../assets/index.js";
import { computeFileSha256 } from "../assets/index.js";
import { getFfmpegVersionString, type FfmpegExecutor } from "../audio/ffmpeg-exec.js";
import { renderMasteredAudioStem } from "../audio/mixer.js";
import { muxVideoAndAudioHybridC } from "../audio/muxer.js";
import {
  RenderReceiptV1Schema,
  SafeMetadataRecordSchema,
  type AttestationStatus,
  type MediaAnalysisV1,
  type RenderReceiptV1,
} from "../contracts/index.js";
import { serializeCanonicalJson } from "../core/canonical-json.js";
import { EngineError } from "../core/errors.js";
import type { AssetRepository } from "../db/repositories/asset-repo.js";
import { IntelligenceRepository } from "../db/repositories/intelligence-repo.js";
import type {
  JobRepository,
  PersistedRenderJob,
  PersistedRenderReceipt,
} from "../db/repositories/job-repo.js";
import type { ProjectRepository } from "../db/repositories/project-repo.js";
import type { StyleRepository } from "../db/repositories/style-repo.js";
import type { TimelineRepository } from "../db/repositories/timeline-repo.js";
import { evaluateTimelineContentQc } from "../qc/pre-render-qc.js";
import { verifyRenderedOutputQc, type QcVerificationResult } from "../qc/verify-output.js";
import {
  resolveProductionProfile,
  type ProductionProfile,
  type SceneDefinition,
} from "../registry/index.js";
import {
  cleanupOrQuarantineAttemptArtifacts,
  promoteStagingArtifactAtomic,
  resolveJobAttemptPaths,
  toDataDirRelativePath,
} from "./artifacts.js";
import type { LocalFontFaceSpec } from "./fonts.js";
import {
  buildValidatedRenderPlan,
  RenderResourceLimiter,
  STAGE3_RENDERER_VERSION,
  type EncodingConfig,
} from "./planner.js";
import { renderSilentVideoWithRemotion, type RemotionExecutor } from "./remotion-renderer.js";
import { buildDeterministicSrtFromTimeline } from "./srt-export.js";

export interface ExecuteRenderJobRequest {
  jobId: string;
  jobRepo: JobRepository;
  projectRepo: ProjectRepository;
  timelineRepo: TimelineRepository;
  assetRepo: AssetRepository;
  styleRepo?: StyleRepository;
  dataDir?: string;
  workerRunId?: string;
  workerPid?: number;
  leaseDurationMs?: number;
  encoding?: Partial<EncodingConfig>;
  resourceLimiter?: RenderResourceLimiter;
  keepIntermediateTracks?: boolean;
  ffmpegBin?: string;
  ffprobeBin?: string;
  ffmpegExecutor?: FfmpegExecutor;
  remotionEntryPoint?: string;
  remotionExecutor?: RemotionExecutor;
  ffprobeOptions?: InspectMediaOptions;
  customScenes?: ReadonlyMap<string, SceneDefinition>;
  customProfiles?: ReadonlyMap<string, ProductionProfile>;
  customFonts?: ReadonlyMap<string, readonly Omit<LocalFontFaceSpec, "publicRelPath">[]>;
  speechBackend?: string | null;
  chromiumVersion?: string | null;
  abortSignal?: AbortSignal;
  brandOverlay?: import("../remotion/types.js").ReelCompositionInputProps["brandOverlay"];
  captionStyleExtended?: import("../remotion/types.js").ReelCompositionInputProps["captionStyleExtended"];
  runPreRenderContentQc?: boolean;
  creativeExceptions?: {
    allowCreativeBlackOrFreeze?: boolean;
    allowIntentionalLetterbox?: boolean;
    allowAssetRepetition?: boolean;
  };
}

export interface ExecuteRenderJobResult {
  status: "succeeded" | "failed" | "cancelled";
  job: PersistedRenderJob;
  receipt?: PersistedRenderReceipt;
  qcResult?: QcVerificationResult;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
}

function resolveCreatorOsOrigin(
  projectRepo: ProjectRepository,
  jobRepo: JobRepository,
  projectId: string
): RenderReceiptV1["creatorOsOrigin"] {
  const project = projectRepo.getProjectById(projectId);
  const row = jobRepo
    .getConnection()
    .prepare(
      `SELECT handoff_id, approval_record_id, material_fingerprint, attestation_status
       FROM handoff_imports WHERE project_id = ? ORDER BY imported_at DESC LIMIT 1`
    )
    .get(projectId) as
    | {
        handoff_id: string;
        approval_record_id: string | null;
        material_fingerprint: string | null;
        attestation_status: AttestationStatus;
      }
    | undefined;

  return {
    handoffId: row?.handoff_id ?? null,
    contentItemId: project?.creatorContentItemId ?? null,
    approvalRecordId: row?.approval_record_id ?? null,
    materialFingerprint: row?.material_fingerprint ?? null,
    attestationStatus: row?.attestation_status ?? "standalone_local",
  };
}

function checkCancelledOrThrow(params: {
  jobRepo: JobRepository;
  jobId: string;
  abortController: AbortController;
  externalSignal?: AbortSignal;
}): void {
  if (params.externalSignal?.aborted || params.abortController.signal.aborted) {
    params.abortController.abort();
    throw new EngineError({
      code: "ERR_JOB_CANCELLED",
      category: "render",
      stage: "job_runner",
      retryable: false,
      message: `Job '${params.jobId}' aborted by cancellation signal.`,
    });
  }
  const latest = params.jobRepo.getJobById(params.jobId);
  if (latest?.cancelRequested) {
    params.abortController.abort();
    throw new EngineError({
      code: "ERR_JOB_CANCELLED",
      category: "render",
      stage: "job_runner",
      retryable: false,
      message: `Job '${params.jobId}' cancelled cooperatively via cancelRequested flag.`,
    });
  }
}

/**
 * Executes a queued Stage 3 render job end-to-end:
 * 1. Claims lease (`queued -> ingesting_assets`)
 * 2. Verifies speech alignment metadata (`aligning_speech`)
 * 3. Validates `TimelineIRV1`, style snapshot, fonts & assets and writes `render_input_snapshots` (`compiling_timeline`)
 * 4. Mixes deterministic 48kHz PCM stem & generates `.srt` captions (`mixing_audio`)
 * 5. Renders silent Remotion video under isolated staging `publicDir` + concurrency guard (`rendering_video`)
 * 6. Muxes Hybrid Approach C MP4 (`-c:v copy -fps_mode cfr -c:a aac -movflags +faststart`) (`muxing_av`)
 * 7. Runs independent post-render QC (`verifying_qc`), promotes artifacts atomically, persists `render_receipts` + `qc_checks`, and only then commits `succeeded`.
 */
export async function executeRenderJob(
  req: ExecuteRenderJobRequest
): Promise<ExecuteRenderJobResult> {
  const workerRunId = req.workerRunId ?? `wkr_${randomUUID()}`;
  const workerPid = req.workerPid ?? process.pid;
  const leaseDurationMs = req.leaseDurationMs ?? 30_000;
  const keepIntermediateTracks = req.keepIntermediateTracks ?? false;
  const stageTimingsMs: Record<string, number> = {};

  const abortController = new AbortController();
  const onExternalAbort = () => abortController.abort();
  req.abortSignal?.addEventListener("abort", onExternalAbort, { once: true });

  let currentJob = req.jobRepo.claimQueuedJob({
    jobId: req.jobId,
    workerRunId,
    workerPid,
    leaseDurationMs,
  });

  const paths = resolveJobAttemptPaths({
    dataDir: req.dataDir,
    projectId: currentJob.projectId,
    jobId: currentJob.id,
    attemptNumber: currentJob.attemptNumber,
  });
  mkdirSync(paths.stagingDir, { recursive: true });

  try {
    // Stage: ingesting_assets
    const tIngest0 = performance.now();
    checkCancelledOrThrow({
      jobRepo: req.jobRepo,
      jobId: currentJob.id,
      abortController,
      externalSignal: req.abortSignal,
    });
    const timeline = req.timelineRepo.getTimelineById(currentJob.timelineId);
    if (!timeline) {
      throw new EngineError({
        code: "ERR_DB_NOT_FOUND",
        category: "database",
        stage: "timeline_compiler",
        retryable: false,
        message: `Timeline '${currentJob.timelineId}' not found for job '${currentJob.id}'.`,
      });
    }
    stageTimingsMs.ingesting_assets = Math.round(performance.now() - tIngest0);

    // Stage: aligning_speech
    const tSpeech0 = performance.now();
    req.jobRepo.heartbeatJob({ jobId: currentJob.id, workerRunId, leaseDurationMs });
    currentJob = req.jobRepo.transitionJobStatus({
      jobId: currentJob.id,
      workerRunId,
      toStatus: "aligning_speech",
      stepName: "aligning_speech",
      progressPct: 15,
    });
    checkCancelledOrThrow({
      jobRepo: req.jobRepo,
      jobId: currentJob.id,
      abortController,
      externalSignal: req.abortSignal,
    });
    stageTimingsMs.aligning_speech = Math.round(performance.now() - tSpeech0);

    // Stage: compiling_timeline
    const tPlan0 = performance.now();
    currentJob = req.jobRepo.transitionJobStatus({
      jobId: currentJob.id,
      workerRunId,
      toStatus: "compiling_timeline",
      stepName: "compiling_timeline",
      progressPct: 25,
    });
    checkCancelledOrThrow({
      jobRepo: req.jobRepo,
      jobId: currentJob.id,
      abortController,
      externalSignal: req.abortSignal,
    });

    const plan = await buildValidatedRenderPlan({
      ir: timeline.ir,
      assetRepo: req.assetRepo,
      styleRepo: req.styleRepo,
      dataDir: req.dataDir,
      styleSnapshotId: timeline.styleSnapshotId,
      encoding: req.encoding,
      customScenes: req.customScenes,
      customFonts: req.customFonts,
      ffprobeOptions: req.ffprobeOptions,
      verifyAssetsWithFfprobe: true,
      brandOverlay: req.brandOverlay,
      captionStyleExtended: req.captionStyleExtended,
    });

    const specSnapshot = req.projectRepo.getSpecSnapshotById(timeline.specSnapshotId);
    const inputContentHash = specSnapshot?.specSha256 ?? timeline.inputContentHash;
    const effectiveCreativeExceptions =
      req.creativeExceptions ??
      specSnapshot?.spec.stage5Processing?.preRenderQc ??
      undefined;

    const finalPlan =
      effectiveCreativeExceptions && !plan.creativeExceptions
        ? { ...plan, creativeExceptions: effectiveCreativeExceptions }
        : plan;

    let resolvedProfile: ProductionProfile | null = null;
    const profileIdToResolve =
      finalPlan.ir.video.productionProfileId ??
      specSnapshot?.spec.output.productionProfileId;
    if (profileIdToResolve) {
      try {
        resolvedProfile = resolveProductionProfile(profileIdToResolve, req.customProfiles);
      } catch {
        resolvedProfile = null;
      }
    }

    const analysesByAssetId = new Map<string, MediaAnalysisV1>();
    try {
      const hasAnalysisTable = req.jobRepo
        .getConnection()
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_analyses'")
        .get();
      if (hasAnalysisTable) {
        const intRepo = new IntelligenceRepository(req.jobRepo.getConnection());
        for (const dep of finalPlan.allAssets) {
          const recs = intRepo.listAnalysesByAssetId(dep.engineAssetId);
          if (recs[0]) {
            analysesByAssetId.set(dep.engineAssetId, recs[0].analysis);
          }
        }
      }
    } catch {
      // Optional intelligence lookup cleanly degrades when absent
    }

    const shouldEnforcePreQc =
      req.runPreRenderContentQc ??
      specSnapshot?.spec.stage5Processing?.preRenderQc?.enforce ??
      true;

    const verifiedImageAssetIds = new Set<string>(
      [...finalPlan.visualAssetMap.entries()]
        .filter(([, dep]) => dep.mediaKind === "image")
        .map(([id]) => id)
    );

    const preQc = evaluateTimelineContentQc({
      ir: finalPlan.ir,
      spec: specSnapshot?.spec ?? null,
      style: finalPlan.style,
      profile: resolvedProfile,
      brandOverlay: finalPlan.brandOverlay ?? null,
      verifiedImageAssetIds,
      analysesByAssetId,
      creativeExceptions: effectiveCreativeExceptions,
    });

    if (shouldEnforcePreQc && !preQc.passed) {
      throw new EngineError({
        code: "ERR_QC_FAILED",
        category: "qc",
        stage: "qc_verify",
        retryable: false,
        message: `Pre-render timeline content QC failed (${preQc.errors.join("; ")})`,
        details: { checks: preQc.checks },
      });
    }

    req.jobRepo.recordRenderInputSnapshot({
      jobId: currentJob.id,
      projectId: currentJob.projectId,
      timelineId: timeline.id,
      irHash: finalPlan.ir.determinism.irHash || timeline.irHash,
      styleSnapshotId: finalPlan.styleSnapshotId,
      styleHash: finalPlan.styleHash,
      renderInputHash: finalPlan.renderInputHash,
      rendererVersion: finalPlan.rendererVersion,
      inputPayload: {
        specSnapshotId: timeline.specSnapshotId,
        assets: finalPlan.allAssets.map((a) => ({
          assetId: a.engineAssetId,
          sha256: a.sha256,
          mediaKind: a.mediaKind,
          storageAbsPath: a.storageAbsPath,
        })),
        encoding: finalPlan.encoding,
        ...(finalPlan.brandOverlay ? { brandOverlay: finalPlan.brandOverlay } : {}),
        ...(finalPlan.captionStyleExtended
          ? { captionStyleExtended: finalPlan.captionStyleExtended }
          : {}),
        ...(finalPlan.ir.video.platformTechnicalSpec
          ? { platformTechnicalSpec: finalPlan.ir.video.platformTechnicalSpec }
          : {}),
      },
    });

    writeFileSync(paths.timelineIrTmpPath, serializeCanonicalJson(plan.ir), "utf8");
    const timelineIrDigest = await computeFileSha256(paths.timelineIrTmpPath);
    req.jobRepo.registerRenderArtifact({
      jobId: currentJob.id,
      attemptNumber: currentJob.attemptNumber,
      artifactRole: "timeline_ir",
      status: "staging",
      storageRelpath: toDataDirRelativePath(req.dataDir, paths.timelineIrTmpPath),
      sha256: timelineIrDigest.sha256,
      byteSize: timelineIrDigest.byteSize,
    });
    stageTimingsMs.compiling_timeline = Math.round(performance.now() - tPlan0);

    // Stage: mixing_audio
    const tAudio0 = performance.now();
    req.jobRepo.heartbeatJob({ jobId: currentJob.id, workerRunId, leaseDurationMs });
    currentJob = req.jobRepo.transitionJobStatus({
      jobId: currentJob.id,
      workerRunId,
      toStatus: "mixing_audio",
      stepName: "mixing_audio",
      progressPct: 40,
    });
    checkCancelledOrThrow({
      jobRepo: req.jobRepo,
      jobId: currentJob.id,
      abortController,
      externalSignal: req.abortSignal,
    });

    const hasAudioClips = plan.ir.audioClips.length > 0;
    let outputAudioStemSha256: string | null = null;
    if (hasAudioClips) {
      const assetPathsById = new Map<string, string>();
      for (const [assetId, dep] of plan.audioAssetMap.entries()) {
        assetPathsById.set(assetId, dep.storageAbsPath);
      }

      const audioResult = await renderMasteredAudioStem({
        ir: plan.ir,
        assetPathsById,
        outputPath: paths.mixedAudioTmpPath,
        options: {
          ffmpegBin: req.ffmpegBin,
          loudnormEnabled: plan.encoding.loudnormEnabled,
          loudnormTwoPass: plan.encoding.loudnormTwoPass,
          timeoutMs: plan.encoding.ffmpegTimeoutMs,
          abortSignal: abortController.signal,
          executor: req.ffmpegExecutor,
        },
      });
      outputAudioStemSha256 = audioResult.sha256;
      req.jobRepo.registerRenderArtifact({
        jobId: currentJob.id,
        attemptNumber: currentJob.attemptNumber,
        artifactRole: "mixed_audio",
        status: "staging",
        storageRelpath: toDataDirRelativePath(req.dataDir, paths.mixedAudioTmpPath),
        sha256: audioResult.sha256,
        byteSize: audioResult.byteSize,
      });
    }

    const srtContent = buildDeterministicSrtFromTimeline(plan.ir);
    if (srtContent !== null) {
      writeFileSync(paths.captionsSrtTmpPath, srtContent, "utf8");
      const srtDigest = await computeFileSha256(paths.captionsSrtTmpPath);
      req.jobRepo.registerRenderArtifact({
        jobId: currentJob.id,
        attemptNumber: currentJob.attemptNumber,
        artifactRole: "captions_srt",
        status: "staging",
        storageRelpath: toDataDirRelativePath(req.dataDir, paths.captionsSrtTmpPath),
        sha256: srtDigest.sha256,
        byteSize: srtDigest.byteSize,
      });
    }
    stageTimingsMs.mixing_audio = Math.round(performance.now() - tAudio0);

    // Stage: rendering_video
    const tVideo0 = performance.now();
    req.jobRepo.heartbeatJob({ jobId: currentJob.id, workerRunId, leaseDurationMs });
    currentJob = req.jobRepo.transitionJobStatus({
      jobId: currentJob.id,
      workerRunId,
      toStatus: "rendering_video",
      stepName: "rendering_video",
      progressPct: 60,
    });
    checkCancelledOrThrow({
      jobRepo: req.jobRepo,
      jobId: currentJob.id,
      abortController,
      externalSignal: req.abortSignal,
    });

    let lastHeartbeatAt = Date.now();
    const silentResult = await renderSilentVideoWithRemotion({
      plan,
      outputVideoPath: paths.silentVideoTmpPath,
      workDir: paths.workDir,
      remotionEntryPoint: req.remotionEntryPoint,
      resourceLimiter: req.resourceLimiter,
      abortSignal: abortController.signal,
      ffprobeOptions: req.ffprobeOptions,
      executor: req.remotionExecutor,
      onProgress: () => {
        const nowMs = Date.now();
        if (nowMs - lastHeartbeatAt >= 1_500) {
          lastHeartbeatAt = nowMs;
          try {
            const refreshed = req.jobRepo.heartbeatJob({
              jobId: currentJob.id,
              workerRunId,
              leaseDurationMs,
            });
            if (refreshed.cancelRequested) {
              abortController.abort();
            }
          } catch {
            abortController.abort();
          }
        }
      },
    });
    stageTimingsMs.rendering_video = Math.round(performance.now() - tVideo0);

    // Stage: muxing_av
    const tMux0 = performance.now();
    req.jobRepo.heartbeatJob({ jobId: currentJob.id, workerRunId, leaseDurationMs });
    currentJob = req.jobRepo.transitionJobStatus({
      jobId: currentJob.id,
      workerRunId,
      toStatus: "muxing_av",
      stepName: "muxing_av",
      progressPct: 80,
    });
    checkCancelledOrThrow({
      jobRepo: req.jobRepo,
      jobId: currentJob.id,
      abortController,
      externalSignal: req.abortSignal,
    });

    const muxResult = await muxVideoAndAudioHybridC({
      silentVideoPath: paths.silentVideoTmpPath,
      mixedAudioPath: hasAudioClips ? paths.mixedAudioTmpPath : null,
      outputMp4Path: paths.finalMp4TmpPath,
      audioBitrate: plan.encoding.audioBitrate,
      ffmpegBin: req.ffmpegBin,
      timeoutMs: plan.encoding.ffmpegTimeoutMs,
      abortSignal: abortController.signal,
      executor: req.ffmpegExecutor,
      ffprobeOptions: req.ffprobeOptions,
    });
    stageTimingsMs.muxing_av = Math.round(performance.now() - tMux0);

    // Stage: verifying_qc
    const tQc0 = performance.now();
    req.jobRepo.heartbeatJob({ jobId: currentJob.id, workerRunId, leaseDurationMs });
    currentJob = req.jobRepo.transitionJobStatus({
      jobId: currentJob.id,
      workerRunId,
      toStatus: "verifying_qc",
      stepName: "verifying_qc",
      progressPct: 92,
    });
    checkCancelledOrThrow({
      jobRepo: req.jobRepo,
      jobId: currentJob.id,
      abortController,
      externalSignal: req.abortSignal,
    });

    const qcResult = await verifyRenderedOutputQc({
      mp4Path: paths.finalMp4TmpPath,
      plan: finalPlan,
      ffmpegBin: req.ffmpegBin,
      ffprobeBin: req.ffprobeBin,
      timeoutMs: finalPlan.encoding.ffmpegTimeoutMs,
      abortSignal: abortController.signal,
      executor: req.ffmpegExecutor,
      creativeExceptions: effectiveCreativeExceptions,
    });

    // Combine pre-render timeline/content QC outcomes cleanly into final QC report & persisted checks
    for (const c of preQc.checks) {
      qcResult.report.checks.push(c);
      if (!c.passed) {
        if (c.severity === "error") {
          qcResult.report.passed = false;
          qcResult.errors.push(`${c.checkType}: expected ${c.expected}, got ${c.actual}`);
        } else if (c.severity === "warning") {
          qcResult.warnings.push(`${c.checkType}: ${c.actual}`);
        }
      }
    }

    writeFileSync(paths.qcReportTmpPath, serializeCanonicalJson(qcResult.report), "utf8");
    if (!qcResult.report.passed) {
      throw new EngineError({
        code: "ERR_QC_FAILED",
        category: "qc",
        stage: "qc_verify",
        retryable: false,
        message: `Post-render QC failed (${qcResult.errors.join("; ")})`,
        details: { checks: qcResult.report.checks },
      });
    }
    stageTimingsMs.verifying_qc = Math.round(performance.now() - tQc0);

    // Check cancellation right before commit boundary
    checkCancelledOrThrow({
      jobRepo: req.jobRepo,
      jobId: currentJob.id,
      abortController,
      externalSignal: req.abortSignal,
    });

    // Promote outputs into attemptDir (never register 'committed' rows prior to receipt commit)
    const finalMp4Info = await promoteStagingArtifactAtomic(paths.finalMp4TmpPath, paths.finalMp4Path);
    const timelineIrInfo = await promoteStagingArtifactAtomic(
      paths.timelineIrTmpPath,
      paths.timelineIrPath
    );
    const qcReportInfo = await promoteStagingArtifactAtomic(
      paths.qcReportTmpPath,
      paths.qcReportPath
    );

    const committedArtifacts: Array<{
      artifactRole:
        | "final_mp4"
        | "silent_video"
        | "mixed_audio"
        | "timeline_ir"
        | "captions_srt"
        | "qc_report";
      storageRelpath: string;
      sha256: string;
      byteSize: number;
    }> = [
      {
        artifactRole: "final_mp4",
        storageRelpath: toDataDirRelativePath(req.dataDir, finalMp4Info.path),
        sha256: finalMp4Info.sha256,
        byteSize: finalMp4Info.bytes,
      },
      {
        artifactRole: "timeline_ir",
        storageRelpath: toDataDirRelativePath(req.dataDir, timelineIrInfo.path),
        sha256: timelineIrInfo.sha256,
        byteSize: timelineIrInfo.bytes,
      },
      {
        artifactRole: "qc_report",
        storageRelpath: toDataDirRelativePath(req.dataDir, qcReportInfo.path),
        sha256: qcReportInfo.sha256,
        byteSize: qcReportInfo.bytes,
      },
    ];

    let captionsSrtPath: string | null = null;
    if (srtContent !== null && existsSync(paths.captionsSrtTmpPath)) {
      const srtInfo = await promoteStagingArtifactAtomic(
        paths.captionsSrtTmpPath,
        paths.captionsSrtPath
      );
      captionsSrtPath = srtInfo.path;
      committedArtifacts.push({
        artifactRole: "captions_srt",
        storageRelpath: toDataDirRelativePath(req.dataDir, srtInfo.path),
        sha256: srtInfo.sha256,
        byteSize: srtInfo.bytes,
      });
    }

    let silentVideoCommittedPath: string | null = null;
    if (keepIntermediateTracks && existsSync(paths.silentVideoTmpPath)) {
      const info = await promoteStagingArtifactAtomic(
        paths.silentVideoTmpPath,
        paths.silentVideoPath
      );
      silentVideoCommittedPath = info.path;
      committedArtifacts.push({
        artifactRole: "silent_video",
        storageRelpath: toDataDirRelativePath(req.dataDir, info.path),
        sha256: info.sha256,
        byteSize: info.bytes,
      });
    }

    let mixedAudioCommittedPath: string | null = null;
    if (keepIntermediateTracks && hasAudioClips && existsSync(paths.mixedAudioTmpPath)) {
      const info = await promoteStagingArtifactAtomic(
        paths.mixedAudioTmpPath,
        paths.mixedAudioPath
      );
      mixedAudioCommittedPath = info.path;
      committedArtifacts.push({
        artifactRole: "mixed_audio",
        storageRelpath: toDataDirRelativePath(req.dataDir, info.path),
        sha256: info.sha256,
        byteSize: info.bytes,
      });
    }

    const nowCommittedIso = new Date().toISOString();
    const ffmpegVersion = await getFfmpegVersionString({
      ffmpegBin: req.ffmpegBin,
      executor: req.ffmpegExecutor,
    });

    const expectedDurationMs = Math.round(
      (plan.ir.video.totalFrames * 1000 * plan.ir.video.fps.denominator) /
        plan.ir.video.fps.numerator
    );

    const hasStage5ReceiptMeta = Boolean(
      finalPlan.ir.provenance.stage5Transformations ||
        finalPlan.brandOverlay ||
        finalPlan.captionStyleExtended ||
        finalPlan.ir.video.platformTechnicalSpec ||
        specSnapshot?.spec.stage5Processing
    );

    const receiptPayload: RenderReceiptV1 = RenderReceiptV1Schema.parse({
      receiptVersion: "render-receipt.v1",
      jobId: currentJob.id,
      projectId: currentJob.projectId,
      attemptNumber: currentJob.attemptNumber,
      runMode: currentJob.runMode,
      creatorOsOrigin: resolveCreatorOsOrigin(req.projectRepo, req.jobRepo, currentJob.projectId),
      determinism: {
        inputContentHash,
        irHash: finalPlan.ir.determinism.irHash || timeline.irHash,
        styleHash: finalPlan.styleHash,
        renderInputHash: finalPlan.renderInputHash,
        outputVideoSha256: finalMp4Info.sha256,
        outputAudioStemSha256,
      },
      environment: {
        nodeVersion: process.version,
        remotionVersion: "4.0.501",
        ffmpegVersion,
        chromiumVersion: req.chromiumVersion ?? null,
        speechBackend: req.speechBackend ?? null,
        rendererVersion: STAGE3_RENDERER_VERSION,
        videoEncoder: "libx264",
        audioEncoder: "aac",
        actualAudioInitialPaddingSamples: muxResult.actualAudioInitialPaddingSamples,
      },
      artifacts: {
        finalMp4Path: finalMp4Info.path,
        silentVideoPath: silentVideoCommittedPath,
        mixedAudioPath: mixedAudioCommittedPath,
        timelineIrPath: timelineIrInfo.path,
        captionsSrtPath,
      },
      metrics: {
        totalFrames: finalPlan.ir.video.totalFrames,
        expectedDurationMs,
        fileSizeBytes: finalMp4Info.bytes,
        stageTimingsMs: {
          ...stageTimingsMs,
          remotionBundleMs: silentResult.bundleMs,
          remotionRenderMs: silentResult.renderMs,
          muxMs: muxResult.durationMs,
          peakRssMb: Math.round(silentResult.peakRssBytes / (1024 * 1024)),
        },
      },
      qcReport: qcResult.report,
      ...(hasStage5ReceiptMeta
        ? {
            stage5Processing: SafeMetadataRecordSchema.parse({
              preRenderQcPassed: preQc.passed,
              preRenderWarningsCount: preQc.warnings.length,
              encodingApplied: {
                crf: finalPlan.encoding.crf,
                audioBitrate: finalPlan.encoding.audioBitrate,
                targetIntegratedLufs: finalPlan.ir.audio.targetIntegratedLufs,
              },
              ...(finalPlan.ir.video.platformTechnicalSpec
                ? { platformTechnicalSpec: finalPlan.ir.video.platformTechnicalSpec }
                : {}),
              ...(finalPlan.brandOverlay ? { brandOverlayApplied: true } : {}),
              ...(finalPlan.captionStyleExtended ? { captionStyleExtendedApplied: true } : {}),
              ...(finalPlan.ir.provenance.stage5Transformations
                ? { transformations: finalPlan.ir.provenance.stage5Transformations }
                : {}),
            }),
          }
        : {}),
      completedAt: nowCommittedIso,
    });

    // Single atomic SQLite transaction: receipt + qc_checks + committed render_artifacts + succeeded transition
    const committed = req.jobRepo.commitSucceededRender({
      jobId: currentJob.id,
      workerRunId,
      receipt: receiptPayload,
      committedArtifacts,
      nowIso: nowCommittedIso,
    });
    currentJob = committed.job;
    const persistedReceipt = committed.receipt;

    // Clean ephemeral intermediates & work/staging folders only after SQLite commit succeeds
    if (existsSync(paths.silentVideoTmpPath)) {
      rmSync(paths.silentVideoTmpPath, { force: true });
    }
    if (existsSync(paths.mixedAudioTmpPath)) {
      rmSync(paths.mixedAudioTmpPath, { force: true });
    }
    if (existsSync(paths.workDir)) {
      rmSync(paths.workDir, { recursive: true, force: true });
    }
    if (existsSync(paths.stagingDir)) {
      rmSync(paths.stagingDir, { recursive: true, force: true });
    }

    return {
      status: "succeeded",
      job: currentJob,
      receipt: persistedReceipt,
      qcResult,
    };
  } catch (err) {
    const engineErr =
      err instanceof EngineError
        ? err
        : new EngineError(
            {
              code: "ERR_REMOTION_RENDER_FAILED",
              category: "render",
              stage: "video_render",
              retryable: true,
              message: err instanceof Error ? err.message : String(err),
            },
            { cause: err }
          );

    const latest = req.jobRepo.getJobById(currentJob.id);
    const isCancel =
      engineErr.code === "ERR_JOB_CANCELLED" ||
      abortController.signal.aborted ||
      req.abortSignal?.aborted ||
      Boolean(latest?.cancelRequested);

    cleanupOrQuarantineAttemptArtifacts({
      jobRepo: req.jobRepo,
      dataDir: req.dataDir,
      attemptDir: paths.attemptDir,
      jobId: currentJob.id,
      mode: "cleanup_failed",
    });

    if (isCancel) {
      try {
        currentJob = req.jobRepo.acknowledgeCancellation({
          jobId: currentJob.id,
          workerRunId,
          reason: engineErr.message,
        });
      } catch {
        currentJob = req.jobRepo.getJobById(currentJob.id) ?? currentJob;
      }
      return {
        status: "cancelled",
        job: currentJob,
        error: {
          code: "ERR_JOB_CANCELLED",
          message: engineErr.message,
          retryable: false,
        },
      };
    }

    try {
      currentJob = req.jobRepo.failJob({
        jobId: currentJob.id,
        workerRunId,
        errorCode: engineErr.code,
        errorMessage: engineErr.message,
      });
    } catch {
      currentJob = req.jobRepo.getJobById(currentJob.id) ?? currentJob;
    }

    return {
      status: "failed",
      job: currentJob,
      error: {
        code: engineErr.code,
        message: engineErr.message,
        retryable: engineErr.retryable,
      },
    };
  } finally {
    req.abortSignal?.removeEventListener("abort", onExternalAbort);
  }
}
