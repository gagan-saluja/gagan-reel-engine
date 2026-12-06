import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { computeFileSha256, resolveEngineDataDir, resolveSafeContainedPath } from "../assets/index.js";
import { EngineError } from "../core/errors.js";
import type { JobRepository, PersistedRenderJob } from "../db/repositories/job-repo.js";

export interface JobAttemptPaths {
  attemptDir: string;
  workDir: string;
  stagingDir: string;
  silentVideoTmpPath: string;
  mixedAudioTmpPath: string;
  finalMp4TmpPath: string;
  timelineIrTmpPath: string;
  captionsSrtTmpPath: string;
  qcReportTmpPath: string;
  finalMp4Path: string;
  silentVideoPath: string;
  mixedAudioPath: string;
  timelineIrPath: string;
  captionsSrtPath: string;
  qcReportPath: string;
}

export interface PromotedArtifactInfo {
  path: string;
  bytes: number;
  sha256: string;
}

export interface CleanupSummary {
  deletedStagingFiles: string[];
  quarantinedFiles: string[];
  preservedCommittedPaths: string[];
  updatedArtifactRows: number;
}

export interface ReconcileResult {
  reconciledJobIds: string[];
  cleanups: CleanupSummary[];
}

function sanitizeSegment(raw: string, label: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new EngineError({
      code: "ERR_ASSET_STORAGE_FAILED",
      category: "asset_integrity",
      stage: "db",
      retryable: false,
      message: `Unsafe path segment for ${label}: '${raw}'.`,
    });
  }
  return cleaned;
}

/**
 * Converts a managed path inside `<dataDir>` into a normalized POSIX relative path
 * suitable for `render_artifacts.storage_relpath`, rejecting escapes outside `<dataDir>`.
 */
export function toDataDirRelativePath(dataDir: string | undefined, targetAbsPath: string): string {
  const root = resolveEngineDataDir({ dataDir });
  const normalizedRoot = resolve(root);
  const normalizedTarget = resolve(targetAbsPath);
  const rel = relative(normalizedRoot, normalizedTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new EngineError({
      code: "ERR_ASSET_STORAGE_FAILED",
      category: "asset_integrity",
      stage: "db",
      retryable: false,
      message: `Artifact path '${normalizedTarget}' is not contained under dataDir '${normalizedRoot}'.`,
    });
  }
  return rel.replace(/\\/g, "/");
}

/**
 * Resolves safe contained staging & committed artifact paths for a specific render job attempt
 * inside `<dataDir>/renders/<projectId>/<jobId>/attempt-<attemptNumber>`.
 */
export function resolveJobAttemptPaths(params: {
  dataDir?: string;
  projectId: string;
  jobId: string;
  attemptNumber: number;
}): JobAttemptPaths {
  const dataDir = resolveEngineDataDir({ dataDir: params.dataDir });
  const rendersRoot = resolveSafeContainedPath(dataDir, "renders");
  const projSeg = sanitizeSegment(params.projectId, "projectId");
  const jobSeg = sanitizeSegment(params.jobId, "jobId");
  const attemptSeg = `attempt-${Math.max(1, Math.trunc(params.attemptNumber))}`;

  const attemptDir = resolveSafeContainedPath(rendersRoot, join(projSeg, jobSeg, attemptSeg));
  const workDir = resolveSafeContainedPath(attemptDir, "work");
  const stagingDir = resolveSafeContainedPath(attemptDir, "staging");

  return {
    attemptDir,
    workDir,
    stagingDir,
    silentVideoTmpPath: resolveSafeContainedPath(stagingDir, "silent-video.tmp.mp4"),
    mixedAudioTmpPath: resolveSafeContainedPath(stagingDir, "mixed-audio.tmp.wav"),
    finalMp4TmpPath: resolveSafeContainedPath(stagingDir, "final.tmp.mp4"),
    timelineIrTmpPath: resolveSafeContainedPath(stagingDir, "timeline.ir.tmp.json"),
    captionsSrtTmpPath: resolveSafeContainedPath(stagingDir, "captions.tmp.srt"),
    qcReportTmpPath: resolveSafeContainedPath(stagingDir, "qc-report.tmp.json"),
    finalMp4Path: resolveSafeContainedPath(attemptDir, "final.mp4"),
    silentVideoPath: resolveSafeContainedPath(attemptDir, "silent-video.mp4"),
    mixedAudioPath: resolveSafeContainedPath(attemptDir, "mixed-audio.wav"),
    timelineIrPath: resolveSafeContainedPath(attemptDir, "timeline.ir.json"),
    captionsSrtPath: resolveSafeContainedPath(attemptDir, "captions.srt"),
    qcReportPath: resolveSafeContainedPath(attemptDir, "qc-report.json"),
  };
}

/**
 * Promotes a staging artifact atomically into its committed location only after validation/QC,
 * verifying non-zero byte size and computing SHA-256. Removes partial destination on copy failure.
 */
export async function promoteStagingArtifactAtomic(
  tmpPath: string,
  committedPath: string
): Promise<PromotedArtifactInfo> {
  if (!existsSync(tmpPath)) {
    throw new EngineError({
      code: "ERR_ASSET_MISSING",
      category: "render",
      stage: "av_mux",
      retryable: false,
      message: `Cannot promote missing staging artifact: ${tmpPath}`,
    });
  }

  mkdirSync(dirname(committedPath), { recursive: true });
  try {
    renameSync(tmpPath, committedPath);
  } catch {
    try {
      copyFileSync(tmpPath, committedPath);
      rmSync(tmpPath, { force: true });
    } catch (err) {
      try {
        if (existsSync(committedPath)) rmSync(committedPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  const bytes = statSync(committedPath).size;
  if (bytes <= 0) {
    rmSync(committedPath, { force: true });
    throw new EngineError({
      code: "ERR_MUX_FAILED",
      category: "render",
      stage: "av_mux",
      retryable: false,
      message: `Promoted artifact is empty (0 bytes): ${committedPath}`,
    });
  }

  const digest = await computeFileSha256(committedPath);
  return { path: committedPath, bytes: digest.byteSize, sha256: digest.sha256 };
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function moveToQuarantine(
  rendersRoot: string,
  jobId: string,
  attemptDir: string,
  resolvedFile: string
): string {
  const quarantineRoot = resolveSafeContainedPath(
    rendersRoot,
    join("_quarantine", sanitizeSegment(jobId, "jobId"))
  );
  mkdirSync(quarantineRoot, { recursive: true });
  const rel = relative(attemptDir, resolvedFile).replace(/[\\/]/g, "_");
  const qTarget = resolveSafeContainedPath(
    quarantineRoot,
    `${Date.now()}-${rel || basename(resolvedFile)}`
  );
  try {
    renameSync(resolvedFile, qTarget);
  } catch {
    copyFileSync(resolvedFile, qTarget);
    rmSync(resolvedFile, { force: true });
  }
  return qTarget;
}

/**
 * Cleans up transient work/staging files on failure/cancellation OR quarantines any
 * uncommitted/unreceipted attempt files (including post-promotion orphans lacking a valid
 * committed `render_receipts` row) while NEVER touching files referenced by committed receipts.
 * Safe and idempotent across repeated invocations.
 */
export function cleanupOrQuarantineAttemptArtifacts(params: {
  jobRepo: JobRepository;
  dataDir?: string;
  attemptDir: string;
  jobId: string;
  mode: "cleanup_failed" | "quarantine_interrupted";
}): CleanupSummary {
  const dataDir = resolveEngineDataDir({ dataDir: params.dataDir });
  const rendersRoot = resolveSafeContainedPath(dataDir, "renders");
  const committedSet = new Set(
    Array.from(params.jobRepo.listCommittedReceiptArtifactPaths()).map((p) =>
      resolve(p).toLowerCase()
    )
  );
  const committedReceipt = params.jobRepo.getReceiptByJobId(params.jobId);

  const summary: CleanupSummary = {
    deletedStagingFiles: [],
    quarantinedFiles: [],
    preservedCommittedPaths: [],
    updatedArtifactRows: 0,
  };

  if (existsSync(params.attemptDir)) {
    const workDir = join(params.attemptDir, "work");
    if (existsSync(workDir)) {
      rmSync(workDir, { recursive: true, force: true });
    }

    // Walk every file inside attemptDir (staging/* AND top-level attempt-<n>/*)
    for (const file of listFilesRecursive(params.attemptDir)) {
      const resolvedFile = resolve(file);
      const isReceiptArtifact = committedSet.has(resolvedFile.toLowerCase());
      const inStagingDir = resolvedFile
        .toLowerCase()
        .startsWith(resolve(join(params.attemptDir, "staging")).toLowerCase());
      const isTmpFile = basename(resolvedFile).includes(".tmp.");

      if (isReceiptArtifact) {
        summary.preservedCommittedPaths.push(resolvedFile);
        continue;
      }

      // If this attempt has NO committed receipt, even promoted files in attemptDir are orphans.
      const isOrphanPromoted = committedReceipt === null;
      if (!inStagingDir && !isTmpFile && !isOrphanPromoted) {
        // E.g. qc-report.json alongside a valid committed receipt
        summary.preservedCommittedPaths.push(resolvedFile);
        continue;
      }

      if (params.mode === "quarantine_interrupted") {
        const qTarget = moveToQuarantine(rendersRoot, params.jobId, params.attemptDir, resolvedFile);
        summary.quarantinedFiles.push(qTarget);
      } else {
        rmSync(resolvedFile, { force: true });
        summary.deletedStagingFiles.push(resolvedFile);
      }
    }

    const stagingDir = join(params.attemptDir, "staging");
    if (existsSync(stagingDir) && listFilesRecursive(stagingDir).length === 0) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  const artifacts = params.jobRepo.listRenderArtifactsByJobId(params.jobId);
  for (const art of artifacts) {
    const shouldTransition =
      art.status === "staging" ||
      (committedReceipt === null && art.status === "committed");
    if (shouldTransition) {
      params.jobRepo.updateRenderArtifactStatus({
        artifactId: art.id,
        status: params.mode === "quarantine_interrupted" ? "quarantined" : "deleted",
      });
      summary.updatedArtifactRows += 1;
    }
  }

  return summary;
}

/**
 * Reconciles attempt directories and `render_artifacts` rows against committed `render_receipts`,
 * quarantining any promoted or staging files that belong to inactive jobs without a receipt
 * while preserving all committed receipt files cleanly and idempotently.
 */
export function reconcileUnreceiptedRenderArtifacts(params: {
  jobRepo: JobRepository;
  dataDir?: string;
}): ReconcileResult {
  const dataDir = resolveEngineDataDir({ dataDir: params.dataDir });
  const rendersRoot = resolveSafeContainedPath(dataDir, "renders");
  const reconciledJobIds: string[] = [];
  const cleanups: CleanupSummary[] = [];

  if (!existsSync(rendersRoot)) {
    return { reconciledJobIds, cleanups };
  }

  // Scan <rendersRoot>/<projectId>/<jobId>/attempt-<n>
  for (const projEntry of readdirSync(rendersRoot, { withFileTypes: true })) {
    if (!projEntry.isDirectory() || projEntry.name === "_quarantine") continue;
    const projDir = join(rendersRoot, projEntry.name);
    for (const jobEntry of readdirSync(projDir, { withFileTypes: true })) {
      if (!jobEntry.isDirectory()) continue;
      const jobId = jobEntry.name;
      const job = params.jobRepo.getJobById(jobId);
      const receipt = params.jobRepo.getReceiptByJobId(jobId);

      // Only reconcile jobs that are not currently active (or orphan dirs with no job) and have no receipt
      const isInactive =
        job === null ||
        job.status === "failed" ||
        job.status === "cancelled" ||
        job.status === "succeeded";
      if (!isInactive || receipt !== null) continue;

      const jobDir = join(projDir, jobEntry.name);
      for (const attEntry of readdirSync(jobDir, { withFileTypes: true })) {
        if (!attEntry.isDirectory() || !attEntry.name.startsWith("attempt-")) continue;
        const attemptDir = join(jobDir, attEntry.name);
        const remaining = listFilesRecursive(attemptDir);
        const staleRows = params.jobRepo
          .listRenderArtifactsByJobId(jobId)
          .filter((a) => a.status === "staging" || a.status === "committed");
        if (remaining.length === 0 && staleRows.length === 0) continue;

        const summary = cleanupOrQuarantineAttemptArtifacts({
          jobRepo: params.jobRepo,
          dataDir,
          attemptDir,
          jobId,
          mode: "quarantine_interrupted",
        });
        reconciledJobIds.push(jobId);
        cleanups.push(summary);
      }
    }
  }

  return { reconciledJobIds, cleanups };
}

/**
 * Recovers stale active render jobs across process crashes/restarts, marking leases interrupted
 * (`ERR_PROCESS_INTERRUPTED`), quarantining unfinished staging or unreceipted promoted files,
 * and leaving all committed receipt artifacts intact. Safe and idempotent across repeated calls.
 */
export function recoverInterruptedRenderJobs(params: {
  jobRepo: JobRepository;
  currentWorkerRunId: string;
  dataDir?: string;
  nowIso?: string;
}): { recoveredJobs: PersistedRenderJob[]; cleanups: CleanupSummary[]; reconciled: ReconcileResult } {
  const now = params.nowIso ?? new Date().toISOString();
  const recoveredJobs = params.jobRepo.recoverStaleActiveJobs({
    currentWorkerRunId: params.currentWorkerRunId,
    nowIso: now,
  });

  const cleanups: CleanupSummary[] = [];
  for (const job of recoveredJobs) {
    const paths = resolveJobAttemptPaths({
      dataDir: params.dataDir,
      projectId: job.projectId,
      jobId: job.id,
      attemptNumber: job.attemptNumber,
    });
    cleanups.push(
      cleanupOrQuarantineAttemptArtifacts({
        jobRepo: params.jobRepo,
        dataDir: params.dataDir,
        attemptDir: paths.attemptDir,
        jobId: job.id,
        mode: "quarantine_interrupted",
      })
    );
  }

  const reconciled = reconcileUnreceiptedRenderArtifacts({
    jobRepo: params.jobRepo,
    dataDir: params.dataDir,
  });

  return { recoveredJobs, cleanups, reconciled };
}
