import { randomUUID } from "node:crypto";
import {
  RenderReceiptV1Schema,
  type QcCheckType,
  type RenderJobStatus,
  type RenderReceiptV1,
  type RunMode,
} from "../../contracts/index.js";
import { serializeCanonicalJson } from "../../core/canonical-json.js";
import { EngineError } from "../../core/errors.js";
import { withTransaction, type SqliteDb } from "../connection.js";
import { mapSqliteError } from "../errors.js";

export type JobEventType =
  | "job_queued"
  | "worker_claimed"
  | "step_started"
  | "heartbeat"
  | "cancel_requested"
  | "job_cancelled"
  | "job_failed"
  | "job_succeeded"
  | "recovery_interrupted"
  | "retry_created";

export const TERMINAL_JOB_STATUSES: ReadonlySet<RenderJobStatus> = new Set([
  "succeeded",
  "failed",
  "cancelled",
]);

export const ACTIVE_JOB_STATUSES: ReadonlySet<RenderJobStatus> = new Set([
  "ingesting_assets",
  "aligning_speech",
  "compiling_timeline",
  "mixing_audio",
  "rendering_video",
  "muxing_av",
  "verifying_qc",
]);

export const ALLOWED_JOB_TRANSITIONS: Readonly<
  Record<RenderJobStatus, readonly RenderJobStatus[]>
> = {
  queued: ["ingesting_assets", "cancelled", "failed"],
  ingesting_assets: ["aligning_speech", "cancelled", "failed"],
  aligning_speech: ["compiling_timeline", "cancelled", "failed"],
  compiling_timeline: ["mixing_audio", "cancelled", "failed"],
  mixing_audio: ["rendering_video", "cancelled", "failed"],
  rendering_video: ["muxing_av", "cancelled", "failed"],
  muxing_av: ["verifying_qc", "cancelled", "failed"],
  verifying_qc: ["succeeded", "cancelled", "failed"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export interface PersistedRenderJob {
  id: string;
  projectId: string;
  timelineId: string;
  irHash: string;
  runMode: RunMode;
  status: RenderJobStatus;
  attemptNumber: number;
  parentJobId: string | null;
  workerRunId: string | null;
  workerPid: number | null;
  leaseHeartbeatAt: string | null;
  leaseExpiresAt: string | null;
  currentStep: string | null;
  progressPct: number;
  cancelRequested: boolean;
  outputDir: string;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface JobEventRecord {
  id: string;
  jobId: string;
  eventType: JobEventType;
  fromStatus: string | null;
  toStatus: string | null;
  stepName: string | null;
  workerRunId: string | null;
  payloadJson: string | null;
  createdAt: string;
}

export interface PersistedRenderReceipt {
  id: string;
  jobId: string;
  projectId: string;
  runMode: RunMode;
  irHash: string;
  outputVideoSha256: string;
  receipt: RenderReceiptV1;
  qcPassed: boolean;
  createdAt: string;
}

export interface PersistedQcCheck {
  id: string;
  receiptId: string;
  checkType: QcCheckType;
  passed: boolean;
  severity: "error" | "warning" | "info";
  expectedValue: string;
  actualValue: string;
}

export type RenderArtifactRole =
  | "final_mp4"
  | "silent_video"
  | "mixed_audio"
  | "timeline_ir"
  | "render_plan"
  | "captions_srt"
  | "qc_report"
  | "quarantined_partial";

export type RenderArtifactStatus = "staging" | "committed" | "quarantined" | "deleted";

export interface PersistedRenderInputSnapshot {
  id: string;
  jobId: string;
  projectId: string;
  timelineId: string;
  irHash: string;
  styleSnapshotId: string | null;
  styleHash: string | null;
  renderInputHash: string;
  rendererVersion: string;
  inputJson: string;
  createdAt: string;
}

export interface PersistedRenderArtifact {
  id: string;
  jobId: string;
  attemptNumber: number;
  artifactRole: RenderArtifactRole;
  storageRelpath: string;
  sha256: string | null;
  byteSize: number | null;
  status: RenderArtifactStatus;
  createdAt: string;
}

interface RawJobRow {
  id: string;
  project_id: string;
  timeline_id: string;
  ir_hash: string;
  run_mode: RunMode;
  status: RenderJobStatus;
  attempt_number: number;
  parent_job_id: string | null;
  worker_run_id: string | null;
  worker_pid: number | null;
  lease_heartbeat_at: string | null;
  lease_expires_at: string | null;
  current_step: string | null;
  progress_pct: number;
  cancel_requested: number;
  output_dir: string;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface RawEventRow {
  id: string;
  job_id: string;
  event_type: JobEventType;
  from_status: string | null;
  to_status: string | null;
  step_name: string | null;
  worker_run_id: string | null;
  payload_json: string | null;
  created_at: string;
}

interface RawReceiptRow {
  id: string;
  job_id: string;
  project_id: string;
  run_mode: RunMode;
  ir_hash: string;
  output_video_sha256: string;
  receipt_json: string;
  qc_passed: number;
  created_at: string;
}

interface RawQcCheckRow {
  id: string;
  receipt_id: string;
  check_type: QcCheckType;
  passed: number;
  severity: "error" | "warning" | "info";
  expected_value: string;
  actual_value: string;
}

interface RawRenderInputSnapshotRow {
  id: string;
  job_id: string;
  project_id: string;
  timeline_id: string;
  ir_hash: string;
  style_snapshot_id: string | null;
  style_hash: string | null;
  render_input_hash: string;
  renderer_version: string;
  input_json: string;
  created_at: string;
}

interface RawRenderArtifactRow {
  id: string;
  job_id: string;
  attempt_number: number;
  artifact_role: RenderArtifactRole;
  storage_relpath: string;
  sha256: string | null;
  byte_size: number | null;
  status: RenderArtifactStatus;
  created_at: string;
}

function mapJobRow(row: RawJobRow): PersistedRenderJob {
  return {
    id: row.id,
    projectId: row.project_id,
    timelineId: row.timeline_id,
    irHash: row.ir_hash,
    runMode: row.run_mode,
    status: row.status,
    attemptNumber: row.attempt_number,
    parentJobId: row.parent_job_id,
    workerRunId: row.worker_run_id,
    workerPid: row.worker_pid,
    leaseHeartbeatAt: row.lease_heartbeat_at,
    leaseExpiresAt: row.lease_expires_at,
    currentStep: row.current_step,
    progressPct: row.progress_pct,
    cancelRequested: row.cancel_requested === 1,
    outputDir: row.output_dir,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function mapEventRow(row: RawEventRow): JobEventRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    eventType: row.event_type,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    stepName: row.step_name,
    workerRunId: row.worker_run_id,
    payloadJson: row.payload_json,
    createdAt: row.created_at,
  };
}

function mapReceiptRow(row: RawReceiptRow): PersistedRenderReceipt {
  return {
    id: row.id,
    jobId: row.job_id,
    projectId: row.project_id,
    runMode: row.run_mode,
    irHash: row.ir_hash,
    outputVideoSha256: row.output_video_sha256,
    receipt: JSON.parse(row.receipt_json) as RenderReceiptV1,
    qcPassed: row.qc_passed === 1,
    createdAt: row.created_at,
  };
}

function mapQcCheckRow(row: RawQcCheckRow): PersistedQcCheck {
  return {
    id: row.id,
    receiptId: row.receipt_id,
    checkType: row.check_type,
    passed: row.passed === 1,
    severity: row.severity,
    expectedValue: row.expected_value,
    actualValue: row.actual_value,
  };
}

function addMsIso(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

export class JobRepository {
  constructor(private readonly db: SqliteDb) {}

  getConnection(): SqliteDb {
    return this.db;
  }

  private insertEvent(input: {
    jobId: string;
    eventType: JobEventType;
    fromStatus?: string | null;
    toStatus?: string | null;
    stepName?: string | null;
    workerRunId?: string | null;
    payload?: Record<string, unknown> | null;
    createdAt: string;
  }): void {
    const id = `je_${randomUUID()}`;
    const payloadJson = input.payload ? serializeCanonicalJson(input.payload) : null;
    this.db
      .prepare(
        `INSERT INTO job_events (
          id, job_id, event_type, from_status, to_status,
          step_name, worker_run_id, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.jobId,
        input.eventType,
        input.fromStatus ?? null,
        input.toStatus ?? null,
        input.stepName ?? null,
        input.workerRunId ?? null,
        payloadJson,
        input.createdAt
      );
  }

  private requireJob(jobId: string): PersistedRenderJob {
    const job = this.getJobById(jobId);
    if (!job) {
      throw new EngineError({
        code: "ERR_DB_NOT_FOUND",
        category: "database",
        stage: "db",
        retryable: false,
        message: `Render job '${jobId}' was not found.`,
        details: { jobId },
      });
    }
    return job;
  }

  private assertValidTransition(fromStatus: RenderJobStatus, toStatus: RenderJobStatus): void {
    const allowed = ALLOWED_JOB_TRANSITIONS[fromStatus];
    if (!allowed.includes(toStatus)) {
      throw new EngineError({
        code: "ERR_DB_INVALID_STATE_TRANSITION",
        category: "database",
        stage: "db",
        retryable: false,
        message: `Invalid render job state transition: '${fromStatus}' -> '${toStatus}'.`,
        details: { fromStatus, toStatus },
      });
    }
  }

  enqueueJob(input: {
    id?: string;
    timelineId: string;
    outputDir: string;
    nowIso?: string;
  }): PersistedRenderJob {
    const id = input.id ?? `job_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();

    try {
      return withTransaction(this.db, () => {
        const tl = this.db
          .prepare("SELECT id, project_id, ir_hash, run_mode FROM timelines WHERE id = ?")
          .get(input.timelineId) as
          | { id: string; project_id: string; ir_hash: string; run_mode: RunMode }
          | undefined;

        if (!tl) {
          throw new EngineError({
            code: "ERR_DB_NOT_FOUND",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Timeline '${input.timelineId}' was not found.`,
          });
        }

        const attemptRow = this.db
          .prepare(
            "SELECT COALESCE(MAX(attempt_number), 0) AS max_att FROM render_jobs WHERE timeline_id = ?"
          )
          .get(input.timelineId) as { max_att: number };
        const attemptNumber = attemptRow.max_att + 1;

        this.db
          .prepare(
            `INSERT INTO render_jobs (
              id, project_id, timeline_id, ir_hash, run_mode, status,
              attempt_number, parent_job_id, output_dir, created_at
            ) VALUES (?, ?, ?, ?, ?, 'queued', ?, NULL, ?, ?)`
          )
          .run(id, tl.project_id, tl.id, tl.ir_hash, tl.run_mode, attemptNumber, input.outputDir, now);

        this.insertEvent({
          jobId: id,
          eventType: "job_queued",
          fromStatus: null,
          toStatus: "queued",
          stepName: "queued",
          payload: { attemptNumber },
          createdAt: now,
        });

        return this.requireJob(id);
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.enqueueJob");
    }
  }

  createRetryAttempt(input: {
    id?: string;
    parentJobId: string;
    outputDir: string;
    nowIso?: string;
  }): PersistedRenderJob {
    const id = input.id ?? `job_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();

    try {
      return withTransaction(this.db, () => {
        const parent = this.requireJob(input.parentJobId);
        if (parent.status !== "failed" && parent.status !== "cancelled") {
          throw new EngineError({
            code: "ERR_DB_INVALID_STATE_TRANSITION",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Cannot retry job '${parent.id}' in non-retryable status '${parent.status}'. Only 'failed' or 'cancelled' jobs can be retried.`,
            details: { parentJobId: parent.id, status: parent.status },
          });
        }

        const attemptRow = this.db
          .prepare(
            "SELECT COALESCE(MAX(attempt_number), 0) AS max_att FROM render_jobs WHERE timeline_id = ?"
          )
          .get(parent.timelineId) as { max_att: number };
        const attemptNumber = attemptRow.max_att + 1;

        this.db
          .prepare(
            `INSERT INTO render_jobs (
              id, project_id, timeline_id, ir_hash, run_mode, status,
              attempt_number, parent_job_id, output_dir, created_at
            ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`
          )
          .run(
            id,
            parent.projectId,
            parent.timelineId,
            parent.irHash,
            parent.runMode,
            attemptNumber,
            parent.id,
            input.outputDir,
            now
          );

        this.insertEvent({
          jobId: id,
          eventType: "retry_created",
          fromStatus: null,
          toStatus: "queued",
          stepName: "queued",
          payload: { parentJobId: parent.id, attemptNumber },
          createdAt: now,
        });

        return this.requireJob(id);
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.createRetryAttempt");
    }
  }

  claimQueuedJob(input: {
    jobId: string;
    workerRunId: string;
    workerPid: number;
    leaseDurationMs?: number;
    nowIso?: string;
  }): PersistedRenderJob {
    const now = input.nowIso ?? new Date().toISOString();
    const leaseMs = input.leaseDurationMs ?? 30_000;
    const leaseExpires = addMsIso(now, leaseMs);

    try {
      return withTransaction(this.db, () => {
        const current = this.requireJob(input.jobId);
        this.assertValidTransition(current.status, "ingesting_assets");
        if (current.cancelRequested) {
          throw new EngineError({
            code: "ERR_DB_INVALID_STATE_TRANSITION",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Job '${current.id}' has pending cancellation and cannot be claimed.`,
          });
        }

        const res = this.db
          .prepare(
            `UPDATE render_jobs
             SET status = 'ingesting_assets',
                 worker_run_id = ?,
                 worker_pid = ?,
                 lease_heartbeat_at = ?,
                 lease_expires_at = ?,
                 current_step = 'ingesting_assets',
                 progress_pct = 5,
                 started_at = ?
             WHERE id = ? AND status = 'queued' AND cancel_requested = 0`
          )
          .run(input.workerRunId, input.workerPid, now, leaseExpires, now, current.id);

        if (res.changes !== 1) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: true,
            message: `Failed to claim queued job '${current.id}'; status changed concurrently.`,
          });
        }

        this.insertEvent({
          jobId: current.id,
          eventType: "worker_claimed",
          fromStatus: "queued",
          toStatus: "ingesting_assets",
          stepName: "ingesting_assets",
          workerRunId: input.workerRunId,
          payload: { workerPid: input.workerPid, leaseExpiresAt: leaseExpires },
          createdAt: now,
        });

        return this.requireJob(current.id);
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.claimQueuedJob");
    }
  }

  heartbeatJob(input: {
    jobId: string;
    workerRunId: string;
    leaseDurationMs?: number;
    nowIso?: string;
  }): PersistedRenderJob {
    const now = input.nowIso ?? new Date().toISOString();
    const leaseExpires = addMsIso(now, input.leaseDurationMs ?? 30_000);

    try {
      return withTransaction(this.db, () => {
        const current = this.requireJob(input.jobId);
        if (!ACTIVE_JOB_STATUSES.has(current.status)) {
          throw new EngineError({
            code: "ERR_DB_INVALID_STATE_TRANSITION",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Cannot heartbeat job '${current.id}' in non-active status '${current.status}'.`,
          });
        }
        if (current.workerRunId !== input.workerRunId) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Stale worker_run_id '${input.workerRunId}' rejected for job '${current.id}' (owned by '${current.workerRunId}').`,
          });
        }

        const res = this.db
          .prepare(
            `UPDATE render_jobs
             SET lease_heartbeat_at = ?, lease_expires_at = ?
             WHERE id = ? AND worker_run_id = ? AND status = ?`
          )
          .run(now, leaseExpires, current.id, input.workerRunId, current.status);

        if (res.changes !== 1) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Worker lease check failed during heartbeat for job '${current.id}'.`,
          });
        }

        this.insertEvent({
          jobId: current.id,
          eventType: "heartbeat",
          fromStatus: current.status,
          toStatus: current.status,
          stepName: current.currentStep,
          workerRunId: input.workerRunId,
          payload: { leaseExpiresAt: leaseExpires },
          createdAt: now,
        });

        return this.requireJob(current.id);
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.heartbeatJob");
    }
  }

  transitionJobStatus(input: {
    jobId: string;
    workerRunId: string;
    toStatus: Exclude<RenderJobStatus, "queued" | "failed" | "cancelled">;
    stepName?: string;
    progressPct?: number;
    leaseDurationMs?: number;
    nowIso?: string;
  }): PersistedRenderJob {
    const now = input.nowIso ?? new Date().toISOString();
    const leaseExpires = addMsIso(now, input.leaseDurationMs ?? 30_000);

    try {
      return withTransaction(this.db, () => {
        const current = this.requireJob(input.jobId);
        if (current.workerRunId !== input.workerRunId) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Stale worker_run_id '${input.workerRunId}' cannot transition job '${current.id}'.`,
          });
        }
        this.assertValidTransition(current.status, input.toStatus);

        const isSucceeded = input.toStatus === "succeeded";
        const progress = input.progressPct ?? (isSucceeded ? 100 : current.progressPct);
        const step = input.stepName ?? input.toStatus;

        const res = this.db
          .prepare(
            `UPDATE render_jobs
             SET status = ?,
                 current_step = ?,
                 progress_pct = ?,
                 lease_heartbeat_at = ?,
                 lease_expires_at = ?,
                 finished_at = CASE WHEN ? THEN ? ELSE finished_at END
             WHERE id = ? AND worker_run_id = ? AND status = ?`
          )
          .run(
            input.toStatus,
            step,
            progress,
            now,
            isSucceeded ? now : leaseExpires,
            isSucceeded ? 1 : 0,
            now,
            current.id,
            input.workerRunId,
            current.status
          );

        if (res.changes !== 1) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Concurrent state modification detected on job '${current.id}'.`,
          });
        }

        this.insertEvent({
          jobId: current.id,
          eventType: isSucceeded ? "job_succeeded" : "step_started",
          fromStatus: current.status,
          toStatus: input.toStatus,
          stepName: step,
          workerRunId: input.workerRunId,
          payload: { progressPct: progress },
          createdAt: now,
        });

        return this.requireJob(current.id);
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.transitionJobStatus");
    }
  }

  failJob(input: {
    jobId: string;
    workerRunId?: string | null;
    errorCode: string;
    errorMessage: string;
    nowIso?: string;
  }): PersistedRenderJob {
    const now = input.nowIso ?? new Date().toISOString();

    try {
      return withTransaction(this.db, () => {
        const current = this.requireJob(input.jobId);
        this.assertValidTransition(current.status, "failed");

        if (ACTIVE_JOB_STATUSES.has(current.status) && current.workerRunId !== input.workerRunId) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Stale worker_run_id '${input.workerRunId ?? null}' cannot fail active job '${current.id}'.`,
          });
        }

        const res = this.db
          .prepare(
            `UPDATE render_jobs
             SET status = 'failed',
                 error_code = ?,
                 error_message = ?,
                 finished_at = ?
             WHERE id = ? AND status = ?`
          )
          .run(input.errorCode, input.errorMessage, now, current.id, current.status);

        if (res.changes !== 1) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Job '${current.id}' could not transition to failed due to concurrent update.`,
          });
        }

        this.insertEvent({
          jobId: current.id,
          eventType: "job_failed",
          fromStatus: current.status,
          toStatus: "failed",
          stepName: current.currentStep,
          workerRunId: input.workerRunId ?? current.workerRunId,
          payload: { errorCode: input.errorCode, errorMessage: input.errorMessage },
          createdAt: now,
        });

        return this.requireJob(current.id);
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.failJob");
    }
  }

  requestCancellation(input: {
    jobId: string;
    reason?: string;
    nowIso?: string;
  }): PersistedRenderJob {
    const now = input.nowIso ?? new Date().toISOString();

    try {
      return withTransaction(this.db, () => {
        const current = this.requireJob(input.jobId);
        if (TERMINAL_JOB_STATUSES.has(current.status)) {
          throw new EngineError({
            code: "ERR_DB_INVALID_STATE_TRANSITION",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Cannot cancel job '${current.id}' already in terminal status '${current.status}'.`,
          });
        }

        if (current.status === "queued") {
          this.db
            .prepare(
              `UPDATE render_jobs
               SET cancel_requested = 1,
                   status = 'cancelled',
                   error_code = 'ERR_JOB_CANCELLED',
                   error_message = ?,
                   finished_at = ?
               WHERE id = ? AND status = 'queued'`
            )
            .run(input.reason ?? "Cancelled while queued.", now, current.id);

          this.insertEvent({
            jobId: current.id,
            eventType: "cancel_requested",
            fromStatus: "queued",
            toStatus: "cancelled",
            payload: input.reason ? { reason: input.reason } : null,
            createdAt: now,
          });
          this.insertEvent({
            jobId: current.id,
            eventType: "job_cancelled",
            fromStatus: "queued",
            toStatus: "cancelled",
            createdAt: now,
          });
        } else {
          this.db
            .prepare("UPDATE render_jobs SET cancel_requested = 1 WHERE id = ?")
            .run(current.id);

          this.insertEvent({
            jobId: current.id,
            eventType: "cancel_requested",
            fromStatus: current.status,
            toStatus: current.status,
            stepName: current.currentStep,
            workerRunId: current.workerRunId,
            payload: input.reason ? { reason: input.reason } : null,
            createdAt: now,
          });
        }

        return this.requireJob(current.id);
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.requestCancellation");
    }
  }

  acknowledgeCancellation(input: {
    jobId: string;
    workerRunId: string;
    reason?: string;
    nowIso?: string;
  }): PersistedRenderJob {
    const now = input.nowIso ?? new Date().toISOString();

    try {
      return withTransaction(this.db, () => {
        const current = this.requireJob(input.jobId);
        if (current.workerRunId !== input.workerRunId) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Stale worker_run_id '${input.workerRunId}' cannot finalize cancellation on job '${current.id}'.`,
          });
        }
        this.assertValidTransition(current.status, "cancelled");

        const cancelRes = this.db
          .prepare(
            `UPDATE render_jobs
             SET status = 'cancelled',
                 cancel_requested = 1,
                 error_code = 'ERR_JOB_CANCELLED',
                 error_message = ?,
                 finished_at = ?
             WHERE id = ? AND worker_run_id = ? AND status = ?`
          )
          .run(
            input.reason ?? "Cooperative cancellation completed.",
            now,
            current.id,
            input.workerRunId,
            current.status
          );

        if (cancelRes.changes !== 1) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Concurrent state modification detected while acknowledging cancellation for job '${current.id}'.`,
          });
        }

        this.insertEvent({
          jobId: current.id,
          eventType: "job_cancelled",
          fromStatus: current.status,
          toStatus: "cancelled",
          stepName: current.currentStep,
          workerRunId: input.workerRunId,
          payload: input.reason ? { reason: input.reason } : null,
          createdAt: now,
        });

        return this.requireJob(current.id);
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.acknowledgeCancellation");
    }
  }

  /**
   * Recovers interrupted active jobs whose worker_run_id does not belong to
   * `currentWorkerRunId` and whose lease has expired. Guards against PID reuse by
   * matching `(id, status, worker_run_id)` strictly inside the transaction.
   */
  recoverStaleActiveJobs(input: {
    currentWorkerRunId: string;
    nowIso?: string;
  }): PersistedRenderJob[] {
    const now = input.nowIso ?? new Date().toISOString();

    try {
      return withTransaction(this.db, () => {
        const staleRows = this.db
          .prepare(
            `SELECT * FROM render_jobs
             WHERE status IN (
               'ingesting_assets', 'aligning_speech', 'compiling_timeline',
               'mixing_audio', 'rendering_video', 'muxing_av', 'verifying_qc'
             )
               AND (
                 worker_run_id IS NULL
                 OR (worker_run_id != ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
               )`
          )
          .all(input.currentWorkerRunId, now) as unknown as RawJobRow[];

        const recovered: PersistedRenderJob[] = [];
        for (const row of staleRows) {
          const upd = this.db
            .prepare(
              `UPDATE render_jobs
               SET status = 'failed',
                   error_code = 'ERR_PROCESS_INTERRUPTED',
                   error_message = 'Recovered stale worker lease after interruption.',
                   finished_at = ?
               WHERE id = ? AND status = ? AND worker_run_id IS ?`
            )
            .run(now, row.id, row.status, row.worker_run_id);

          if (upd.changes === 1) {
            this.insertEvent({
              jobId: row.id,
              eventType: "recovery_interrupted",
              fromStatus: row.status,
              toStatus: "failed",
              stepName: row.current_step,
              workerRunId: row.worker_run_id,
              payload: {
                recoveredByWorkerRunId: input.currentWorkerRunId,
                stalePid: row.worker_pid,
                staleLeaseExpiresAt: row.lease_expires_at,
              },
              createdAt: now,
            });
            recovered.push(this.requireJob(row.id));
          }
        }
        return recovered;
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.recoverStaleActiveJobs");
    }
  }

  getJobById(jobId: string): PersistedRenderJob | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM render_jobs WHERE id = ?")
        .get(jobId) as RawJobRow | undefined;
      return row ? mapJobRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.getJobById");
    }
  }

  listJobsByProject(projectId: string): PersistedRenderJob[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM render_jobs WHERE project_id = ? ORDER BY created_at ASC, attempt_number ASC")
        .all(projectId) as unknown as RawJobRow[];
      return rows.map(mapJobRow);
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.listJobsByProject");
    }
  }

  listJobEvents(jobId: string): JobEventRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM job_events WHERE job_id = ? ORDER BY created_at ASC, rowid ASC")
        .all(jobId) as unknown as RawEventRow[];
      return rows.map(mapEventRow);
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.listJobEvents");
    }
  }

  private insertReceiptAndQcChecks(input: {
    id?: string;
    receipt: RenderReceiptV1;
    nowIso: string;
  }): PersistedRenderReceipt {
    const parsed = RenderReceiptV1Schema.safeParse(input.receipt);
    if (!parsed.success) {
      throw new EngineError({
        code: "ERR_SCHEMA_INVALID",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `Invalid RenderReceiptV1 payload: ${parsed.error.message}`,
      });
    }

    const receipt = parsed.data;
    const receiptId = input.id ?? `rcp_${randomUUID()}`;
    const receiptJson = serializeCanonicalJson(receipt);

    this.db
      .prepare(
        `INSERT INTO render_receipts (
          id, job_id, project_id, run_mode, ir_hash,
          output_video_sha256, receipt_json, qc_passed, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        receiptId,
        receipt.jobId,
        receipt.projectId,
        receipt.runMode,
        receipt.determinism.irHash,
        receipt.determinism.outputVideoSha256,
        receiptJson,
        receipt.qcReport.passed ? 1 : 0,
        input.nowIso
      );

    const insertCheck = this.db.prepare(
      `INSERT INTO qc_checks (
        id, receipt_id, check_type, passed, severity, expected_value, actual_value
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    );

    for (const check of receipt.qcReport.checks) {
      insertCheck.run(
        `qc_${randomUUID()}`,
        receiptId,
        check.checkType,
        check.passed ? 1 : 0,
        check.severity,
        check.expected,
        check.actual
      );
    }

    return this.getReceiptByJobId(receipt.jobId)!;
  }

  recordReceipt(input: {
    id?: string;
    receipt: RenderReceiptV1;
    nowIso?: string;
  }): PersistedRenderReceipt {
    const now = input.nowIso ?? new Date().toISOString();
    try {
      return withTransaction(this.db, () =>
        this.insertReceiptAndQcChecks({ id: input.id, receipt: input.receipt, nowIso: now })
      );
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.recordReceipt");
    }
  }

  /**
   * Atomically persists `render_receipts`, `qc_checks`, committed `render_artifacts`,
   * and transitions `render_jobs` to `succeeded` inside a single SQLite transaction,
   * enforcing active worker lease ownership and state-machine invariants.
   */
  commitSucceededRender(input: {
    jobId: string;
    workerRunId: string;
    receipt: RenderReceiptV1;
    receiptId?: string;
    committedArtifacts: Array<{
      artifactRole: RenderArtifactRole;
      storageRelpath: string;
      sha256: string | null;
      byteSize: number | null;
    }>;
    nowIso?: string;
  }): { job: PersistedRenderJob; receipt: PersistedRenderReceipt } {
    const now = input.nowIso ?? new Date().toISOString();
    if (!input.receipt.qcReport.passed) {
      throw new EngineError({
        code: "ERR_QC_FAILED",
        category: "qc",
        stage: "qc_verify",
        retryable: false,
        message: "Cannot commit succeeded render when QC report did not pass.",
      });
    }
    if (input.receipt.jobId !== input.jobId) {
      throw new EngineError({
        code: "ERR_DB_CONSTRAINT_VIOLATION",
        category: "database",
        stage: "db",
        retryable: false,
        message: `Receipt jobId '${input.receipt.jobId}' does not match target job '${input.jobId}'.`,
      });
    }

    try {
      return withTransaction(this.db, () => {
        const current = this.requireJob(input.jobId);
        if (current.workerRunId !== input.workerRunId) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Stale worker_run_id '${input.workerRunId}' cannot commit render job '${current.id}'.`,
          });
        }
        if (current.cancelRequested) {
          throw new EngineError({
            code: "ERR_JOB_CANCELLED",
            category: "render",
            stage: "job_runner",
            retryable: false,
            message: `Render job '${current.id}' has pending cancellation and cannot commit.`,
          });
        }
        this.assertValidTransition(current.status, "succeeded");

        const receipt = this.insertReceiptAndQcChecks({
          id: input.receiptId,
          receipt: input.receipt,
          nowIso: now,
        });

        // Mark any remaining pre-commit staging rows as deleted, then record committed artifacts
        this.db
          .prepare(
            `UPDATE render_artifacts
             SET status = 'deleted'
             WHERE job_id = ? AND status = 'staging'`
          )
          .run(current.id);

        const insertArt = this.db.prepare(
          `INSERT INTO render_artifacts (
            id, job_id, attempt_number, artifact_role, storage_relpath,
            sha256, byte_size, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'committed', ?)`
        );
        for (const art of input.committedArtifacts) {
          insertArt.run(
            `rart_${randomUUID()}`,
            current.id,
            current.attemptNumber,
            art.artifactRole,
            art.storageRelpath,
            art.sha256 ?? null,
            art.byteSize ?? null,
            now
          );
        }

        const upd = this.db
          .prepare(
            `UPDATE render_jobs
             SET status = 'succeeded',
                 current_step = 'completed',
                 progress_pct = 100,
                 lease_heartbeat_at = ?,
                 lease_expires_at = ?,
                 finished_at = ?
             WHERE id = ? AND worker_run_id = ? AND status = 'verifying_qc' AND cancel_requested = 0`
          )
          .run(now, now, now, current.id, input.workerRunId);

        if (upd.changes !== 1) {
          throw new EngineError({
            code: "ERR_DB_STALE_WORKER_LEASE",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Concurrent state modification or cancellation prevented committing job '${current.id}'.`,
          });
        }

        this.insertEvent({
          jobId: current.id,
          eventType: "job_succeeded",
          fromStatus: current.status,
          toStatus: "succeeded",
          stepName: "completed",
          workerRunId: input.workerRunId,
          payload: { progressPct: 100, receiptId: receipt.id },
          createdAt: now,
        });

        return {
          job: this.requireJob(current.id),
          receipt,
        };
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.commitSucceededRender");
    }
  }

  getReceiptByJobId(jobId: string): PersistedRenderReceipt | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM render_receipts WHERE job_id = ?")
        .get(jobId) as RawReceiptRow | undefined;
      return row ? mapReceiptRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.getReceiptByJobId");
    }
  }

  listQcChecksByReceiptId(receiptId: string): PersistedQcCheck[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM qc_checks WHERE receipt_id = ? ORDER BY rowid ASC")
        .all(receiptId) as unknown as RawQcCheckRow[];
      return rows.map(mapQcCheckRow);
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.listQcChecksByReceiptId");
    }
  }

  recordRenderInputSnapshot(input: {
    id?: string;
    jobId: string;
    projectId: string;
    timelineId: string;
    irHash: string;
    styleSnapshotId?: string | null;
    styleHash?: string | null;
    renderInputHash: string;
    rendererVersion: string;
    inputPayload: unknown;
    nowIso?: string;
  }): PersistedRenderInputSnapshot {
    const id = input.id ?? `rinp_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();
    const inputJson = serializeCanonicalJson(input.inputPayload);

    try {
      return withTransaction(this.db, () => {
        const existing = this.getRenderInputSnapshotByJobId(input.jobId);
        if (existing) {
          if (existing.renderInputHash !== input.renderInputHash) {
            throw new EngineError({
              code: "ERR_DB_CONSTRAINT_VIOLATION",
              category: "database",
              stage: "db",
              retryable: false,
              message: `Render input snapshot for job '${input.jobId}' already exists with different hash '${existing.renderInputHash}'.`,
            });
          }
          return existing;
        }

        this.db
          .prepare(
            `INSERT INTO render_input_snapshots (
              id, job_id, project_id, timeline_id, ir_hash, style_snapshot_id,
              style_hash, render_input_hash, renderer_version, input_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            input.jobId,
            input.projectId,
            input.timelineId,
            input.irHash,
            input.styleSnapshotId ?? null,
            input.styleHash ?? null,
            input.renderInputHash,
            input.rendererVersion,
            inputJson,
            now
          );

        return this.getRenderInputSnapshotByJobId(input.jobId)!;
      });
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.recordRenderInputSnapshot");
    }
  }

  getRenderInputSnapshotByJobId(jobId: string): PersistedRenderInputSnapshot | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM render_input_snapshots WHERE job_id = ?")
        .get(jobId) as RawRenderInputSnapshotRow | undefined;
      return row
        ? {
            id: row.id,
            jobId: row.job_id,
            projectId: row.project_id,
            timelineId: row.timeline_id,
            irHash: row.ir_hash,
            styleSnapshotId: row.style_snapshot_id,
            styleHash: row.style_hash,
            renderInputHash: row.render_input_hash,
            rendererVersion: row.renderer_version,
            inputJson: row.input_json,
            createdAt: row.created_at,
          }
        : null;
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.getRenderInputSnapshotByJobId");
    }
  }

  registerRenderArtifact(input: {
    id?: string;
    jobId: string;
    attemptNumber: number;
    artifactRole: RenderArtifactRole;
    storageRelpath: string;
    sha256?: string | null;
    byteSize?: number | null;
    status: RenderArtifactStatus;
    nowIso?: string;
  }): PersistedRenderArtifact {
    const id = input.id ?? `rart_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();

    try {
      this.db
        .prepare(
          `INSERT INTO render_artifacts (
            id, job_id, attempt_number, artifact_role, storage_relpath,
            sha256, byte_size, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.jobId,
          input.attemptNumber,
          input.artifactRole,
          input.storageRelpath,
          input.sha256 ?? null,
          input.byteSize ?? null,
          input.status,
          now
        );

      const row = this.db
        .prepare("SELECT * FROM render_artifacts WHERE id = ?")
        .get(id) as unknown as RawRenderArtifactRow;
      return {
        id: row.id,
        jobId: row.job_id,
        attemptNumber: row.attempt_number,
        artifactRole: row.artifact_role,
        storageRelpath: row.storage_relpath,
        sha256: row.sha256,
        byteSize: row.byte_size,
        status: row.status,
        createdAt: row.created_at,
      };
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.registerRenderArtifact");
    }
  }

  updateRenderArtifactStatus(input: {
    artifactId: string;
    status: RenderArtifactStatus;
    storageRelpath?: string;
    sha256?: string | null;
    byteSize?: number | null;
  }): void {
    try {
      const res = this.db
        .prepare(
          `UPDATE render_artifacts
           SET status = ?,
               storage_relpath = COALESCE(?, storage_relpath),
               sha256 = COALESCE(?, sha256),
               byte_size = COALESCE(?, byte_size)
           WHERE id = ?`
        )
        .run(
          input.status,
          input.storageRelpath ?? null,
          input.sha256 ?? null,
          input.byteSize ?? null,
          input.artifactId
        );
      if (res.changes !== 1) {
        throw new EngineError({
          code: "ERR_DB_NOT_FOUND",
          category: "database",
          stage: "db",
          retryable: false,
          message: `Render artifact '${input.artifactId}' was not found.`,
        });
      }
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.updateRenderArtifactStatus");
    }
  }

  listRenderArtifactsByJobId(jobId: string): PersistedRenderArtifact[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM render_artifacts WHERE job_id = ? ORDER BY created_at ASC, rowid ASC")
        .all(jobId) as unknown as RawRenderArtifactRow[];
      return rows.map((row) => ({
        id: row.id,
        jobId: row.job_id,
        attemptNumber: row.attempt_number,
        artifactRole: row.artifact_role,
        storageRelpath: row.storage_relpath,
        sha256: row.sha256,
        byteSize: row.byte_size,
        status: row.status,
        createdAt: row.created_at,
      }));
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.listRenderArtifactsByJobId");
    }
  }

  listCommittedReceiptArtifactPaths(): Set<string> {
    try {
      const rows = this.db
        .prepare("SELECT receipt_json FROM render_receipts")
        .all() as Array<{ receipt_json: string }>;
      const paths = new Set<string>();
      for (const r of rows) {
        try {
          const parsed = JSON.parse(r.receipt_json) as RenderReceiptV1;
          if (parsed.artifacts.finalMp4Path) paths.add(parsed.artifacts.finalMp4Path);
          if (parsed.artifacts.silentVideoPath) paths.add(parsed.artifacts.silentVideoPath);
          if (parsed.artifacts.mixedAudioPath) paths.add(parsed.artifacts.mixedAudioPath);
          if (parsed.artifacts.timelineIrPath) paths.add(parsed.artifacts.timelineIrPath);
          if (parsed.artifacts.captionsSrtPath) paths.add(parsed.artifacts.captionsSrtPath);
        } catch {
          // Ignore malformed row gracefully
        }
      }
      return paths;
    } catch (err) {
      throw mapSqliteError(err, "JobRepository.listCommittedReceiptArtifactPaths");
    }
  }
}
