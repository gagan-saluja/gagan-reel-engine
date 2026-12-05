import { randomUUID } from "node:crypto";
import { EngineError } from "../../core/errors.js";
import type { SqliteDb } from "../connection.js";
import { mapSqliteError } from "../errors.js";

export type MediaKind = "audio" | "video" | "image" | "subtitle" | "timing_json" | "document";

export interface AssetRecord {
  id: string;
  sha256: string;
  mediaKind: MediaKind;
  mimeType: string;
  byteSize: number;
  storageRelpath: string;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  sampleRateHz: number | null;
  channels: number | null;
  ffprobeJson: string | null;
  createdAt: string;
}

export interface ProjectAssetBindingRecord {
  id: string;
  projectId: string;
  assetId: string;
  sourceAssetKey: string;
  roleKind: string;
  createdAt: string;
}

interface RawAssetRow {
  id: string;
  sha256: string;
  media_kind: MediaKind;
  mime_type: string;
  byte_size: number;
  storage_relpath: string;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  sample_rate_hz: number | null;
  channels: number | null;
  ffprobe_json: string | null;
  created_at: string;
}

interface RawProjectAssetRow {
  id: string;
  project_id: string;
  asset_id: string;
  source_asset_key: string;
  role_kind: string;
  created_at: string;
}

function mapAssetRow(row: RawAssetRow): AssetRecord {
  return {
    id: row.id,
    sha256: row.sha256,
    mediaKind: row.media_kind,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    storageRelpath: row.storage_relpath,
    durationMs: row.duration_ms,
    width: row.width,
    height: row.height,
    sampleRateHz: row.sample_rate_hz,
    channels: row.channels,
    ffprobeJson: row.ffprobe_json,
    createdAt: row.created_at,
  };
}

function mapBindingRow(row: RawProjectAssetRow): ProjectAssetBindingRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    assetId: row.asset_id,
    sourceAssetKey: row.source_asset_key,
    roleKind: row.role_kind,
    createdAt: row.created_at,
  };
}

export class AssetRepository {
  constructor(private readonly db: SqliteDb) {}

  registerAsset(input: {
    id?: string;
    sha256: string;
    mediaKind: MediaKind;
    mimeType: string;
    byteSize: number;
    storageRelpath: string;
    durationMs?: number | null;
    width?: number | null;
    height?: number | null;
    sampleRateHz?: number | null;
    channels?: number | null;
    ffprobeJson?: string | null;
    nowIso?: string;
  }): AssetRecord {
    const id = input.id ?? `ast_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();

    try {
      this.db
        .prepare(
          `INSERT INTO assets (
            id, sha256, media_kind, mime_type, byte_size, storage_relpath,
            duration_ms, width, height, sample_rate_hz, channels, ffprobe_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.sha256,
          input.mediaKind,
          input.mimeType,
          input.byteSize,
          input.storageRelpath,
          input.durationMs ?? null,
          input.width ?? null,
          input.height ?? null,
          input.sampleRateHz ?? null,
          input.channels ?? null,
          input.ffprobeJson ?? null,
          now
        );
      return this.getAssetById(id)!;
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.registerAsset");
    }
  }

  getAssetById(assetId: string): AssetRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM assets WHERE id = ?")
        .get(assetId) as RawAssetRow | undefined;
      return row ? mapAssetRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.getAssetById");
    }
  }

  getAssetBySha256(sha256: string): AssetRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM assets WHERE sha256 = ?")
        .get(sha256) as RawAssetRow | undefined;
      return row ? mapAssetRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.getAssetBySha256");
    }
  }

  bindAssetToProject(input: {
    id?: string;
    projectId: string;
    assetId: string;
    sourceAssetKey: string;
    roleKind: string;
    nowIso?: string;
  }): ProjectAssetBindingRecord {
    const id = input.id ?? `pa_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();

    try {
      this.db
        .prepare(
          `INSERT INTO project_assets (
            id, project_id, asset_id, source_asset_key, role_kind, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(id, input.projectId, input.assetId, input.sourceAssetKey, input.roleKind, now);

      const row = this.db
        .prepare("SELECT * FROM project_assets WHERE id = ?")
        .get(id) as unknown as RawProjectAssetRow;
      return mapBindingRow(row);
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.bindAssetToProject");
    }
  }

  listProjectAssets(projectId: string): Array<ProjectAssetBindingRecord & { asset: AssetRecord }> {
    try {
      const rows = this.db
        .prepare(
          `SELECT pa.id AS pa_id, pa.project_id, pa.asset_id, pa.source_asset_key,
                  pa.role_kind, pa.created_at AS pa_created_at,
                  a.id AS a_id, a.sha256, a.media_kind, a.mime_type, a.byte_size,
                  a.storage_relpath, a.duration_ms, a.width, a.height,
                  a.sample_rate_hz, a.channels, a.ffprobe_json, a.created_at AS a_created_at
           FROM project_assets pa
           JOIN assets a ON a.id = pa.asset_id
           WHERE pa.project_id = ?
           ORDER BY pa.created_at ASC, pa.id ASC`
        )
        .all(projectId) as unknown as Array<
        RawAssetRow & {
          pa_id: string;
          project_id: string;
          asset_id: string;
          source_asset_key: string;
          role_kind: string;
          pa_created_at: string;
          a_id: string;
          a_created_at: string;
        }
      >;

      return rows.map((r) => ({
        id: r.pa_id,
        projectId: r.project_id,
        assetId: r.asset_id,
        sourceAssetKey: r.source_asset_key,
        roleKind: r.role_kind,
        createdAt: r.pa_created_at,
        asset: mapAssetRow({
          id: r.a_id,
          sha256: r.sha256,
          media_kind: r.media_kind,
          mime_type: r.mime_type,
          byte_size: r.byte_size,
          storage_relpath: r.storage_relpath,
          duration_ms: r.duration_ms,
          width: r.width,
          height: r.height,
          sample_rate_hz: r.sample_rate_hz,
          channels: r.channels,
          ffprobe_json: r.ffprobe_json,
          created_at: r.a_created_at,
        }),
      }));
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.listProjectAssets");
    }
  }

  listAssets(filter: { mediaKind?: MediaKind } = {}): AssetRecord[] {
    try {
      const rows = (
        filter.mediaKind
          ? this.db
              .prepare("SELECT * FROM assets WHERE media_kind = ? ORDER BY created_at ASC, id ASC")
              .all(filter.mediaKind)
          : this.db.prepare("SELECT * FROM assets ORDER BY created_at ASC, id ASC").all()
      ) as unknown as RawAssetRow[];
      return rows.map(mapAssetRow);
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.listAssets");
    }
  }

  unbindAssetFromProject(projectId: string, sourceAssetKey: string): boolean {
    try {
      const res = this.db
        .prepare("DELETE FROM project_assets WHERE project_id = ? AND source_asset_key = ?")
        .run(projectId, sourceAssetKey);
      return Number(res.changes) > 0;
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.unbindAssetFromProject");
    }
  }

  countAssetReferences(assetId: string): {
    projectBindings: number;
    speechAlignments: number;
    total: number;
  } {
    try {
      const paRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM project_assets WHERE asset_id = ?")
        .get(assetId) as { cnt: number };
      const saRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM speech_alignments WHERE audio_asset_id = ?")
        .get(assetId) as { cnt: number };
      return {
        projectBindings: paRow.cnt,
        speechAlignments: saRow.cnt,
        total: paRow.cnt + saRow.cnt,
      };
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.countAssetReferences");
    }
  }

  listUnreferencedAssets(): AssetRecord[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT a.*
           FROM assets a
           WHERE NOT EXISTS (SELECT 1 FROM project_assets pa WHERE pa.asset_id = a.id)
             AND NOT EXISTS (SELECT 1 FROM speech_alignments sa WHERE sa.audio_asset_id = a.id)
           ORDER BY a.created_at ASC, a.id ASC`
        )
        .all() as unknown as RawAssetRow[];
      return rows.map(mapAssetRow);
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.listUnreferencedAssets");
    }
  }

  deleteAsset(assetId: string): boolean {
    try {
      const res = this.db.prepare("DELETE FROM assets WHERE id = ?").run(assetId);
      if (Number(res.changes) === 0) {
        throw new EngineError({
          code: "ERR_DB_NOT_FOUND",
          category: "database",
          stage: "db",
          retryable: false,
          message: `Asset '${assetId}' was not found.`,
        });
      }
      return true;
    } catch (err) {
      throw mapSqliteError(err, "AssetRepository.deleteAsset");
    }
  }
}
