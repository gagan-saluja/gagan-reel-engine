import { randomUUID } from "node:crypto";
import {
  BrandKitV1Schema,
  MediaAnalysisV1Schema,
  type BrandKitV1,
  type MediaAnalysisV1,
  type PersistedBrandKitRecord,
} from "../../contracts/index.js";
import { EngineError } from "../../core/errors.js";
import { sha256Canonical } from "../../core/hashing.js";
import { withTransaction, type SqliteDb } from "../connection.js";
import { mapSqliteError } from "../errors.js";

export interface PersistedMediaAnalysisRecord {
  id: string;
  assetId: string;
  assetSha256: string;
  analyzerVersion: string;
  analysisKind: string;
  configHash: string;
  providerId: string;
  analysis: MediaAnalysisV1;
  createdAt: string;
}

export interface PersistedPlatformVariantRecord {
  id: string;
  projectId: string;
  platformKey: string;
  profileId: string;
  timelineId: string | null;
  jobId: string | null;
  brandKitId: string | null;
  status: "planned" | "compiled" | "rendered" | "failed";
  createdAt: string;
  updatedAt: string;
}

interface RawMediaAnalysisRow {
  id: string;
  asset_id: string;
  asset_sha256: string;
  analyzer_version: string;
  analysis_kind: string;
  config_hash: string;
  provider_id: string;
  analysis_json: string;
  created_at: string;
}

interface RawBrandKitRow {
  id: string;
  brand_id: string;
  version_number: number;
  name: string;
  kit_hash: string;
  kit_json: string;
  created_at: string;
}

interface RawPlatformVariantRow {
  id: string;
  project_id: string;
  platform_key: string;
  profile_id: string;
  timeline_id: string | null;
  job_id: string | null;
  brand_kit_id: string | null;
  status: "planned" | "compiled" | "rendered" | "failed";
  created_at: string;
  updated_at: string;
}

function mapAnalysisRow(row: RawMediaAnalysisRow): PersistedMediaAnalysisRecord {
  return {
    id: row.id,
    assetId: row.asset_id,
    assetSha256: row.asset_sha256,
    analyzerVersion: row.analyzer_version,
    analysisKind: row.analysis_kind,
    configHash: row.config_hash,
    providerId: row.provider_id,
    analysis: MediaAnalysisV1Schema.parse(JSON.parse(row.analysis_json)),
    createdAt: row.created_at,
  };
}

function mapBrandKitRow(row: RawBrandKitRow): PersistedBrandKitRecord {
  return {
    id: row.id,
    brandId: row.brand_id,
    versionNumber: row.version_number,
    name: row.name,
    kitHash: row.kit_hash,
    kit: BrandKitV1Schema.parse(JSON.parse(row.kit_json)),
    createdAt: row.created_at,
  };
}

function mapVariantRow(row: RawPlatformVariantRow): PersistedPlatformVariantRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    platformKey: row.platform_key,
    profileId: row.profile_id,
    timelineId: row.timeline_id,
    jobId: row.job_id,
    brandKitId: row.brand_kit_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class IntelligenceRepository {
  constructor(private readonly db: SqliteDb) {}

  getConnection(): SqliteDb {
    return this.db;
  }

  getCachedMediaAnalysis(params: {
    assetSha256: string;
    analyzerVersion: string;
    analysisKind: string;
    configHash: string;
  }): PersistedMediaAnalysisRecord | null {
    let row: RawMediaAnalysisRow | undefined;
    try {
      row = this.db
        .prepare(
          `SELECT * FROM media_analyses
           WHERE asset_sha256 = ? AND analyzer_version = ? AND analysis_kind = ? AND config_hash = ?`
        )
        .get(
          params.assetSha256,
          params.analyzerVersion,
          params.analysisKind,
          params.configHash
        ) as RawMediaAnalysisRow | undefined;
    } catch (err) {
      throw mapSqliteError(err, "IntelligenceRepository.getCachedMediaAnalysis");
    }

    if (!row) return null;

    // Quarantine/invalidate corrupt or schema-invalid JSON payload cleanly without masking DB errors
    try {
      const parsedJson = JSON.parse(row.analysis_json);
      const parsed = MediaAnalysisV1Schema.safeParse(parsedJson);
      if (parsed.success) {
        return {
          id: row.id,
          assetId: row.asset_id,
          assetSha256: row.asset_sha256,
          analyzerVersion: row.analyzer_version,
          analysisKind: row.analysis_kind,
          configHash: row.config_hash,
          providerId: row.provider_id,
          analysis: parsed.data,
          createdAt: row.created_at,
        };
      }
    } catch {
      // Malformed JSON falls through to invalidation below
    }

    try {
      this.db.prepare("DELETE FROM media_analyses WHERE id = ?").run(row.id);
    } catch (delErr) {
      throw mapSqliteError(delErr, "IntelligenceRepository.invalidateCorruptCacheRow");
    }
    return null;
  }

  saveOrGetMediaAnalysis(input: {
    analysis: MediaAnalysisV1;
    analysisKind?: string;
    nowIso?: string;
  }): { record: PersistedMediaAnalysisRecord; deduplicated: boolean } {
    const parsed = MediaAnalysisV1Schema.safeParse(input.analysis);
    if (!parsed.success) {
      throw new EngineError({
        code: "ERR_SCHEMA_INVALID",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `Invalid MediaAnalysisV1 payload: ${parsed.error.message}`,
      });
    }
    const analysis = parsed.data;
    const analysisKind = input.analysisKind ?? "full";
    const lookupKey = {
      assetSha256: analysis.assetSha256,
      analyzerVersion: analysis.analyzerVersion,
      analysisKind,
      configHash: analysis.configHash,
    };

    const existingPre = this.getCachedMediaAnalysis(lookupKey);
    if (existingPre) {
      return { record: existingPre, deduplicated: true };
    }

    const id = `ma_${randomUUID()}`;
    const now = input.nowIso ?? new Date().toISOString();
    const { canonicalJson } = sha256Canonical(analysis);

    try {
      return withTransaction(this.db, () => {
        const res = this.db
          .prepare(
            `INSERT INTO media_analyses (
              id, asset_id, asset_sha256, analyzer_version, analysis_kind,
              config_hash, provider_id, analysis_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(asset_sha256, analyzer_version, analysis_kind, config_hash) DO NOTHING`
          )
          .run(
            id,
            analysis.assetId,
            analysis.assetSha256,
            analysis.analyzerVersion,
            analysisKind,
            analysis.configHash,
            analysis.providerId,
            canonicalJson,
            now
          );

        if (res.changes === 0) {
          const winner = this.getCachedMediaAnalysis(lookupKey);
          if (winner) {
            return { record: winner, deduplicated: true };
          }
          // Concurrent winner had invalid JSON that getCachedMediaAnalysis just purged; re-insert cleanly
          this.db
            .prepare(
              `INSERT INTO media_analyses (
                id, asset_id, asset_sha256, analyzer_version, analysis_kind,
                config_hash, provider_id, analysis_json, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              id,
              analysis.assetId,
              analysis.assetSha256,
              analysis.analyzerVersion,
              analysisKind,
              analysis.configHash,
              analysis.providerId,
              canonicalJson,
              now
            );
        }

        const inserted = this.db
          .prepare("SELECT * FROM media_analyses WHERE id = ?")
          .get(id) as unknown as RawMediaAnalysisRow;
        return { record: mapAnalysisRow(inserted), deduplicated: false };
      });
    } catch (err) {
      throw mapSqliteError(err, "IntelligenceRepository.saveOrGetMediaAnalysis");
    }
  }

  listAnalysesByAssetId(assetId: string): PersistedMediaAnalysisRecord[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM media_analyses WHERE asset_id = ? ORDER BY created_at DESC")
        .all(assetId) as unknown as RawMediaAnalysisRow[];
      return rows.map(mapAnalysisRow);
    } catch (err) {
      throw mapSqliteError(err, "IntelligenceRepository.listAnalysesByAssetId");
    }
  }

  saveOrGetBrandKit(input: {
    kit: BrandKitV1;
    nowIso?: string;
  }): { record: PersistedBrandKitRecord; deduplicated: boolean } {
    const parsed = BrandKitV1Schema.safeParse(input.kit);
    if (!parsed.success) {
      throw new EngineError({
        code: "ERR_SCHEMA_INVALID",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `Invalid BrandKitV1 payload: ${parsed.error.message}`,
      });
    }
    const kit = parsed.data;
    const { canonicalJson, sha256: kitHash } = sha256Canonical(kit);

    try {
      const byHash = this.db
        .prepare("SELECT * FROM brand_kits WHERE kit_hash = ?")
        .get(kitHash) as RawBrandKitRow | undefined;
      if (byHash) {
        return { record: mapBrandKitRow(byHash), deduplicated: true };
      }

      const id = `bk_${randomUUID()}`;
      const now = input.nowIso ?? new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO brand_kits (
            id, brand_id, version_number, name, kit_hash, kit_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, kit.brandId, kit.versionNumber, kit.name, kitHash, canonicalJson, now);

      const row = this.db
        .prepare("SELECT * FROM brand_kits WHERE id = ?")
        .get(id) as unknown as RawBrandKitRow;
      return { record: mapBrandKitRow(row), deduplicated: false };
    } catch (err) {
      throw mapSqliteError(err, "IntelligenceRepository.saveOrGetBrandKit");
    }
  }

  getBrandKit(brandId: string, versionNumber?: number): PersistedBrandKitRecord | null {
    try {
      const row = versionNumber
        ? (this.db
            .prepare("SELECT * FROM brand_kits WHERE brand_id = ? AND version_number = ?")
            .get(brandId, versionNumber) as RawBrandKitRow | undefined)
        : (this.db
            .prepare("SELECT * FROM brand_kits WHERE brand_id = ? ORDER BY version_number DESC LIMIT 1")
            .get(brandId) as RawBrandKitRow | undefined);
      return row ? mapBrandKitRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "IntelligenceRepository.getBrandKit");
    }
  }

  getBrandKitById(id: string): PersistedBrandKitRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM brand_kits WHERE id = ?")
        .get(id) as RawBrandKitRow | undefined;
      return row ? mapBrandKitRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "IntelligenceRepository.getBrandKitById");
    }
  }

  upsertPlatformVariant(input: {
    projectId: string;
    platformKey: string;
    profileId: string;
    timelineId?: string | null;
    jobId?: string | null;
    brandKitId?: string | null;
    status: "planned" | "compiled" | "rendered" | "failed";
    nowIso?: string;
  }): PersistedPlatformVariantRecord {
    const now = input.nowIso ?? new Date().toISOString();
    try {
      return withTransaction(this.db, () => {
        const existing = this.db
          .prepare(
            "SELECT * FROM platform_delivery_variants WHERE project_id = ? AND platform_key = ? AND profile_id = ?"
          )
          .get(input.projectId, input.platformKey, input.profileId) as
          | RawPlatformVariantRow
          | undefined;

        if (existing) {
          this.db
            .prepare(
              `UPDATE platform_delivery_variants
               SET timeline_id = COALESCE(?, timeline_id),
                   job_id = COALESCE(?, job_id),
                   brand_kit_id = COALESCE(?, brand_kit_id),
                   status = ?,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(
              input.timelineId ?? null,
              input.jobId ?? null,
              input.brandKitId ?? null,
              input.status,
              now,
              existing.id
            );
          const updated = this.db
            .prepare("SELECT * FROM platform_delivery_variants WHERE id = ?")
            .get(existing.id) as unknown as RawPlatformVariantRow;
          return mapVariantRow(updated);
        }

        const id = `pdv_${randomUUID()}`;
        this.db
          .prepare(
            `INSERT INTO platform_delivery_variants (
              id, project_id, platform_key, profile_id, timeline_id,
              job_id, brand_kit_id, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            input.projectId,
            input.platformKey,
            input.profileId,
            input.timelineId ?? null,
            input.jobId ?? null,
            input.brandKitId ?? null,
            input.status,
            now,
            now
          );
        const inserted = this.db
          .prepare("SELECT * FROM platform_delivery_variants WHERE id = ?")
          .get(id) as unknown as RawPlatformVariantRow;
        return mapVariantRow(inserted);
      });
    } catch (err) {
      throw mapSqliteError(err, "IntelligenceRepository.upsertPlatformVariant");
    }
  }

  listPlatformVariantsByProject(projectId: string): PersistedPlatformVariantRecord[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM platform_delivery_variants WHERE project_id = ? ORDER BY created_at ASC, id ASC"
        )
        .all(projectId) as unknown as RawPlatformVariantRow[];
      return rows.map(mapVariantRow);
    } catch (err) {
      throw mapSqliteError(err, "IntelligenceRepository.listPlatformVariantsByProject");
    }
  }
}
