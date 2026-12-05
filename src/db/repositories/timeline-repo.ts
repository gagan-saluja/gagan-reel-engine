import { randomUUID } from "node:crypto";
import {
  TimelineIRV1Schema,
  type EngineLanguage,
  type RunMode,
  type TimelineIRV1,
} from "../../contracts/index.js";
import { EngineError } from "../../core/errors.js";
import { serializeCanonicalJson } from "../../core/canonical-json.js";
import type { SqliteDb } from "../connection.js";
import { mapSqliteError } from "../errors.js";

export interface SpeechAlignmentRecord {
  id: string;
  audioAssetId: string;
  scriptHash: string;
  providerKind: string;
  language: EngineLanguage;
  alignmentJson: string;
  wordCount: number;
  meanConfidence: number | null;
  alignmentInputHash: string | null;
  createdAt: string;
}

export interface TimelineRecord {
  id: string;
  projectId: string;
  specSnapshotId: string;
  speechAlignmentId: string | null;
  styleSnapshotId: string | null;
  styleHash: string | null;
  compilerVersion: string;
  inputContentHash: string;
  irHash: string;
  runMode: RunMode;
  totalFrames: number;
  fpsNum: number;
  fpsDen: number;
  ir: TimelineIRV1;
  createdAt: string;
}

interface RawSpeechAlignmentRow {
  id: string;
  audio_asset_id: string;
  script_hash: string;
  provider_kind: string;
  language: EngineLanguage;
  alignment_json: string;
  word_count: number;
  mean_confidence: number | null;
  alignment_input_hash?: string | null;
  created_at: string;
}

interface RawTimelineRow {
  id: string;
  project_id: string;
  spec_snapshot_id: string;
  speech_alignment_id: string | null;
  style_snapshot_id?: string | null;
  style_hash?: string | null;
  compiler_version: string;
  input_content_hash: string;
  ir_hash: string;
  run_mode: RunMode;
  total_frames: number;
  fps_num: number;
  fps_den: number;
  ir_json: string;
  created_at: string;
}

function mapSpeechRow(row: RawSpeechAlignmentRow): SpeechAlignmentRecord {
  return {
    id: row.id,
    audioAssetId: row.audio_asset_id,
    scriptHash: row.script_hash,
    providerKind: row.provider_kind,
    language: row.language,
    alignmentJson: row.alignment_json,
    wordCount: row.word_count,
    meanConfidence: row.mean_confidence,
    alignmentInputHash: row.alignment_input_hash ?? null,
    createdAt: row.created_at,
  };
}

function mapTimelineRow(row: RawTimelineRow): TimelineRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    specSnapshotId: row.spec_snapshot_id,
    speechAlignmentId: row.speech_alignment_id,
    styleSnapshotId: row.style_snapshot_id ?? null,
    styleHash: row.style_hash ?? null,
    compilerVersion: row.compiler_version,
    inputContentHash: row.input_content_hash,
    irHash: row.ir_hash,
    runMode: row.run_mode,
    totalFrames: row.total_frames,
    fpsNum: row.fps_num,
    fpsDen: row.fps_den,
    ir: JSON.parse(row.ir_json) as TimelineIRV1,
    createdAt: row.created_at,
  };
}

export class TimelineRepository {
  constructor(private readonly db: SqliteDb) {}

  saveSpeechAlignment(input: {
    id?: string;
    audioAssetId: string;
    scriptHash: string;
    providerKind: string;
    language: EngineLanguage;
    alignmentJson: string;
    wordCount: number;
    meanConfidence?: number | null;
    alignmentInputHash?: string | null;
    nowIso?: string;
  }): SpeechAlignmentRecord {
    const id = input.id ?? `align_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();

    try {
      this.db
        .prepare(
          `INSERT INTO speech_alignments (
            id, audio_asset_id, script_hash, provider_kind, language,
            alignment_json, word_count, mean_confidence, alignment_input_hash, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.audioAssetId,
          input.scriptHash,
          input.providerKind,
          input.language,
          input.alignmentJson,
          input.wordCount,
          input.meanConfidence ?? null,
          input.alignmentInputHash ?? null,
          now
        );

      const row = this.db
        .prepare("SELECT * FROM speech_alignments WHERE id = ?")
        .get(id) as unknown as RawSpeechAlignmentRow;
      return mapSpeechRow(row);
    } catch (err) {
      throw mapSqliteError(err, "TimelineRepository.saveSpeechAlignment");
    }
  }

  getSpeechAlignmentByInputHash(alignmentInputHash: string): SpeechAlignmentRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM speech_alignments WHERE alignment_input_hash = ?")
        .get(alignmentInputHash) as RawSpeechAlignmentRow | undefined;
      return row ? mapSpeechRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "TimelineRepository.getSpeechAlignmentByInputHash");
    }
  }

  getSpeechAlignmentById(id: string): SpeechAlignmentRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM speech_alignments WHERE id = ?")
        .get(id) as RawSpeechAlignmentRow | undefined;
      return row ? mapSpeechRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "TimelineRepository.getSpeechAlignmentById");
    }
  }

  getSpeechAlignmentByLookup(input: {
    audioAssetId: string;
    scriptHash: string;
    providerKind: string;
    language: EngineLanguage;
  }): SpeechAlignmentRecord | null {
    try {
      const row = this.db
        .prepare(
          `SELECT * FROM speech_alignments
           WHERE audio_asset_id = ? AND script_hash = ? AND provider_kind = ? AND language = ?
           ORDER BY created_at DESC, id ASC
           LIMIT 1`
        )
        .get(
          input.audioAssetId,
          input.scriptHash,
          input.providerKind,
          input.language
        ) as RawSpeechAlignmentRow | undefined;
      return row ? mapSpeechRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "TimelineRepository.getSpeechAlignmentByLookup");
    }
  }

  saveTimeline(input: {
    id?: string;
    projectId: string;
    specSnapshotId: string;
    speechAlignmentId?: string | null;
    styleSnapshotId?: string | null;
    styleHash?: string | null;
    ir: TimelineIRV1;
    nowIso?: string;
  }): TimelineRecord {
    const parsed = TimelineIRV1Schema.safeParse(input.ir);
    if (!parsed.success) {
      throw new EngineError({
        code: "ERR_SCHEMA_INVALID",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `Invalid TimelineIRV1 payload: ${parsed.error.message}`,
      });
    }
    if (parsed.data.determinism.irHash === "") {
      throw new EngineError({
        code: "ERR_SCHEMA_INVALID",
        category: "validation",
        stage: "db",
        retryable: false,
        message: "TimelineIRV1 must have a computed determinism.irHash before persistence.",
      });
    }

    const id = input.id ?? `tl_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();
    const irJson = serializeCanonicalJson(parsed.data);

    try {
      this.db
        .prepare(
          `INSERT INTO timelines (
            id, project_id, spec_snapshot_id, speech_alignment_id,
            style_snapshot_id, style_hash,
            compiler_version, input_content_hash, ir_hash, run_mode,
            total_frames, fps_num, fps_den, ir_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.projectId,
          input.specSnapshotId,
          input.speechAlignmentId ?? null,
          input.styleSnapshotId ?? null,
          input.styleHash ?? parsed.data.video.styleHash ?? null,
          parsed.data.compilerVersion,
          parsed.data.determinism.inputContentHash,
          parsed.data.determinism.irHash,
          parsed.data.provenance.runMode,
          parsed.data.video.totalFrames,
          parsed.data.video.fps.numerator,
          parsed.data.video.fps.denominator,
          irJson,
          now
        );

      return this.getTimelineById(id)!;
    } catch (err) {
      throw mapSqliteError(err, "TimelineRepository.saveTimeline");
    }
  }

  getTimelineById(timelineId: string): TimelineRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM timelines WHERE id = ?")
        .get(timelineId) as RawTimelineRow | undefined;
      return row ? mapTimelineRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "TimelineRepository.getTimelineById");
    }
  }

  listTimelinesByProject(projectId: string): TimelineRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM timelines WHERE project_id = ? ORDER BY created_at DESC, id ASC")
        .all(projectId) as unknown as RawTimelineRow[];
      return rows.map(mapTimelineRow);
    } catch (err) {
      throw mapSqliteError(err, "TimelineRepository.listTimelinesByProject");
    }
  }
}
