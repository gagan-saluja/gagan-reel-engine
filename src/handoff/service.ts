import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { InspectMediaOptions } from "../assets/index.js";
import type { FfmpegExecutor } from "../audio/ffmpeg-exec.js";
import { compileAndPersistTimeline } from "../compiler/index.js";
import {
  ReelEngineResultV1Schema,
  type AttestationStatus,
  type ReelEngineResultV1,
} from "../contracts/index.js";
import { serializeCanonicalJson } from "../core/canonical-json.js";
import { EngineError } from "../core/errors.js";
import type { SqliteDb } from "../db/connection.js";
import { AssetRepository } from "../db/repositories/asset-repo.js";
import {
  JobRepository,
  type PersistedQcCheck,
  type PersistedRenderJob,
  type PersistedRenderReceipt,
} from "../db/repositories/job-repo.js";
import { ProjectRepository, type ProjectRecord } from "../db/repositories/project-repo.js";
import { StyleRepository } from "../db/repositories/style-repo.js";
import { TimelineRepository } from "../db/repositories/timeline-repo.js";
import type { SceneDefinition } from "../registry/index.js";
import {
  executeRenderJob,
  type EncodingConfig,
  type RemotionExecutor,
} from "../render/index.js";
import {
  ExternalTimingSpeechProvider,
  FasterWhisperSpeechProvider,
  alignAndPersistNarrationAsset,
  type ExternalTimingFormat,
  type SpeechRecognitionProvider,
} from "../speech/index.js";
import type { ApprovalAttestationVerificationOptions } from "./attestation.js";
import {
  importCreatorHandoffBundle,
  type ImportCreatorHandoffBundleResult,
} from "./importer.js";

export interface WriteInboxResult {
  inboxPath: string;
  result: ReelEngineResultV1;
}

export function writeEngineResultToInboxAtomic(
  handoffDir: string,
  result: ReelEngineResultV1
): WriteInboxResult {
  const validated = ReelEngineResultV1Schema.parse(result);
  const inboxDir = resolve(handoffDir, "inbox");
  mkdirSync(inboxDir, { recursive: true });
  const finalPath = join(inboxDir, `${validated.handoffId}.result.json`);
  const tmpPath = join(inboxDir, `${validated.handoffId}.${Date.now()}.tmp`);
  writeFileSync(tmpPath, serializeCanonicalJson(validated), "utf8");
  renameSync(tmpPath, finalPath);
  return { inboxPath: finalPath, result: validated };
}

function mapQcCheckToSummary(
  check: PersistedQcCheck
): ReelEngineResultV1["qcChecks"][number] {
  return {
    checkName: check.checkType,
    passed: check.passed,
    severity: check.severity === "error" ? "critical" : check.severity,
    actualValue: check.actualValue,
    expectedRule: check.expectedValue,
    message: `${check.checkType}: expected ${check.expectedValue}, actual ${check.actualValue}`,
  };
}

export function buildEngineResultFromJob(params: {
  handoffId: string;
  contentItemId: string;
  attestationStatus: AttestationStatus;
  job: PersistedRenderJob;
  receipt?: PersistedRenderReceipt | null;
  qcChecks?: readonly PersistedQcCheck[];
  dataDir: string;
}): ReelEngineResultV1 {
  const { handoffId, contentItemId, attestationStatus, job, receipt, dataDir } = params;
  const qcChecks = (params.qcChecks ?? []).map(mapQcCheckToSummary);

  const outputVideoRelpath = receipt?.receipt.artifacts.finalMp4Path ?? null;
  const outputVideoPath = outputVideoRelpath ? resolve(dataDir, outputVideoRelpath) : null;

  const committedArtifacts: ReelEngineResultV1["artifacts"] = [];
  if (receipt) {
    committedArtifacts.push({
      artifactKind: "final_mp4",
      relpath: receipt.receipt.artifacts.finalMp4Path,
      sha256: receipt.outputVideoSha256,
      byteSize: receipt.receipt.metrics.fileSizeBytes,
    });
  }

  return ReelEngineResultV1Schema.parse({
    contractVersion: "reel-engine-result.v1",
    handoffId,
    contentItemId,
    engineProjectId: job.projectId,
    jobId: job.id,
    attemptNumber: job.attemptNumber,
    status: job.status,
    runMode: job.runMode,
    attestationStatus,
    receiptId: receipt?.id ?? null,
    irHash: receipt?.irHash ?? job.irHash ?? null,
    outputVideoPath,
    outputVideoSha256: receipt?.outputVideoSha256 ?? null,
    outputDurationMs:
      receipt ? Math.round(receipt.receipt.qcReport.videoStream.actualDurationMs) : null,
    width: receipt?.receipt.qcReport.videoStream.width ?? null,
    height: receipt?.receipt.qcReport.videoStream.height ?? null,
    fileSizeBytes: receipt?.receipt.metrics.fileSizeBytes ?? null,
    qcPassed: receipt?.qcPassed ?? false,
    qcChecks,
    artifacts: committedArtifacts,
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
    updatedAt: job.finishedAt ?? job.startedAt ?? job.createdAt,
  });
}

export interface ExecuteCreatorHandoffPipelineOptions {
  db: SqliteDb;
  bundleDir: string;
  handoffDir: string;
  dataDir?: string;
  attestationOptions?: ApprovalAttestationVerificationOptions;
  speechProvider?: SpeechRecognitionProvider;
  ffprobeOptions?: InspectMediaOptions;
  ffmpegBin?: string;
  ffprobeBin?: string;
  ffmpegExecutor?: FfmpegExecutor;
  remotionExecutor?: RemotionExecutor;
  remotionEntryPoint?: string;
  encoding?: Partial<EncodingConfig>;
  keepIntermediateTracks?: boolean;
  customScenes?: ReadonlyMap<string, SceneDefinition>;
  allowTtsPendingAsNoNarration?: boolean;
  /** When false, stops after compile + queue without executing render (for queued status tests). */
  executeRender?: boolean;
  /** When true, creates a retry attempt if an existing failed/cancelled job exists for same timeline. */
  retryIfFailedOrCancelled?: boolean;
  abortSignal?: AbortSignal;
}

export interface ExecuteCreatorHandoffPipelineResult {
  imported: ImportCreatorHandoffBundleResult;
  timelineId: string;
  irHash: string;
  job: PersistedRenderJob;
  receipt: PersistedRenderReceipt | null;
  engineResult: ReelEngineResultV1;
  inboxPath: string;
}

function inferExternalTimingFormat(
  relpathOrName: string,
  mimeType?: string | null,
  originalFilename?: string | null
): ExternalTimingFormat {
  const candidates = [originalFilename ?? "", relpathOrName];
  for (const c of candidates) {
    const ext = extname(c).toLowerCase();
    if (ext === ".vtt") return "vtt";
    if (ext === ".srt") return "srt";
    if (ext === ".json") return "json";
  }
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.includes("vtt")) return "vtt";
  if (mime.includes("subrip") || mime.includes("srt")) return "srt";
  return "json";
}

export async function runCreatorHandoffPipeline(
  options: ExecuteCreatorHandoffPipelineOptions
): Promise<ExecuteCreatorHandoffPipelineResult> {
  const dataDir = resolve(options.dataDir ?? "./data");
  const handoffDir = resolve(options.handoffDir);

  const projectRepo = new ProjectRepository(options.db);
  const assetRepo = new AssetRepository(options.db);
  const styleRepo = new StyleRepository(options.db);
  const timelineRepo = new TimelineRepository(options.db);
  const jobRepo = new JobRepository(options.db);

  const imported = await importCreatorHandoffBundle({
    db: options.db,
    projectRepo,
    assetRepo,
    bundleDir: options.bundleDir,
    dataDir,
    attestationOptions: options.attestationOptions,
    ffprobeOptions: options.ffprobeOptions,
    allowTtsPendingAsNoNarration: options.allowTtsPendingAsNoNarration,
  });

  const spec = imported.specSnapshot.spec;
  let speechAlignmentId: string | null = null;
  let speechAlignmentPayload = null;

  if (spec.narration.mode !== "no_narration") {
    const audioAssetId = spec.narration.audioAssetId!;
    let provider: SpeechRecognitionProvider;
    if (options.speechProvider) {
      provider = options.speechProvider;
    } else if (spec.narration.mode === "audio_with_external_timing") {
      const timingAssetId = spec.narration.externalTimingAssetId!;
      const timingAsset = assetRepo.getAssetById(timingAssetId);
      if (!timingAsset) {
        throw new EngineError({
          code: "ERR_ASSET_MISSING",
          category: "asset_integrity",
          stage: "speech_alignment",
          retryable: false,
          message: `External timing asset '${timingAssetId}' was not found.`,
        });
      }
      const handoffTimingMeta = imported.handoff.assets.find(
        (a) => a.assetId === imported.handoff.narrationInput.externalTimingAssetId
      );
      const timingPath = resolve(dataDir, timingAsset.storageRelpath);
      provider = new ExternalTimingSpeechProvider({
        format: inferExternalTimingFormat(
          timingAsset.storageRelpath,
          timingAsset.mimeType,
          handoffTimingMeta?.originalFilename ?? handoffTimingMeta?.bundleRelativePath ?? null
        ),
        timingFilePath: timingPath,
        sourceLabel: imported.handoff.handoffId,
      });
    } else {
      provider = new FasterWhisperSpeechProvider();
    }

    const aligned = await alignAndPersistNarrationAsset({
      assetRepo,
      timelineRepo,
      audioAssetId,
      language: spec.output.language,
      scriptSections: spec.narration.scriptSections.map((s) => ({
        sectionKey: s.sectionKey,
        text: s.text,
      })),
      provider,
      dataDir,
      abortSignal: options.abortSignal,
    });
    speechAlignmentId = aligned.record.id;
    speechAlignmentPayload = aligned.alignment;
  }

  const existingTimeline = timelineRepo
    .listTimelinesByProject(imported.project.id)
    .find((t) => t.specSnapshotId === imported.specSnapshot.id);

  const compiled = existingTimeline
    ? { persistedTimeline: existingTimeline, result: { irHash: existingTimeline.irHash } }
    : compileAndPersistTimeline({
        db: options.db,
        styleRepo,
        timelineRepo,
        projectId: imported.project.id,
        specSnapshotId: imported.specSnapshot.id,
        speechAlignmentId,
        compileInput: {
          spec,
          speechAlignment: speechAlignmentPayload,
          customScenes: options.customScenes,
        },
      });

  if (imported.project.status === "created") {
    projectRepo.updateProjectStatus(imported.project.id, "ready");
  }

  const existingJobs = jobRepo
    .listJobsByProject(imported.project.id)
    .filter((j) => j.timelineId === compiled.persistedTimeline.id)
    .sort((a, b) => b.attemptNumber - a.attemptNumber);

  const outputDirRel = `renders/${imported.project.id}`;
  let job: PersistedRenderJob | undefined = existingJobs[0];

  if (job) {
    if (job.status === "succeeded") {
      const receipt = jobRepo.getReceiptByJobId(job.id);
      const qcChecks = receipt ? jobRepo.listQcChecksByReceiptId(receipt.id) : [];
      const res = buildEngineResultFromJob({
        handoffId: imported.handoff.handoffId,
        contentItemId: imported.handoff.contentItem.id,
        attestationStatus: imported.attestationStatus,
        job,
        receipt,
        qcChecks,
        dataDir,
      });
      const { inboxPath, result: written } = writeEngineResultToInboxAtomic(handoffDir, res);
      return {
        imported,
        timelineId: compiled.persistedTimeline.id,
        irHash: compiled.result.irHash,
        job,
        receipt,
        engineResult: written,
        inboxPath,
      };
    }

    if (
      options.retryIfFailedOrCancelled &&
      (job.status === "failed" || job.status === "cancelled")
    ) {
      job = jobRepo.createRetryAttempt({
        parentJobId: job.id,
        outputDir: outputDirRel,
      });
    }
  } else {
    job = jobRepo.enqueueJob({
      timelineId: compiled.persistedTimeline.id,
      outputDir: outputDirRel,
    });
  }

  if (options.executeRender === false) {
    const res = buildEngineResultFromJob({
      handoffId: imported.handoff.handoffId,
      contentItemId: imported.handoff.contentItem.id,
      attestationStatus: imported.attestationStatus,
      job,
      dataDir,
    });
    const { inboxPath, result: written } = writeEngineResultToInboxAtomic(handoffDir, res);
    return {
      imported,
      timelineId: compiled.persistedTimeline.id,
      irHash: compiled.result.irHash,
      job,
      receipt: null,
      engineResult: written,
      inboxPath,
    };
  }

  // Only execute if queued or leased retryable; if already running/failed without retry flag return latest state
  if (job.status === "queued") {
    const execResult = await executeRenderJob({
      jobId: job.id,
      jobRepo,
      projectRepo,
      timelineRepo,
      assetRepo,
      styleRepo,
      dataDir,
      encoding: options.encoding,
      keepIntermediateTracks: options.keepIntermediateTracks,
      ffmpegBin: options.ffmpegBin,
      ffprobeBin: options.ffprobeBin,
      ffmpegExecutor: options.ffmpegExecutor,
      remotionEntryPoint:
        options.remotionEntryPoint ??
        resolve(dirname(fileURLToPath(import.meta.url)), "..", "remotion", "index.ts"),
      remotionExecutor: options.remotionExecutor,
      ffprobeOptions: options.ffprobeOptions,
      customScenes: options.customScenes,
      speechBackend: options.speechProvider?.capabilities.providerId ?? null,
      abortSignal: options.abortSignal,
    });
    job = execResult.job;
  }

  const receipt = jobRepo.getReceiptByJobId(job.id);
  const qcChecks = receipt ? jobRepo.listQcChecksByReceiptId(receipt.id) : [];
  const res = buildEngineResultFromJob({
    handoffId: imported.handoff.handoffId,
    contentItemId: imported.handoff.contentItem.id,
    attestationStatus: imported.attestationStatus,
    job,
    receipt,
    qcChecks,
    dataDir,
  });
  const { inboxPath, result: written } = writeEngineResultToInboxAtomic(handoffDir, res);

  return {
    imported,
    timelineId: compiled.persistedTimeline.id,
    irHash: compiled.result.irHash,
    job,
    receipt,
    engineResult: written,
    inboxPath,
  };
}

export function getCreatorHandoffStatus(params: {
  db: SqliteDb;
  handoffId: string;
  dataDir?: string;
  handoffDir?: string;
  writeInboxIfPresent?: boolean;
}): {
  handoffImport: NonNullable<ReturnType<ProjectRepository["getHandoffImportByHandoffId"]>>;
  project: ProjectRecord;
  latestJob: PersistedRenderJob | null;
  receipt: PersistedRenderReceipt | null;
  engineResult: ReelEngineResultV1 | null;
  inboxPath: string | null;
} {
  const dataDir = resolve(params.dataDir ?? "./data");
  const projectRepo = new ProjectRepository(params.db);
  const jobRepo = new JobRepository(params.db);
  const handoffImport = projectRepo.getHandoffImportByHandoffId(params.handoffId);
  if (!handoffImport) {
    throw new EngineError({
      code: "ERR_DB_NOT_FOUND",
      category: "database",
      stage: "handoff_ingest",
      retryable: false,
      message: `Handoff '${params.handoffId}' was not found in Reel Engine database.`,
    });
  }
  const project = projectRepo.getProjectById(handoffImport.projectId);
  if (!project) {
    throw new EngineError({
      code: "ERR_DB_NOT_FOUND",
      category: "database",
      stage: "handoff_ingest",
      retryable: false,
      message: `Project '${handoffImport.projectId}' for handoff '${params.handoffId}' was not found.`,
    });
  }

  const jobs = jobRepo
    .listJobsByProject(project.id)
    .sort((a, b) => b.attemptNumber - a.attemptNumber);
  const latestJob = jobs[0] ?? null;
  const receipt = latestJob ? jobRepo.getReceiptByJobId(latestJob.id) : null;
  const qcChecks = receipt ? jobRepo.listQcChecksByReceiptId(receipt.id) : [];

  const engineResult = latestJob
    ? buildEngineResultFromJob({
        handoffId: params.handoffId,
        contentItemId: project.creatorContentItemId ?? "unknown",
        attestationStatus: handoffImport.attestationStatus,
        job: latestJob,
        receipt,
        qcChecks,
        dataDir,
      })
    : null;

  let inboxPath: string | null = null;
  if (params.writeInboxIfPresent && params.handoffDir && engineResult) {
    inboxPath = writeEngineResultToInboxAtomic(params.handoffDir, engineResult).inboxPath;
  }

  return { handoffImport, project, latestJob, receipt, engineResult, inboxPath };
}

export function cancelCreatorHandoffJob(params: {
  db: SqliteDb;
  handoffId: string;
  reason?: string;
  dataDir?: string;
  handoffDir?: string;
}): {
  job: PersistedRenderJob;
  engineResult: ReelEngineResultV1;
  inboxPath: string | null;
} {
  const status = getCreatorHandoffStatus({
    db: params.db,
    handoffId: params.handoffId,
    dataDir: params.dataDir,
  });
  if (!status.latestJob) {
    throw new EngineError({
      code: "ERR_DB_NOT_FOUND",
      category: "database",
      stage: "job_runner",
      retryable: false,
      message: `No render job found for handoff '${params.handoffId}'.`,
    });
  }
  const jobRepo = new JobRepository(params.db);
  const updated = jobRepo.requestCancellation({
    jobId: status.latestJob.id,
    reason: params.reason ?? "Cancelled via Creator OS handoff request",
  });
  const receipt = jobRepo.getReceiptByJobId(updated.id);
  const qcChecks = receipt ? jobRepo.listQcChecksByReceiptId(receipt.id) : [];
  const dataDir = resolve(params.dataDir ?? "./data");
  const engineResult = buildEngineResultFromJob({
    handoffId: params.handoffId,
    contentItemId: status.project.creatorContentItemId ?? "unknown",
    attestationStatus: status.handoffImport.attestationStatus,
    job: updated,
    receipt,
    qcChecks,
    dataDir,
  });

  let inboxPath: string | null = null;
  if (params.handoffDir) {
    inboxPath = writeEngineResultToInboxAtomic(params.handoffDir, engineResult).inboxPath;
  }
  return { job: updated, engineResult, inboxPath };
}

export function resolveHandoffBundleDir(handoffDir: string, handoffId: string): string {
  const bundleDir = resolve(handoffDir, "outbox", handoffId);
  if (!existsSync(bundleDir)) {
    throw new EngineError({
      code: "ERR_DB_NOT_FOUND",
      category: "validation",
      stage: "handoff_ingest",
      retryable: false,
      message: `Handoff bundle directory not found at '${bundleDir}'.`,
    });
  }
  return bundleDir;
}
