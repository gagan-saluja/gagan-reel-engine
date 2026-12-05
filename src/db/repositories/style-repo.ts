import { randomUUID } from "node:crypto";
import {
  ResolvedStyleSnapshotV1Schema,
  StylePackV1Schema,
  type ResolvedStyleSnapshotV1,
  type StyleOverridesV1,
  type StylePackV1,
} from "../../contracts/index.js";
import { serializeCanonicalJson } from "../../core/canonical-json.js";
import { EngineError } from "../../core/errors.js";
import { hashStyleSnapshotPayload } from "../../core/hashing.js";
import { withTransaction, type SqliteDb } from "../connection.js";
import { mapSqliteError } from "../errors.js";

export interface PersistedStyleSnapshot {
  id: string;
  stylePackId: string;
  styleVersion: string;
  styleHash: string;
  basePack: StylePackV1;
  overrides: StyleOverridesV1 | null;
  resolvedStyle: StylePackV1;
  createdAt: string;
}

interface RawStyleSnapshotRow {
  id: string;
  style_pack_id: string;
  style_version: string;
  style_hash: string;
  base_pack_json: string;
  overrides_json: string | null;
  resolved_style_json: string;
  created_at: string;
}

function mapStyleSnapshotRow(row: RawStyleSnapshotRow): PersistedStyleSnapshot {
  return {
    id: row.id,
    stylePackId: row.style_pack_id,
    styleVersion: row.style_version,
    styleHash: row.style_hash,
    basePack: JSON.parse(row.base_pack_json) as StylePackV1,
    overrides: row.overrides_json ? (JSON.parse(row.overrides_json) as StyleOverridesV1) : null,
    resolvedStyle: JSON.parse(row.resolved_style_json) as StylePackV1,
    createdAt: row.created_at,
  };
}

export class StyleRepository {
  constructor(private readonly db: SqliteDb) {}

  getConnection(): SqliteDb {
    return this.db;
  }

  /**
   * Persists an immutable resolved style snapshot deduplicated by deterministic `styleHash`.
   * Independently verifies that caller-supplied `styleHash` matches the canonical snapshot hash.
   */
  saveOrGetStyleSnapshot(input: {
    id?: string;
    basePack: StylePackV1;
    snapshot: ResolvedStyleSnapshotV1;
    nowIso?: string;
  }): PersistedStyleSnapshot {
    const parsedBase = StylePackV1Schema.safeParse(input.basePack);
    if (!parsedBase.success) {
      throw new EngineError({
        code: "ERR_INVALID_STYLE_PACK",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `Invalid base StylePackV1 payload: ${parsedBase.error.message}`,
      });
    }

    const parsedSnap = ResolvedStyleSnapshotV1Schema.safeParse(input.snapshot);
    if (!parsedSnap.success) {
      throw new EngineError({
        code: "ERR_INVALID_STYLE_PACK",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `Invalid ResolvedStyleSnapshotV1 payload: ${parsedSnap.error.message}`,
      });
    }

    const snap = parsedSnap.data;
    if (
      parsedBase.data.id !== snap.baseStylePackId ||
      parsedBase.data.styleVersion !== snap.styleVersion
    ) {
      throw new EngineError({
        code: "ERR_INVALID_STYLE_PACK",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `ResolvedStyleSnapshot '${snap.baseStylePackId}' metadata disagrees with basePack '${parsedBase.data.id}'.`,
      });
    }

    const expectedHash = hashStyleSnapshotPayload({
      styleVersion: snap.styleVersion,
      baseStylePackId: snap.baseStylePackId,
      resolved: snap.resolved,
      appliedOverrides: snap.appliedOverrides,
    }).sha256;

    if (snap.styleHash !== expectedHash) {
      throw new EngineError({
        code: "ERR_INVALID_STYLE_PACK",
        category: "validation",
        stage: "db",
        retryable: false,
        message: `Style snapshot hash mismatch: supplied '${snap.styleHash}', expected '${expectedHash}'.`,
        details: { suppliedHash: snap.styleHash, expectedHash },
      });
    }
    try {
      return withTransaction(this.db, () => {
        const existing = this.getStyleSnapshotByHash(snap.styleHash);
        if (existing) {
          return existing;
        }

        const id = input.id ?? `style_${randomUUID()}`;
        const now = input.nowIso ?? new Date().toISOString();

        this.db
          .prepare(
            `INSERT INTO style_snapshots (
              id, style_pack_id, style_version, style_hash,
              base_pack_json, overrides_json, resolved_style_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            snap.baseStylePackId,
            snap.styleVersion,
            snap.styleHash,
            serializeCanonicalJson(parsedBase.data),
            snap.appliedOverrides ? serializeCanonicalJson(snap.appliedOverrides) : null,
            serializeCanonicalJson(snap.resolved),
            now
          );

        return this.getStyleSnapshotById(id)!;
      });
    } catch (err) {
      throw mapSqliteError(err, "StyleRepository.saveOrGetStyleSnapshot");
    }
  }

  getStyleSnapshotById(id: string): PersistedStyleSnapshot | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM style_snapshots WHERE id = ?")
        .get(id) as RawStyleSnapshotRow | undefined;
      return row ? mapStyleSnapshotRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "StyleRepository.getStyleSnapshotById");
    }
  }

  getStyleSnapshotByHash(styleHash: string): PersistedStyleSnapshot | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM style_snapshots WHERE style_hash = ?")
        .get(styleHash) as RawStyleSnapshotRow | undefined;
      return row ? mapStyleSnapshotRow(row) : null;
    } catch (err) {
      throw mapSqliteError(err, "StyleRepository.getStyleSnapshotByHash");
    }
  }

  listStyleSnapshots(): PersistedStyleSnapshot[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM style_snapshots ORDER BY created_at DESC, id ASC")
        .all() as unknown as RawStyleSnapshotRow[];
      return rows.map(mapStyleSnapshotRow);
    } catch (err) {
      throw mapSqliteError(err, "StyleRepository.listStyleSnapshots");
    }
  }
}
