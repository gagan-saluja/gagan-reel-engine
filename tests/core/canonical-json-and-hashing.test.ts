import assert from "node:assert/strict";
import test from "node:test";
import { serializeCanonicalJson } from "../../src/core/canonical-json.js";
import { EngineError } from "../../src/core/errors.js";
import {
  computeDeterministicInputHash,
  hashTimelineIrPayload,
  sha256Canonical,
} from "../../src/core/hashing.js";

test("1. Canonical JSON produces identical output and SHA-256 regardless of key insertion order", () => {
  const a = {
    zebra: 1,
    nested: {
      second: true,
      first: "alpha",
      inner: { y: 20, x: 10 },
    },
    alpha: [
      { b: 2, a: 1 },
      { d: 4, c: 3 },
    ],
  };

  const b = {
    alpha: [
      { a: 1, b: 2 },
      { c: 3, d: 4 },
    ],
    nested: {
      inner: { x: 10, y: 20 },
      first: "alpha",
      second: true,
    },
    zebra: 1,
  };

  const hashA = sha256Canonical(a);
  const hashB = sha256Canonical(b);

  assert.equal(hashA.canonicalJson, hashB.canonicalJson);
  assert.equal(hashA.sha256, hashB.sha256);
  assert.equal(
    hashA.canonicalJson,
    '{"alpha":[{"a":1,"b":2},{"c":3,"d":4}],"nested":{"first":"alpha","inner":{"x":10,"y":20},"second":true},"zebra":1}'
  );
});

test("2. Canonical JSON preserves array ordering because sequence order is semantic", () => {
  const seq1 = { scenes: ["hook", "body", "cta"] };
  const seq2 = { scenes: ["body", "hook", "cta"] };

  assert.notEqual(serializeCanonicalJson(seq1), serializeCanonicalJson(seq2));
  assert.notEqual(sha256Canonical(seq1).sha256, sha256Canonical(seq2).sha256);
});

test("3. Canonical JSON normalizes -0 to 0 and rejects unsupported or ambiguous values", () => {
  assert.equal(serializeCanonicalJson({ zero: -0 }), '{"zero":0}');

  const badCases: unknown[] = [
    undefined,
    { missing: undefined },
    [1, undefined],
    { value: Number.NaN },
    { value: Number.POSITIVE_INFINITY },
    { value: Number.NEGATIVE_INFINITY },
    { fn: () => 1 },
    { sym: Symbol("x") },
    { big: 42n },
    { date: new Date("2026-12-06T00:00:00Z") },
    { map: new Map([["a", 1]]) },
  ];

  for (const invalid of badCases) {
    assert.throws(
      () => serializeCanonicalJson(invalid),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_CANONICAL_JSON_INVALID"
    );
  }

  // Circular reference rejection
  const circular: Record<string, unknown> = { name: "loop" };
  circular.self = circular;
  assert.throws(
    () => serializeCanonicalJson(circular),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_CANONICAL_JSON_INVALID"
  );
});

test("4. Hash output is stable across repeated calls and excludes self-referential irHash", () => {
  const irDraft = {
    irVersion: "timeline-ir.v1",
    determinism: {
      inputContentHash: "a".repeat(64),
      irHash: "",
      roundingPolicy: "cumulative_boundary",
      transitionOverlapPolicy: "non_overlapping_cuts",
    },
    video: { width: 1080, height: 1920, totalFrames: 300 },
  };

  const first = hashTimelineIrPayload(irDraft);
  const second = hashTimelineIrPayload({
    ...irDraft,
    determinism: { ...irDraft.determinism, irHash: "f".repeat(64) },
  });

  assert.equal(first.sha256, second.sha256);
  assert.equal(first.canonicalJson, second.canonicalJson);
  assert.equal(first.sha256.length, 64);
});

test("5. Deterministic input hashing ignores runtime projectId, handoffId, and timestamps", () => {
  const baseSpec = {
    schemaVersion: "engine-project-spec.v1",
    projectId: "proj-run-1",
    runMode: "draft_preview",
    origin: {
      kind: "creator_os_handoff",
      handoffId: "handoff-uuid-1",
      exportedAt: "2026-12-06T00:00:00Z",
      attestationStatus: "not_applicable_draft",
    },
    output: { productionProfileId: "reel-vertical-1080x1920-30fps", stylePackId: "clean", language: "en" },
  };

  const cloneWithNewRuntimeIds = {
    schemaVersion: "engine-project-spec.v1",
    projectId: "proj-run-999",
    runMode: "draft_preview",
    origin: {
      kind: "creator_os_handoff",
      handoffId: "handoff-uuid-999",
      exportedAt: "2027-01-01T12:00:00Z",
      attestationStatus: "not_applicable_draft",
    },
    output: { productionProfileId: "reel-vertical-1080x1920-30fps", stylePackId: "clean", language: "en" },
  };

  const h1 = computeDeterministicInputHash({ spec: baseSpec, compilerVersion: "1.0.0" });
  const h2 = computeDeterministicInputHash({ spec: cloneWithNewRuntimeIds, compilerVersion: "1.0.0" });

  assert.equal(h1.sha256, h2.sha256);
});
