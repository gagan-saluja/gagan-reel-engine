import { createHash } from "node:crypto";
import { serializeCanonicalJson } from "./canonical-json.js";
import { EngineError } from "./errors.js";

export interface CanonicalHashResult {
  canonicalJson: string;
  sha256: string;
}

/**
 * Computes lowercase hexadecimal SHA-256 of raw UTF-8 text or bytes.
 */
export function sha256Hex(input: string | Uint8Array): string {
  if (typeof input === "string") {
    return createHash("sha256").update(input, "utf8").digest("hex");
  }
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Computes SHA-256 over the canonical JSON representation of a value.
 */
export function sha256Canonical(value: unknown): CanonicalHashResult {
  const canonicalJson = serializeCanonicalJson(value);
  const sha256 = sha256Hex(canonicalJson);
  return { canonicalJson, sha256 };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Clones a plain JSON-compatible object tree while setting or removing specific
 * dot-delimited field paths (`excludedPaths`) or volatile property names (`excludedKeys`).
 *
 * Used to exclude self-referential hash fields (such as `determinism.irHash`) or
 * volatile wall-clock timestamps/run IDs (`exportedAt`, `handoffId`, etc.) before hashing.
 */
export function stripFieldsForHashing(
  value: unknown,
  options: {
    replaceWithEmptyStringPaths?: readonly string[];
    omitPaths?: readonly string[];
    omitKeysEverywhere?: readonly string[];
  } = {}
): unknown {
  const replaceSet = new Set(options.replaceWithEmptyStringPaths ?? []);
  const omitPathSet = new Set(options.omitPaths ?? []);
  const omitKeySet = new Set(options.omitKeysEverywhere ?? []);
  const seen = new Set<object>();

  function visit(node: unknown, path: string): unknown {
    if (replaceSet.has(path)) {
      return "";
    }
    if (node === null || typeof node !== "object") {
      return node;
    }
    if (seen.has(node)) {
      throw new EngineError({
        code: "ERR_CANONICAL_JSON_INVALID",
        category: "validation",
        stage: "core",
        retryable: false,
        message: `Circular reference encountered while preparing hash payload at ${path}.`,
      });
    }

    seen.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item, idx) => visit(item, `${path}[${idx}]`));
      }
      if (!isPlainRecord(node)) {
        return node;
      }
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(node)) {
        const childPath = path ? `${path}.${key}` : key;
        if (omitKeySet.has(key) || omitPathSet.has(childPath)) {
          continue;
        }
        out[key] = visit(child, childPath);
      }
      return out;
    } finally {
      seen.delete(node);
    }
  }

  return visit(value, "");
}

/**
 * Deterministic hash of a `TimelineIRV1`-shaped payload with self-referential
 * `determinism.irHash` neutralized to `""` (documented Stage 1.1 rule).
 */
export function hashTimelineIrPayload(irPayload: unknown): CanonicalHashResult {
  const sanitized = stripFieldsForHashing(irPayload, {
    replaceWithEmptyStringPaths: ["determinism.irHash"],
  });
  return sha256Canonical(sanitized);
}

/**
 * Deterministic hash of a resolved `StylePackV1` snapshot payload.
 * Single shared hashing rule used by style resolution and repository verification.
 */
export function hashStyleSnapshotPayload(payload: {
  styleVersion: string;
  baseStylePackId: string;
  resolved: unknown;
  appliedOverrides: unknown;
}): CanonicalHashResult {
  return sha256Canonical({
    styleVersion: payload.styleVersion,
    baseStylePackId: payload.baseStylePackId,
    resolved: payload.resolved,
    appliedOverrides: payload.appliedOverrides,
  });
}

/**
 * Deterministic hash of compilation inputs (`EngineProjectSpecV1` + alignment +
 * compiler version), excluding runtime-only/non-content identifiers (`projectId`,
 * `handoffId`, `exportedAt`, `createdAt`) so identical content produces identical hashes.
 */
export function computeDeterministicInputHash(payload: {
  spec: unknown;
  speechAlignment?: unknown;
  compilerVersion: string;
}): CanonicalHashResult {
  const normalizedSpec = stripFieldsForHashing(payload.spec, {
    omitPaths: ["projectId", "origin.handoffId"],
    omitKeysEverywhere: ["exportedAt", "createdAt", "updatedAt"],
  });

  const normalizedAlignment =
    payload.speechAlignment === undefined
      ? null
      : stripFieldsForHashing(payload.speechAlignment, {
          omitKeysEverywhere: ["id", "createdAt", "exportedAt"],
        });

  return sha256Canonical({
    compilerVersion: payload.compilerVersion,
    spec: normalizedSpec,
    speechAlignment: normalizedAlignment,
  });
}
