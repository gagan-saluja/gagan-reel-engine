import { randomUUID } from "node:crypto";
import {
  AttestationStatusSchema,
  CreatorHandoffV1Schema,
  EngineProjectSpecV1Schema,
  RunModeSchema,
  type AttestationStatus,
  type CreatorHandoffV1,
  type EngineProjectSpecV1,
  type RunMode,
} from "../../contracts/index.js";
import { EngineError } from "../../core/errors.js";
import { sha256Canonical } from "../../core/hashing.js";
import { withTransaction, type SqliteDb } from "../connection.js";
import { mapSqliteError } from "../errors.js";

export type ProjectOriginKind = "creator_os_handoff" | "standalone_spec";
export type ProjectLifecycleStatus = "created" | "ready" | "archived";

export interface ProjectRecord {
  id: string;
  title: string;
  originKind: ProjectOriginKind;
  runMode: RunMode;
  creatorContentItemId: string | null;
  status: ProjectLifecycleStatus;
  activeSpecId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HandoffImportRecord {
  id: string;
  projectId: string;
  handoffId: string;
  runMode: RunMode;
  approvalRecordId: string | null;
  materialFingerprint: string | null;
  attestationStatus: AttestationStatus;
  manifestSha256: string;
  manifest: CreatorHandoffV1;
  importedAt: string;
}

export interface SpecSnapshotRecord {
  id: string;
  projectId: string;
  versionNumber: number;
  runMode: RunMode;
  specSha256: string;
  spec: EngineProjectSpecV1;
  createdAt: string;
}

interface RawProjectRow {
  id: string;
  title: string;
  origin_kind: ProjectOriginKind;
  run_mode: RunMode;
  creator_content_item_id: string | null;
  status: ProjectLifecycleStatus;
  active_spec_id: string | null;
  created_at: string;
  updated_at: string;
}

interface RawHandoffRow {
  id: string;
  project_id: string;
  handoff_id: string;
  run_mode: RunMode;
  approval_record_id: string | null;
  material_fingerprint: string | null;
  attestation_status: AttestationStatus;
  manifest_sha256: string;
  manifest_json: string;
  imported_at: string;
}

interface RawSpecRow {
  id: string;
  project_id: string;
  version_number: number;
  run_mode: RunMode;
  spec_sha256: string;
  spec_json: string;
  created_at: string;
}

function mapProjectRow(row: RawProjectRow): ProjectRecord {
  return {
    id: row.id,
    title: row.title,
    originKind: row.origin_kind,
    runMode: row.run_mode,
    creatorContentItemId: row.creator_content_item_id,
    status: row.status,
    activeSpecId: row.active_spec_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapHandoffRow(row: RawHandoffRow): HandoffImportRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    handoffId: row.handoff_id,
    runMode: row.run_mode,
    approvalRecordId: row.approval_record_id,
    materialFingerprint: row.material_fingerprint,
    attestationStatus: row.attestation_status,
    manifestSha256: row.manifest_sha256,
    manifest: JSON.parse(row.manifest_json) as CreatorHandoffV1,
    importedAt: row.imported_at,
  };
}

function mapSpecRow(row: RawSpecRow): SpecSnapshotRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    versionNumber: row.version_number,
    runMode: row.run_mode,
    specSha256: row.spec_sha256,
    spec: JSON.parse(row.spec_json) as EngineProjectSpecV1,
    createdAt: row.created_at,
  };
}

export class ProjectRepository {
  constructor(private readonly db: SqliteDb) {}

  createProject(input: {
    id?: string;
    title: string;
    originKind: ProjectOriginKind;
    runMode: RunMode;
    creatorContentItemId?: string | null;
    status?: ProjectLifecycleStatus;
    nowIso?: string;
  }): ProjectRecord {
    const runMode = RunModeSchema.parse(input.runMode);
    const id = input.id ?? `proj_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();
    const status = input.status ?? "created";

    try {
      this.db
        .prepare(
          `INSERT INTO projects (
            id, title, origin_kind, run_mode, creator_content_item_id,
            status, active_spec_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        )
        .run(
          id,
          input.title,
          input.originKind,
          runMode,
          input.creatorContentItemId ?? null,
          status,
          now,
          now
        );

      return this.getProjectById(id)!;
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.createProject");
    }
  }

  getProjectById(projectId: string): ProjectRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM projects WHERE id = ?")
        .get(projectId) as RawProjectRow | undefined;
      return row ? mapProjectRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.getProjectById");
    }
  }

  listProjects(filter: { originKind?: ProjectOriginKind; status?: ProjectLifecycleStatus } = {}): ProjectRecord[] {
    try {
      const clauses: string[] = [];
      const params: Array<string> = [];
      if (filter.originKind) {
        clauses.push("origin_kind = ?");
        params.push(filter.originKind);
      }
      if (filter.status) {
        clauses.push("status = ?");
        params.push(filter.status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`SELECT * FROM projects ${where} ORDER BY created_at DESC, id ASC`)
        .all(...params) as unknown as RawProjectRow[];
      return rows.map(mapProjectRow);
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.listProjects");
    }
  }

  updateProjectStatus(
    projectId: string,
    status: ProjectLifecycleStatus,
    nowIso: string = new Date().toISOString()
  ): ProjectRecord {
    try {
      const result = this.db
        .prepare("UPDATE projects SET status = ?, updated_at = ? WHERE id = ?")
        .run(status, nowIso, projectId);
      if (result.changes === 0) {
        throw new EngineError({
          code: "ERR_DB_NOT_FOUND",
          category: "database",
          stage: "db",
          retryable: false,
          message: `Project '${projectId}' was not found.`,
          details: { projectId },
        });
      }
      return this.getProjectById(projectId)!;
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.updateProjectStatus");
    }
  }

  deleteProject(projectId: string): boolean {
    try {
      const result = this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
      return Number(result.changes) > 0;
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.deleteProject");
    }
  }

  recordHandoffImport(input: {
    id?: string;
    projectId: string;
    handoff: CreatorHandoffV1;
    attestationStatus: AttestationStatus;
    nowIso?: string;
  }): HandoffImportRecord {
    const parsed = CreatorHandoffV1Schema.safeParse(input.handoff);
    if (!parsed.success) {
      throw new EngineError({
        code: "ERR_SCHEMA_INVALID",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `Invalid CreatorHandoffV1 payload: ${parsed.error.message}`,
      });
    }
    const attestationStatus = AttestationStatusSchema.parse(input.attestationStatus);
    const id = input.id ?? `hi_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();
    const { canonicalJson, sha256 } = sha256Canonical(parsed.data);

    try {
      this.db
        .prepare(
          `INSERT INTO handoff_imports (
            id, project_id, handoff_id, run_mode, approval_record_id,
            material_fingerprint, attestation_status, manifest_sha256,
            manifest_json, imported_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.projectId,
          parsed.data.handoffId,
          parsed.data.approvalGate.mode,
          parsed.data.approvalGate.approvalRecordId,
          parsed.data.approvalGate.materialFingerprint,
          attestationStatus,
          sha256,
          canonicalJson,
          now
        );

      const row = this.db
        .prepare("SELECT * FROM handoff_imports WHERE id = ?")
        .get(id) as unknown as RawHandoffRow;
      return mapHandoffRow(row);
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.recordHandoffImport");
    }
  }

  getHandoffImportByHandoffId(handoffId: string): HandoffImportRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM handoff_imports WHERE handoff_id = ?")
        .get(handoffId) as RawHandoffRow | undefined;
      return row ? mapHandoffRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.getHandoffImportByHandoffId");
    }
  }

  createSpecSnapshot(input: {
    id?: string;
    projectId: string;
    spec: EngineProjectSpecV1;
    activate?: boolean;
    nowIso?: string;
  }): SpecSnapshotRecord {
    const parsed = EngineProjectSpecV1Schema.safeParse(input.spec);
    if (!parsed.success) {
      throw new EngineError({
        code: "ERR_SCHEMA_INVALID",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `Invalid EngineProjectSpecV1 payload: ${parsed.error.message}`,
      });
    }

    const id = input.id ?? `spec_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();
    const { canonicalJson, sha256 } = sha256Canonical(parsed.data);

    try {
      return withTransaction(this.db, () => {
        const maxRow = this.db
          .prepare(
            "SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM spec_snapshots WHERE project_id = ?"
          )
          .get(input.projectId) as { max_ver: number };
        const nextVersion = maxRow.max_ver + 1;

        this.db
          .prepare(
            `INSERT INTO spec_snapshots (
              id, project_id, version_number, run_mode, spec_sha256, spec_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            input.projectId,
            nextVersion,
            parsed.data.runMode,
            sha256,
            canonicalJson,
            now
          );

        if (input.activate !== false) {
          const upd = this.db
            .prepare(
              "UPDATE projects SET active_spec_id = ?, updated_at = ? WHERE id = ?"
            )
            .run(id, now, input.projectId);
          if (upd.changes === 0) {
            throw new EngineError({
              code: "ERR_DB_NOT_FOUND",
              category: "database",
              stage: "db",
              retryable: false,
              message: `Project '${input.projectId}' was not found when activating spec snapshot.`,
            });
          }
        }

        const inserted = this.db
          .prepare("SELECT * FROM spec_snapshots WHERE id = ?")
          .get(id) as unknown as RawSpecRow;
        return mapSpecRow(inserted);
      });
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.createSpecSnapshot");
    }
  }

  getSpecSnapshotById(specId: string): SpecSnapshotRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM spec_snapshots WHERE id = ?")
        .get(specId) as RawSpecRow | undefined;
      return row ? mapSpecRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.getSpecSnapshotById");
    }
  }

  listSpecSnapshots(projectId: string): SpecSnapshotRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM spec_snapshots WHERE project_id = ? ORDER BY version_number ASC")
        .all(projectId) as unknown as RawSpecRow[];
      return rows.map(mapSpecRow);
    } catch (err) {
      throw mapSqliteError(err, "ProjectRepository.listSpecSnapshots");
    }
  }
}
