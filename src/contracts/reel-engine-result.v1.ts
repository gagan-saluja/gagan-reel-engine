import { z } from "zod";
import {
  AttestationStatusSchema,
  IsoDatetimeSchema,
  NonEmptyStringSchema,
  RunModeSchema,
  Sha256HexSchema,
} from "./common.js";

/**
 * Outbound Execution Result Contract (`ReelEngineResultV1`, Stage 4).
 *
 * Emitted atomically to `<HANDOFF_DIR>/inbox/<handoffId>.result.json` so
 * Creator OS can ingest render outcomes, QC summaries, receipt references,
 * and final output paths without reading Reel Engine SQLite directly.
 */

export const ReelEngineQcCheckSummarySchema = z.strictObject({
  checkName: NonEmptyStringSchema,
  passed: z.boolean(),
  severity: z.enum(["critical", "warning", "info"]),
  actualValue: z.string().nullable(),
  expectedRule: z.string().nullable(),
  message: z.string(),
});
export type ReelEngineQcCheckSummary = z.infer<typeof ReelEngineQcCheckSummarySchema>;

export const ReelEngineArtifactSummarySchema = z.strictObject({
  artifactKind: z.string().min(1),
  relpath: NonEmptyStringSchema,
  sha256: Sha256HexSchema,
  byteSize: z.number().int().nonnegative(),
});
export type ReelEngineArtifactSummary = z.infer<typeof ReelEngineArtifactSummarySchema>;

export const ReelEngineResultStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type ReelEngineResultStatus = z.infer<typeof ReelEngineResultStatusSchema>;

export const ReelEngineResultV1Schema = z
  .strictObject({
    contractVersion: z.literal("reel-engine-result.v1"),
    handoffId: NonEmptyStringSchema,
    contentItemId: NonEmptyStringSchema,
    engineProjectId: NonEmptyStringSchema,
    jobId: NonEmptyStringSchema,
    attemptNumber: z.number().int().positive(),
    status: ReelEngineResultStatusSchema,
    runMode: RunModeSchema,
    attestationStatus: AttestationStatusSchema,
    receiptId: NonEmptyStringSchema.nullable(),
    irHash: Sha256HexSchema.nullable(),
    outputVideoPath: NonEmptyStringSchema.nullable(),
    outputVideoSha256: Sha256HexSchema.nullable(),
    outputDurationMs: z.number().int().nonnegative().nullable(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    fileSizeBytes: z.number().int().nonnegative().nullable(),
    qcPassed: z.boolean(),
    qcChecks: z.array(ReelEngineQcCheckSummarySchema),
    artifacts: z.array(ReelEngineArtifactSummarySchema),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    updatedAt: IsoDatetimeSchema,
  })
  .superRefine((res, ctx) => {
    if (res.status === "succeeded") {
      if (!res.receiptId) {
        ctx.addIssue({
          code: "custom",
          path: ["receiptId"],
          message: "Succeeded ReelEngineResultV1 must include receiptId.",
        });
      }
      if (!res.qcPassed) {
        ctx.addIssue({
          code: "custom",
          path: ["qcPassed"],
          message: "Succeeded ReelEngineResultV1 must have qcPassed=true.",
        });
      }
      if (!res.outputVideoPath || !res.outputVideoSha256) {
        ctx.addIssue({
          code: "custom",
          path: ["outputVideoPath"],
          message: "Succeeded ReelEngineResultV1 must include outputVideoPath and outputVideoSha256.",
        });
      }
    }
  });
export type ReelEngineResultV1 = z.infer<typeof ReelEngineResultV1Schema>;
