import { z } from "zod";
import {
  AttestationStatusSchema,
  IsoDatetimeSchema,
  NonEmptyStringSchema,
  RunModeSchema,
  SafeMetadataRecordSchema,
  Sha256HexSchema,
} from "./common.js";

/**
 * Render Job, Receipt & QC Report Contracts (Stage 1.2).
 *
 * Mirrors docs/stage-1/architecture-and-contract-design.md (Section 4.5, Section 9, Section 10).
 */

export const RenderJobStatusSchema = z.enum([
  "queued",
  "ingesting_assets",
  "aligning_speech",
  "compiling_timeline",
  "mixing_audio",
  "rendering_video",
  "muxing_av",
  "verifying_qc",
  "succeeded",
  "failed",
  "cancelled",
]);
export type RenderJobStatus = z.infer<typeof RenderJobStatusSchema>;

export const RenderJobRecordSchema = z.strictObject({
  jobId: NonEmptyStringSchema,
  projectId: NonEmptyStringSchema,
  timelineId: NonEmptyStringSchema,
  irHash: Sha256HexSchema,
  runMode: RunModeSchema,
  status: RenderJobStatusSchema,
  attemptNumber: z.number().int().positive(),
  workerRunId: NonEmptyStringSchema.nullable(),
  workerPid: z.number().int().positive().nullable(),
  leaseHeartbeatAt: IsoDatetimeSchema.nullable(),
  currentStep: NonEmptyStringSchema.nullable(),
  progressPct: z.number().int().min(0).max(100),
  cancelRequested: z.boolean(),
  outputDir: NonEmptyStringSchema,
  errorCode: NonEmptyStringSchema.nullable(),
  errorMessage: z.string().nullable(),
  createdAt: IsoDatetimeSchema,
  startedAt: IsoDatetimeSchema.nullable(),
  finishedAt: IsoDatetimeSchema.nullable(),
});
export type RenderJobRecord = z.infer<typeof RenderJobRecordSchema>;

export const QcCheckTypeSchema = z.enum([
  "frame_count",
  "output_duration",
  "av_sync_offset",
  "integrated_loudness",
  "true_peak",
  "stream_format",
  "visual_frames",
  "audio_silence",
  "freeze_frames",
  "letterbox_bars",
  "audio_clipping",
  "timeline_content",
]);
export type QcCheckType = z.infer<typeof QcCheckTypeSchema>;

export const QcCheckSchema = z.strictObject({
  checkType: QcCheckTypeSchema,
  passed: z.boolean(),
  severity: z.enum(["error", "warning", "info"]),
  expected: NonEmptyStringSchema,
  actual: NonEmptyStringSchema,
});
export type QcCheck = z.infer<typeof QcCheckSchema>;

export const QcReportSchema = z.strictObject({
  passed: z.boolean(),
  videoStream: z.strictObject({
    codec: NonEmptyStringSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    avgFps: NonEmptyStringSchema,
    actualFrameCount: z.number().int().nonnegative(),
    actualDurationMs: z.number().finite().nonnegative(),
  }),
  audioStream: z
    .strictObject({
      codec: NonEmptyStringSchema,
      sampleRateHz: z.number().int().positive(),
      channels: z.number().int().positive(),
      initialPadding: z.number().int().nonnegative(),
      actualDurationMs: z.number().finite().nonnegative(),
      integratedLufs: z.number().finite(),
      truePeakDbtp: z.number().finite(),
    })
    .nullable(),
  durationDeltaMs: z.number().finite(),
  avSyncOffsetMs: z.number().finite().nullable(),
  checks: z.array(QcCheckSchema).min(1),
});
export type QcReport = z.infer<typeof QcReportSchema>;

export const RenderReceiptV1Schema = z
  .strictObject({
    receiptVersion: z.literal("render-receipt.v1"),
    jobId: NonEmptyStringSchema,
    projectId: NonEmptyStringSchema,
    attemptNumber: z.number().int().positive().optional(),
    runMode: RunModeSchema,
    creatorOsOrigin: z.strictObject({
      handoffId: NonEmptyStringSchema.nullable(),
      contentItemId: NonEmptyStringSchema.nullable(),
      approvalRecordId: NonEmptyStringSchema.nullable(),
      materialFingerprint: NonEmptyStringSchema.nullable(),
      attestationStatus: AttestationStatusSchema,
    }),
    determinism: z.strictObject({
      inputContentHash: Sha256HexSchema,
      irHash: Sha256HexSchema,
      styleHash: Sha256HexSchema.optional(),
      renderInputHash: Sha256HexSchema.optional(),
      outputVideoSha256: Sha256HexSchema,
      outputAudioStemSha256: Sha256HexSchema.nullable(),
    }),
    environment: z.strictObject({
      nodeVersion: NonEmptyStringSchema,
      remotionVersion: z.literal("4.0.501"),
      ffmpegVersion: NonEmptyStringSchema,
      chromiumVersion: NonEmptyStringSchema.nullable(),
      speechBackend: NonEmptyStringSchema.nullable(),
      rendererVersion: NonEmptyStringSchema.optional(),
      videoEncoder: z.literal("libx264"),
      audioEncoder: z.literal("aac"),
      actualAudioInitialPaddingSamples: z.number().int().nonnegative().nullable(),
    }),
    artifacts: z.strictObject({
      finalMp4Path: NonEmptyStringSchema,
      silentVideoPath: NonEmptyStringSchema.nullable(),
      mixedAudioPath: NonEmptyStringSchema.nullable(),
      timelineIrPath: NonEmptyStringSchema,
      captionsSrtPath: NonEmptyStringSchema.nullable(),
    }),
    metrics: z.strictObject({
      totalFrames: z.number().int().positive(),
      expectedDurationMs: z.number().int().positive(),
      fileSizeBytes: z.number().int().positive(),
      stageTimingsMs: z.record(z.string(), z.number().finite().nonnegative()),
    }),
    qcReport: QcReportSchema,
    stage5Processing: SafeMetadataRecordSchema.optional(),
    completedAt: IsoDatetimeSchema,
  })
  .superRefine((receipt, ctx) => {
    if (
      receipt.runMode === "draft_preview" &&
      receipt.creatorOsOrigin.attestationStatus === "verified"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["creatorOsOrigin", "attestationStatus"],
        message: "draft_preview render receipts cannot carry 'verified' attestationStatus.",
      });
    }
  });
export type RenderReceiptV1 = z.infer<typeof RenderReceiptV1Schema>;
