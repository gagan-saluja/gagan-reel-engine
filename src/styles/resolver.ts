import {
  ResolvedStyleSnapshotV1Schema,
  StyleOverridesV1Schema,
  StylePackV1Schema,
  type ResolvedStyleSnapshotV1,
  type StyleOverridesV1,
  type StylePackV1,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import { hashStyleSnapshotPayload } from "../core/hashing.js";
import type { PersistedStyleSnapshot, StyleRepository } from "../db/repositories/style-repo.js";
import { BUILT_IN_STYLE_PACKS } from "./presets.js";

function mergeOptionalSection<T extends Record<string, unknown>>(
  base: T,
  patch: Partial<T> | undefined
): T {
  if (!patch) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}

export function listBuiltInStylePacks(): StylePackV1[] {
  return Array.from(BUILT_IN_STYLE_PACKS.values());
}

/**
 * Looks up a built-in StylePack by ID or validates an explicit custom StylePackV1.
 */
export function resolveBaseStylePack(
  stylePackId: string,
  customPacks?: ReadonlyMap<string, StylePackV1>
): StylePackV1 {
  const raw = customPacks?.get(stylePackId) ?? BUILT_IN_STYLE_PACKS.get(stylePackId);
  if (!raw) {
    throw new EngineError({
      code: "ERR_STYLE_PACK_NOT_FOUND",
      category: "validation",
      stage: "timeline_compiler",
      retryable: false,
      message: `StylePack '${stylePackId}' is not registered.`,
      remediation: `Use a built-in StylePack (${Array.from(BUILT_IN_STYLE_PACKS.keys()).join(", ")}) or supply a valid custom StylePackV1.`,
    });
  }
  const parsed = StylePackV1Schema.safeParse(raw);
  if (!parsed.success) {
    throw new EngineError({
      code: "ERR_INVALID_STYLE_PACK",
      category: "validation",
      stage: "timeline_compiler",
      retryable: false,
      message: `StylePack '${stylePackId}' failed validation: ${parsed.error.message}`,
    });
  }
  return parsed.data;
}

/**
 * Deterministically merges a validated base StylePackV1 with allowlisted
 * StyleOverridesV1, validates safe-area/geometry invariants, and hashes the result
 * into an immutable `ResolvedStyleSnapshotV1`.
 */
export function resolveStylePack(input: {
  stylePackId?: string;
  basePack?: StylePackV1;
  overrides?: StyleOverridesV1 | null;
  customPacks?: ReadonlyMap<string, StylePackV1>;
  expectedComposition?: { width: number; height: number };
}): {
  basePack: StylePackV1;
  snapshot: ResolvedStyleSnapshotV1;
} {
  const basePack = input.basePack
    ? (() => {
        const res = StylePackV1Schema.safeParse(input.basePack);
        if (!res.success) {
          throw new EngineError({
            code: "ERR_INVALID_STYLE_PACK",
            category: "validation",
            stage: "timeline_compiler",
            retryable: false,
            message: `Custom StylePack '${input.basePack.id ?? "(unknown)"}' failed validation: ${res.error.message}`,
          });
        }
        return res.data;
      })()
    : resolveBaseStylePack(input.stylePackId ?? "clean-tech-dark", input.customPacks);

  let validatedOverrides: StyleOverridesV1 | null = null;
  if (input.overrides) {
    const ovRes = StyleOverridesV1Schema.safeParse(input.overrides);
    if (!ovRes.success) {
      throw new EngineError({
        code: "ERR_INVALID_STYLE_PACK",
        category: "validation",
        stage: "timeline_compiler",
        retryable: false,
        message: `Style overrides failed validation: ${ovRes.error.message}`,
      });
    }
    validatedOverrides = ovRes.data;
  }

  const mergedSceneDefaults: StylePackV1["sceneDefaults"] = { ...basePack.sceneDefaults };
  if (validatedOverrides?.sceneDefaults) {
    for (const [sceneKey, patch] of Object.entries(validatedOverrides.sceneDefaults)) {
      const existing = mergedSceneDefaults[sceneKey];
      mergedSceneDefaults[sceneKey] = existing ? { ...existing, ...patch } : { ...patch };
    }
  }

  const mergedCandidate: StylePackV1 = {
    ...basePack,
    composition: validatedOverrides?.composition ?? basePack.composition,
    typography: validatedOverrides?.typography
      ? {
          ...mergeOptionalSection(basePack.typography, {
            ...validatedOverrides.typography,
            typeScale: undefined,
          }),
          typeScale: mergeOptionalSection(
            basePack.typography.typeScale,
            validatedOverrides.typography.typeScale
          ),
        }
      : basePack.typography,
    colors: mergeOptionalSection(basePack.colors, validatedOverrides?.colors),
    safeArea: mergeOptionalSection(basePack.safeArea, validatedOverrides?.safeArea),
    spacing: mergeOptionalSection(basePack.spacing, validatedOverrides?.spacing),
    captions: mergeOptionalSection(basePack.captions, validatedOverrides?.captions),
    motion: mergeOptionalSection(basePack.motion, validatedOverrides?.motion),
    infographic: mergeOptionalSection(basePack.infographic, validatedOverrides?.infographic),
    sceneDefaults: mergedSceneDefaults,
  };

  const parsedMerged = StylePackV1Schema.safeParse(mergedCandidate);
  if (!parsedMerged.success) {
    throw new EngineError({
      code: "ERR_INVALID_STYLE_PACK",
      category: "validation",
      stage: "timeline_compiler",
      retryable: false,
      message: `Resolved StylePack failed validation after applying overrides: ${parsedMerged.error.message}`,
    });
  }

  if (input.expectedComposition) {
    if (
      parsedMerged.data.composition.width !== input.expectedComposition.width ||
      parsedMerged.data.composition.height !== input.expectedComposition.height
    ) {
      throw new EngineError({
        code: "ERR_INVALID_STYLE_PACK",
        category: "validation",
        stage: "timeline_compiler",
        retryable: false,
        message: `StylePack '${parsedMerged.data.id}' composition (${parsedMerged.data.composition.width}x${parsedMerged.data.composition.height}) mismatches target profile (${input.expectedComposition.width}x${input.expectedComposition.height}).`,
      });
    }
  }

  const { sha256: styleHash } = hashStyleSnapshotPayload({
    styleVersion: parsedMerged.data.styleVersion,
    baseStylePackId: basePack.id,
    resolved: parsedMerged.data,
    appliedOverrides: validatedOverrides,
  });

  const snapshot = ResolvedStyleSnapshotV1Schema.parse({
    styleSnapshotVersion: "resolved-style.v1",
    baseStylePackId: basePack.id,
    styleVersion: basePack.styleVersion,
    styleHash,
    resolved: parsedMerged.data,
    appliedOverrides: validatedOverrides,
  });

  return { basePack, snapshot };
}

export function resolveAndPersistStylePack(
  styleRepo: StyleRepository,
  input: Parameters<typeof resolveStylePack>[0]
): {
  persisted: PersistedStyleSnapshot;
  snapshot: ResolvedStyleSnapshotV1;
} {
  const { basePack, snapshot } = resolveStylePack(input);
  const persisted = styleRepo.saveOrGetStyleSnapshot({ basePack, snapshot });
  return { persisted, snapshot };
}
