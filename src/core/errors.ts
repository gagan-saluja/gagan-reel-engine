/**
 * Structured error taxonomy for Gagan Reel Engine (Stage 1.2).
 *
 * Mirrors the validation gates and structured error envelope defined in
 * docs/stage-1/architecture-and-contract-design.md (Section 10).
 */

export type EngineErrorCategory =
  | "validation"
  | "trust_boundary"
  | "database"
  | "asset_integrity"
  | "speech"
  | "timeline"
  | "render"
  | "qc"
  | "internal";

export type EngineErrorStage =
  | "contracts"
  | "core"
  | "db"
  | "handoff_ingest"
  | "asset_ingest"
  | "speech_alignment"
  | "timeline_compiler"
  | "audio_mix"
  | "video_render"
  | "av_mux"
  | "qc_verify"
  | "job_runner";

export type EngineErrorCode =
  | "ERR_SCHEMA_INVALID"
  | "ERR_UNSUPPORTED_CONTRACT_VERSION"
  | "ERR_APPROVAL_MISSING_OR_STALE"
  | "ERR_APPROVAL_ATTESTATION_FAILED"
  | "ERR_UNMATERIALIZED_RENDER_URL"
  | "ERR_UNSAFE_CONTRACT_PAYLOAD"
  | "ERR_CANONICAL_JSON_INVALID"
  | "ERR_INVALID_RATIONAL_FPS"
  | "ERR_INVALID_TIME_CONVERSION"
  | "ERR_DB_CONNECTION_FAILED"
  | "ERR_DB_MIGRATION_FAILED"
  | "ERR_DB_CONSTRAINT_VIOLATION"
  | "ERR_DB_NOT_FOUND"
  | "ERR_DB_INVALID_STATE_TRANSITION"
  | "ERR_DB_STALE_WORKER_LEASE"
  | "ERR_ASSET_MISSING"
  | "ERR_ASSET_SHA256_MISMATCH"
  | "ERR_ASSET_CORRUPT"
  | "ERR_ASSET_STORAGE_FAILED"
  | "ERR_UNSUPPORTED_MEDIA_TYPE"
  | "ERR_MEDIA_CORRUPT_FFPROBE"
  | "ERR_UNSUPPORTED_MEDIA_CODEC"
  | "ERR_FFPROBE_UNAVAILABLE"
  | "ERR_FFPROBE_TIMEOUT"
  | "ERR_FFPROBE_FAILED"
  | "ERR_SPEECH_WORKER_FAILED"
  | "ERR_SPEECH_TIMEOUT"
  | "ERR_SPEECH_ALIGNMENT_INVALID"
  | "ERR_EXTERNAL_TIMING_PARSE_FAILED"
  | "ERR_EMPTY_NARRATION_FOR_REQUIRED_MODE"
  | "ERR_PRODUCTION_PROFILE_NOT_FOUND"
  | "ERR_STYLE_PACK_NOT_FOUND"
  | "ERR_INVALID_STYLE_PACK"
  | "ERR_UNKNOWN_SCENE_TYPE"
  | "ERR_INVALID_SCENE_PROPS"
  | "ERR_UNSUPPORTED_SEGMENT_MODE"
  | "ERR_UNMAPPED_SEGMENT"
  | "ERR_TRANSITION_OVERLAP_EXCEEDS_SCENE"
  | "ERR_TIMELINE_COMPILATION_FAILED"
  | "ERR_FRAME_GAP_OR_OVERLAP"
  | "ERR_CLOCK_CONVERSION_MISMATCH"
  | "ERR_AUDIO_TRIM_EXCEEDS_SOURCE"
  | "ERR_RENDER_PLAN_INVALID"
  | "ERR_FONT_MISSING_OR_UNSUPPORTED"
  | "ERR_REMOTION_RENDER_FAILED"
  | "ERR_FFMPEG_FAILED"
  | "ERR_AUDIO_GRAPH_FAILED"
  | "ERR_MUX_FAILED"
  | "ERR_QC_FAILED"
  | "ERR_CONCURRENCY_LIMIT_EXCEEDED"
  | "ERR_QC_FRAME_COUNT_MISMATCH"
  | "ERR_QC_OUTPUT_DURATION_MISMATCH"
  | "ERR_QC_AV_SYNC_OUT_OF_RANGE"
  | "ERR_QC_LUFS_OUT_OF_RANGE"
  | "ERR_QC_AUDIO_CLIPPING"
  | "ERR_PROCESS_INTERRUPTED"
  | "ERR_JOB_CANCELLED"
  | "ERR_MEDIA_ANALYSIS_FAILED"
  | "ERR_PROVIDER_UNAVAILABLE";

export interface StructuredEngineError {
  code: EngineErrorCode;
  category: EngineErrorCategory;
  stage: EngineErrorStage;
  retryable: boolean;
  message: string;
  remediation?: string;
  details?: Record<string, unknown>;
}

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly category: EngineErrorCategory;
  readonly stage: EngineErrorStage;
  readonly retryable: boolean;
  readonly remediation?: string;
  readonly details?: Record<string, unknown>;

  constructor(payload: StructuredEngineError, options?: { cause?: unknown }) {
    super(payload.message, options);
    this.name = "EngineError";
    this.code = payload.code;
    this.category = payload.category;
    this.stage = payload.stage;
    this.retryable = payload.retryable;
    this.remediation = payload.remediation;
    this.details = payload.details;
  }

  toStructured(): StructuredEngineError {
    return {
      code: this.code,
      category: this.category,
      stage: this.stage,
      retryable: this.retryable,
      message: this.message,
      ...(this.remediation !== undefined ? { remediation: this.remediation } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}
