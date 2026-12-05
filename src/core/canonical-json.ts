import { EngineError } from "./errors.js";

/**
 * Deterministic Canonical JSON Serializer (Stage 1.2).
 *
 * Canonicalization rules:
 * 1. Plain objects have their own enumerable keys sorted lexicographically by
 *    UTF-16 code unit (`a < b ? -1 : a > b ? 1 : 0`) at every depth.
 * 2. Array element order is strictly preserved because arrays may carry semantic
 *    ordering (segments, scenes, captions, words, clips).
 * 3. Unsupported or ambiguous JS values are rejected explicitly with `ERR_CANONICAL_JSON_INVALID`:
 *    - `undefined` (at root, inside arrays, or on object properties)
 *    - non-finite numbers (`NaN`, `Infinity`, `-Infinity`)
 *    - `bigint`, `symbol`, `function`
 *    - non-plain objects (`Date`, `RegExp`, `Map`, `Set`, class instances, typed arrays)
 *    - circular object/array references
 * 4. Negative zero (`-0`) is normalized to `0` so numeric serialization never diverges
 *    from JSON's `"0"` representation.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalizeNode(
  value: unknown,
  path: string,
  ancestors: Set<object>
): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new EngineError({
        code: "ERR_CANONICAL_JSON_INVALID",
        category: "validation",
        stage: "core",
        retryable: false,
        message: `Canonical JSON forbids non-finite number (${String(value)}) at ${path}.`,
        remediation: "Replace NaN/Infinity with explicit finite numbers or null.",
        details: { path, value: String(value) },
      });
    }
    return Object.is(value, -0) ? 0 : value;
  }

  if (value === undefined) {
    throw new EngineError({
      code: "ERR_CANONICAL_JSON_INVALID",
      category: "validation",
      stage: "core",
      retryable: false,
      message: `Canonical JSON forbids undefined value at ${path}.`,
      remediation: "Omit optional keys or represent empty values explicitly with null.",
      details: { path },
    });
  }

  if (typeof value !== "object") {
    throw new EngineError({
      code: "ERR_CANONICAL_JSON_INVALID",
      category: "validation",
      stage: "core",
      retryable: false,
      message: `Canonical JSON forbids unsupported type '${typeof value}' at ${path}.`,
      remediation: "Convert non-JSON primitives into explicit JSON strings or numbers.",
      details: { path, valueType: typeof value },
    });
  }

  if (ancestors.has(value)) {
    throw new EngineError({
      code: "ERR_CANONICAL_JSON_INVALID",
      category: "validation",
      stage: "core",
      retryable: false,
      message: `Canonical JSON forbids circular references at ${path}.`,
      remediation: "Ensure data payloads are acyclic trees before serialization.",
      details: { path },
    });
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, idx) => canonicalizeNode(item, `${path}[${idx}]`, ancestors));
    }

    if (!isPlainObject(value)) {
      const ctorName = value.constructor?.name ?? "UnknownObject";
      throw new EngineError({
        code: "ERR_CANONICAL_JSON_INVALID",
        category: "validation",
        stage: "core",
        retryable: false,
        message: `Canonical JSON forbids non-plain object (${ctorName}) at ${path}.`,
        remediation: "Convert class instances, Dates, Maps, or Sets into plain JSON structures.",
        details: { path, constructorName: ctorName },
      });
    }

    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const key of keys) {
      sorted[key] = canonicalizeNode(value[key], `${path}.${key}`, ancestors);
    }
    return sorted;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Produces a recursively canonicalized clone ready for deterministic serialization.
 */
export function canonicalizeJsonValue(value: unknown): unknown {
  return canonicalizeNode(value, "$", new Set<object>());
}

/**
 * Serializes any valid JSON tree into compact deterministic UTF-8 JSON.
 */
export function serializeCanonicalJson(value: unknown): string {
  const normalized = canonicalizeJsonValue(value);
  return JSON.stringify(normalized);
}
