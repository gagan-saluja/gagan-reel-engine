import { EngineError } from "../core/errors.js";

/**
 * Translates raw node:sqlite exceptions into structured EngineError instances so
 * raw driver internals never leak past repository boundaries.
 */
export function mapSqliteError(err: unknown, context: string): EngineError {
  if (err instanceof EngineError) {
    return err;
  }

  const rawMessage = err instanceof Error ? err.message : String(err);
  const rawCode =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  const errstr =
    typeof err === "object" && err !== null && "errstr" in err
      ? String((err as { errstr?: unknown }).errstr ?? "")
      : "";

  const isConstraint =
    rawCode.startsWith("SQLITE_CONSTRAINT") ||
    rawMessage.includes("SQLITE_CONSTRAINT") ||
    rawMessage.includes("UNIQUE constraint failed") ||
    rawMessage.includes("FOREIGN KEY constraint failed") ||
    rawMessage.includes("CHECK constraint failed") ||
    rawMessage.includes("NOT NULL constraint failed") ||
    errstr.includes("constraint");

  if (isConstraint) {
    return new EngineError(
      {
        code: "ERR_DB_CONSTRAINT_VIOLATION",
        category: "database",
        stage: "db",
        retryable: false,
        message: `${context}: SQLite constraint violation (${rawMessage}).`,
        remediation: "Verify foreign keys, unique keys, and required non-null columns.",
        details: { context, sqliteCode: rawCode || undefined },
      },
      { cause: err }
    );
  }

  return new EngineError(
    {
      code: "ERR_DB_CONNECTION_FAILED",
      category: "database",
      stage: "db",
      retryable: rawCode === "SQLITE_BUSY",
      message: `${context}: SQLite error (${rawMessage}).`,
      details: { context, sqliteCode: rawCode || undefined },
    },
    { cause: err }
  );
}
