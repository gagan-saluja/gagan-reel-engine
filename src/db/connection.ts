import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EngineError } from "../core/errors.js";
import { mapSqliteError } from "./errors.js";

export type SqliteDb = DatabaseSync;

export interface EngineDbConfig {
  /** Override root data dir (defaults to `process.env.ENGINE_DATA_DIR` or `./data`). */
  dataDir?: string;
  /** Override explicit file path or `:memory:` (takes precedence over `dataDir`). */
  dbPath?: string;
  /** Busy timeout in milliseconds (default: 5000). */
  busyTimeoutMs?: number;
}

export interface EngineDbConnectionInfo {
  dbPath: string;
  isMemory: boolean;
  foreignKeysEnabled: boolean;
  journalMode: string;
  busyTimeoutMs: number;
}

const savepointDepthByDb = new WeakMap<DatabaseSync, number>();

export function resolveEngineDatabasePath(config: EngineDbConfig = {}): string {
  if (config.dbPath) {
    return config.dbPath;
  }
  const dataDir = config.dataDir ?? process.env.ENGINE_DATA_DIR ?? "./data";
  return resolve(dataDir, "db", "reel-engine.sqlite");
}

/**
 * Opens a configured node:sqlite DatabaseSync connection for Gagan Reel Engine.
 * Configures WAL mode (for file DBs), strict foreign_keys, busy timeout, and
 * validates pragma activation on startup.
 */
export function openEngineDatabase(config: EngineDbConfig = {}): {
  db: SqliteDb;
  info: EngineDbConnectionInfo;
} {
  const dbPath = resolveEngineDatabasePath(config);
  const isMemory = dbPath === ":memory:";
  const busyTimeoutMs = config.busyTimeoutMs ?? 5000;

  let db: DatabaseSync | undefined;
  try {
    if (!isMemory) {
      const parentDir = dirname(dbPath);
      if (!existsSync(parentDir)) {
        try {
          mkdirSync(parentDir, { recursive: true });
        } catch (mkdirErr) {
          if (!existsSync(parentDir)) {
            mkdirSync(parentDir, { recursive: true });
            void mkdirErr;
          }
        }
      }
    }

    db = new DatabaseSync(dbPath, {
      enableForeignKeyConstraints: true,
      timeout: busyTimeoutMs,
      defensive: true,
    });

    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))};`);
    if (!isMemory) {
      const waitArr = new Int32Array(new SharedArrayBuffer(4));
      for (let attempt = 0; attempt < 8; attempt++) {
        const currentMode = db.prepare("PRAGMA journal_mode;").get() as
          | { journal_mode?: string }
          | undefined;
        if (String(currentMode?.journal_mode ?? "").toLowerCase() === "wal") {
          break;
        }
        try {
          db.exec("PRAGMA journal_mode = WAL;");
          break;
        } catch (walErr) {
          const msg = walErr instanceof Error ? walErr.message.toLowerCase() : String(walErr).toLowerCase();
          if (attempt < 7 && (msg.includes("locked") || msg.includes("busy"))) {
            Atomics.wait(waitArr, 0, 0, 25);
            continue;
          }
          throw walErr;
        }
      }
      db.exec("PRAGMA synchronous = NORMAL;");
    }
    db.exec("PRAGMA foreign_keys = ON;");

    const fkRow = db.prepare("PRAGMA foreign_keys;").get() as { foreign_keys?: number } | undefined;
    const jmRow = db.prepare("PRAGMA journal_mode;").get() as { journal_mode?: string } | undefined;
    const foreignKeysEnabled = fkRow?.foreign_keys === 1;
    const journalMode = String(jmRow?.journal_mode ?? "unknown").toLowerCase();

    if (!foreignKeysEnabled) {
      throw new EngineError({
        code: "ERR_DB_CONNECTION_FAILED",
        category: "database",
        stage: "db",
        retryable: false,
        message: "SQLite foreign_keys PRAGMA failed to enable.",
      });
    }

    if (!isMemory && journalMode !== "wal") {
      throw new EngineError({
        code: "ERR_DB_CONNECTION_FAILED",
        category: "database",
        stage: "db",
        retryable: false,
        message: `Expected WAL journal_mode for file database, got '${journalMode}'.`,
      });
    }

    return {
      db,
      info: {
        dbPath,
        isMemory,
        foreignKeysEnabled,
        journalMode,
        busyTimeoutMs,
      },
    };
  } catch (err) {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error on failed initialization
      }
    }
    if (err instanceof EngineError) {
      throw err;
    }
    throw new EngineError(
      {
        code: "ERR_DB_CONNECTION_FAILED",
        category: "database",
        stage: "db",
        retryable: false,
        message: `Failed to initialize engine SQLite database at '${dbPath}': ${
          err instanceof Error ? err.message : String(err)
        }`,
        remediation: "Check ENGINE_DATA_DIR filesystem permissions and path validity.",
      },
      { cause: err }
    );
  }
}

/**
 * Executes a synchronous unit of work inside a single-writer IMMEDIATE transaction.
 * Nested calls automatically use SQLite SAVEPOINTs so composed repository calls
 * remain atomic without opening extra connections.
 *
 * Keep transactions short; never run FFmpeg/FFprobe/Remotion/Python subprocesses inside.
 */
export function withTransaction<T>(db: SqliteDb, fn: () => T): T {
  const depth = savepointDepthByDb.get(db) ?? 0;

  if (depth === 0) {
    try {
      db.exec("BEGIN IMMEDIATE;");
    } catch (err) {
      throw mapSqliteError(err, "withTransaction(BEGIN IMMEDIATE)");
    }
    savepointDepthByDb.set(db, 1);
    try {
      const result = fn();
      db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure if connection closed
      }
      throw err;
    } finally {
      savepointDepthByDb.set(db, 0);
    }
  }

  const spName = `sp_engine_${depth}`;
  try {
    db.exec(`SAVEPOINT ${spName};`);
  } catch (err) {
    throw mapSqliteError(err, `withTransaction(SAVEPOINT ${spName})`);
  }
  savepointDepthByDb.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${spName};`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${spName};`);
      db.exec(`RELEASE SAVEPOINT ${spName};`);
    } catch {
      // Ignore rollback failure
    }
    throw err;
  } finally {
    savepointDepthByDb.set(db, depth);
  }
}

/**
 * Managed single-connection holder discouraging multiple unmanaged connections in
 * one runtime process.
 */
export class ManagedEngineDatabase {
  private readonly db: SqliteDb;
  readonly info: EngineDbConnectionInfo;
  private closed = false;

  constructor(config: EngineDbConfig = {}) {
    const opened = openEngineDatabase(config);
    this.db = opened.db;
    this.info = opened.info;
  }

  get connection(): SqliteDb {
    if (this.closed) {
      throw new EngineError({
        code: "ERR_DB_CONNECTION_FAILED",
        category: "database",
        stage: "db",
        retryable: false,
        message: "Attempted to use a closed ManagedEngineDatabase connection.",
      });
    }
    return this.db;
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
