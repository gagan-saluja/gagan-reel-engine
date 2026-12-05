import { createHash } from "node:crypto";

function assertValidJsonValue(value: unknown, path: string): void {
  if (value === undefined) {
    throw new Error(`Canonical JSON forbids undefined value at ${path}`);
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`Canonical JSON forbids non-finite number (${value}) at ${path}`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertValidJsonValue(item, `${path}[${idx}]`));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertValidJsonValue(v, `${path}.${k}`);
    }
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const rec = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  const keys = Object.keys(rec).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    sorted[key] = canonicalizeValue(rec[key]);
  }
  return sorted;
}

export function serializeCanonicalJson(value: unknown): string {
  assertValidJsonValue(value, "$");
  const normalized = canonicalizeValue(value);
  return JSON.stringify(normalized);
}

export function sha256Canonical(value: unknown): { canonicalJson: string; sha256: string } {
  const canonicalJson = serializeCanonicalJson(value);
  const sha256 = createHash("sha256").update(canonicalJson, "utf8").digest("hex");
  return { canonicalJson, sha256 };
}
