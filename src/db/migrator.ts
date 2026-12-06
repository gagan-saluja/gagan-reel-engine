import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EngineError } from "../core/errors.js";
import { sha256Hex } from "../core/hashing.js";
import { withTransaction, type SqliteDb } from "./connection.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function resolveDefaultMigrationsDir(): string {
  const adjacent = resolve(__dirname, "migrations");
  if (existsSync(adjacent)) {
    return adjacent;
  }
  const sourceFallback = resolve(__dirname, "..", "..", "src", "db", "migrations");
  if (existsSync(sourceFallback)) {
    return sourceFallback;
  }
  return adjacent;
}

export interface AppliedMigrationRecord {
  version: string;
  checksumSha256: string;
  appliedAt: string;
}

export interface MigrationRunResult {
  applied: string[];
  alreadyApplied: string[];
  currentVersion: string | null;
}

/**
 * Applies ordered `.sql` migrations atomically and records SHA-256 checksums in
 * `schema_migrations`. Re-running verifies checksums of already-applied migrations
 * and fails cleanly if an applied migration was modified on disk.
 */
export function runMigrations(
  db: SqliteDb,
  migrationsDir: string = resolveDefaultMigrationsDir()
): MigrationRunResult {
  if (!existsSync(migrationsDir)) {
    throw new EngineError({
      code: "ERR_DB_MIGRATION_FAILED",
      category: "database",
      stage: "db",
      retryable: false,
      message: `Migrations directory does not exist: ${migrationsDir}`,
    });
  }

  try {
    withTransaction(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY NOT NULL,
          checksum_sha256 TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
    });
  } catch (err) {
    throw new EngineError(
      {
        code: "ERR_DB_MIGRATION_FAILED",
        category: "database",
        stage: "db",
        retryable: false,
        message: `Failed to initialize schema_migrations table: ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
      { cause: err }
    );
  }

  const migrationFiles = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const applied: string[] = [];
  const alreadyApplied: string[] = [];

  for (const file of migrationFiles) {
    const filePath = resolve(migrationsDir, file);
    const sql = readFileSync(filePath, "utf8");
    const checksum = sha256Hex(sql);
    const needsFkDisable = /^\s*--\s*@disable_foreign_keys\b/m.test(sql);

    try {
      const precheck = db
        .prepare("SELECT checksum_sha256 FROM schema_migrations WHERE version = ?")
        .get(file) as { checksum_sha256: string } | undefined;

      if (precheck !== undefined) {
        if (precheck.checksum_sha256 !== checksum) {
          throw new EngineError({
            code: "ERR_DB_MIGRATION_FAILED",
            category: "database",
            stage: "db",
            retryable: false,
            message: `Migration '${file}' checksum mismatch: applied database checksum does not match file on disk.`,
            remediation: "Never edit already-applied migrations; add a new forward migration instead.",
            details: { file, expectedChecksum: precheck.checksum_sha256, actualChecksum: checksum },
          });
        }
        alreadyApplied.push(file);
        continue;
      }

      if (needsFkDisable) {
        db.exec("PRAGMA foreign_keys = OFF;");
      }

      let wasAlreadyApplied = false;
      try {
        withTransaction(db, () => {
          const lockedCheck = db
            .prepare("SELECT checksum_sha256 FROM schema_migrations WHERE version = ?")
            .get(file) as { checksum_sha256: string } | undefined;

          if (lockedCheck !== undefined) {
            if (lockedCheck.checksum_sha256 !== checksum) {
              throw new EngineError({
                code: "ERR_DB_MIGRATION_FAILED",
                category: "database",
                stage: "db",
                retryable: false,
                message: `Migration '${file}' checksum mismatch: applied database checksum does not match file on disk.`,
                remediation: "Never edit already-applied migrations; add a new forward migration instead.",
                details: { file, expectedChecksum: lockedCheck.checksum_sha256, actualChecksum: checksum },
              });
            }
            wasAlreadyApplied = true;
            return;
          }

          db.exec(sql);
          if (needsFkDisable) {
            const fkViolations = db.prepare("PRAGMA foreign_key_check;").all() as unknown[];
            if (fkViolations.length > 0) {
              throw new EngineError({
                code: "ERR_DB_MIGRATION_FAILED",
                category: "database",
                stage: "db",
                retryable: false,
                message: `Migration '${file}' introduced ${fkViolations.length} foreign key violation(s).`,
                details: { file, fkViolations },
              });
            }
          }
          db.prepare(
            "INSERT INTO schema_migrations (version, checksum_sha256, applied_at) VALUES (?, ?, ?)"
          ).run(file, checksum, new Date().toISOString());
        });
      } finally {
        if (needsFkDisable) {
          db.exec("PRAGMA foreign_keys = ON;");
        }
      }

      if (wasAlreadyApplied) {
        alreadyApplied.push(file);
      } else {
        applied.push(file);
      }
    } catch (err) {
      if (err instanceof EngineError) {
        throw err;
      }
      throw new EngineError(
        {
          code: "ERR_DB_MIGRATION_FAILED",
          category: "database",
          stage: "db",
          retryable: false,
          message: `Failed applying migration '${file}': ${
            err instanceof Error ? err.message : String(err)
          }`,
          details: { file },
        },
        { cause: err }
      );
    }
  }

  const allVersions = [...alreadyApplied, ...applied].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    applied,
    alreadyApplied,
    currentVersion: allVersions.length > 0 ? allVersions[allVersions.length - 1]! : null,
  };
}

export function listAppliedMigrations(db: SqliteDb): AppliedMigrationRecord[] {
  try {
    const rows = db
      .prepare(
        "SELECT version, checksum_sha256, applied_at FROM schema_migrations ORDER BY version ASC"
      )
      .all() as Array<{ version: string; checksum_sha256: string; applied_at: string }>;

    return rows.map((row) => ({
      version: row.version,
      checksumSha256: row.checksum_sha256,
      appliedAt: row.applied_at,
    }));
  } catch (err) {
    throw new EngineError(
      {
        code: "ERR_DB_MIGRATION_FAILED",
        category: "database",
        stage: "db",
        retryable: false,
        message: `Failed to query schema_migrations: ${err instanceof Error ? err.message : String(err)}`,
      },
      { cause: err }
    );
  }
}
