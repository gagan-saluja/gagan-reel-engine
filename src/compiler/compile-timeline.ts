import { alignSceneBoundariesToBeats } from "../audio/beats.js";
import {
  EngineProjectSpecV1Schema,
  SafeMetadataRecordSchema,
  SpeechAlignmentV1Schema,
  TimelineIRV1Schema,
  type BeatAnalysisV1,
  type CaptionStyleExtendedConfig,
  type EngineProjectSpecV1,
  type MotionPresetId,
  type PlatformTechnicalSpec,
  type ReframePlanV1,
  type RenderBrandOverlayConfig,
  type ResolvedStyleSnapshotV1,
  type SafeJsonValue,
  type SpeechAlignmentV1,
  type StyleOverridesV1,
  type StylePackV1,
  type TimelineIRV1,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";
import { computeDeterministicInputHash, hashTimelineIrPayload, sha256Canonical } from "../core/hashing.js";
import {
  AUDIO_SAMPLE_RATE_HZ,
  audioSamplesToFrames,
  compileCumulativeFrameBoundaries,
  framesToAudioSamples,
  framesToDurationRationalSeconds,
  framesToIntegerMs,
  integerMsToAudioSamples,
  integerMsToFrames,
  signedMsToAudioSamples,
} from "../core/rational-clock.js";
import { withTransaction, type SqliteDb } from "../db/connection.js";
import type { StyleRepository } from "../db/repositories/style-repo.js";
import type { TimelineRecord, TimelineRepository } from "../db/repositories/timeline-repo.js";
import {
  resolveProductionProfile,
  validateSceneDirectiveAgainstRegistry,
  type ProductionProfile,
  type SceneDefinition,
} from "../registry/index.js";
import { normalizeSpeechToken } from "../speech/aligner.js";
import { resolveStylePack } from "../styles/index.js";

export const TIMELINE_COMPILER_VERSION = "2.0.0" as const;

export interface CompileTimelineInput {
  spec: EngineProjectSpecV1;
  speechAlignment?: SpeechAlignmentV1 | null;
  speechAlignmentId?: string | null;
  styleOverrides?: StyleOverridesV1 | null;
  resolvedStyleSnapshot?: ResolvedStyleSnapshotV1;
  customStylePacks?: ReadonlyMap<string, StylePackV1>;
  customProfiles?: ReadonlyMap<string, ProductionProfile>;
  customScenes?: ReadonlyMap<string, SceneDefinition>;
  compilerVersion?: string;
  transitionOverlapPolicy?: "non_overlapping_cuts" | "overlap_subtracted";
  durationConsistencyToleranceRatio?: number;
  /** Optional explicit motion preset override or opt-in profile default motion application. */
  motionPresetOverride?: MotionPresetId;
  applyProfileDefaultMotionPreset?: boolean;
  /** Optional render-affecting overlays & delivery technical specs bound into timeline & IR identity. */
  brandOverlay?: RenderBrandOverlayConfig | null;
  captionStyleExtended?: CaptionStyleExtendedConfig | null;
  platformTechnicalSpec?: PlatformTechnicalSpec | null;
  /** Optional Stage 5 precomputed beat analysis & reframe plans integrated when enabled. */
  beatAnalysis?: BeatAnalysisV1 | null;
  reframePlansByAssetId?: ReadonlyMap<string, ReframePlanV1>;
  stage5Transformations?: Record<string, SafeJsonValue>;
}

export type TimelineDiagnostic = TimelineIRV1["diagnostics"][number];

export interface CompileTimelineSuccess {
  ok: true;
  ir: TimelineIRV1;
  canonicalJson: string;
  irHash: string;
  inputContentHash: string;
  resolvedStyle: ResolvedStyleSnapshotV1;
  diagnostics: TimelineDiagnostic[];
}

export interface CompileTimelineFailure {
  ok: false;
  ir: null;
  canonicalJson: null;
  irHash: null;
  errors: EngineError[];
  diagnostics: TimelineDiagnostic[];
}

export type CompileTimelineResult = CompileTimelineSuccess | CompileTimelineFailure;

function collectDuplicates(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) dups.add(id);
    seen.add(id);
  }
  return Array.from(dups).sort();
}

function makeCompileError(
  code: EngineError["code"],
  message: string,
  details?: Record<string, unknown>
): EngineError {
  return new EngineError({
    code,
    category: "timeline",
    stage: "timeline_compiler",
    retryable: false,
    message,
    details,
  });
}

/**
 * Deterministic Stage 2 Timeline Compiler.
 *
 * Transforms a validated `EngineProjectSpecV1`, resolved `StylePack` tokens,
 * optional `SpeechAlignmentV1`, and `AssetRepository` metadata into a canonical,
 * hashed, frame- and sample-consistent `TimelineIRV1`.
 */
export function compileProjectTimeline(input: CompileTimelineInput): CompileTimelineResult {
  const diagnostics: TimelineDiagnostic[] = [];
  const errors: EngineError[] = [];
  const compilerVersion = input.compilerVersion ?? TIMELINE_COMPILER_VERSION;
  const consistencyTolerance = input.durationConsistencyToleranceRatio ?? 0.35;

  const fail = (extraErr?: EngineError): CompileTimelineFailure => {
    if (extraErr) errors.push(extraErr);
    return {
      ok: false,
      ir: null,
      canonicalJson: null,
      irHash: null,
      errors,
      diagnostics,
    };
  };

  // 1. Validate EngineProjectSpecV1
  const specParse = EngineProjectSpecV1Schema.safeParse(input.spec);
  if (!specParse.success) {
    return fail(
      makeCompileError("ERR_SCHEMA_INVALID", `Invalid EngineProjectSpecV1: ${specParse.error.message}`)
    );
  }
  const spec = specParse.data;

  // 2. Resolve ProductionProfile and StylePack snapshot
  let profile: ProductionProfile;
  try {
    profile = resolveProductionProfile(spec.output.productionProfileId, input.customProfiles);
  } catch (err) {
    return fail(
      err instanceof EngineError
        ? err
        : makeCompileError("ERR_PRODUCTION_PROFILE_NOT_FOUND", String(err))
    );
  }

  let resolvedStyle: ResolvedStyleSnapshotV1;
  try {
    resolvedStyle = input.resolvedStyleSnapshot
      ? input.resolvedStyleSnapshot
      : resolveStylePack({
          stylePackId: spec.output.stylePackId,
          overrides: input.styleOverrides,
          customPacks: input.customStylePacks,
          expectedComposition: { width: profile.width, height: profile.height },
        }).snapshot;
  } catch (err) {
    return fail(
      err instanceof EngineError ? err : makeCompileError("ERR_INVALID_STYLE_PACK", String(err))
    );
  }

  if (
    resolvedStyle.resolved.composition.width !== profile.width ||
    resolvedStyle.resolved.composition.height !== profile.height
  ) {
    return fail(
      makeCompileError(
        "ERR_INVALID_STYLE_PACK",
        `Style snapshot '${resolvedStyle.baseStylePackId}' composition does not match profile '${profile.id}'.`
      )
    );
  }

  // 3. Duplicate identifier checks
  for (const [kind, list] of [
    ["segment", spec.segments.map((s) => s.segmentId)],
    ["sceneDirective", spec.sceneDirectives.map((d) => d.directiveId)],
    ["sfx", spec.audioMix.sfx.map((s) => s.id)],
  ] as const) {
    for (const dup of collectDuplicates(list)) {
      errors.push(
        makeCompileError("ERR_TIMELINE_COMPILATION_FAILED", `Duplicate ${kind} identifier '${dup}'.`, {
          kind,
          id: dup,
        })
      );
    }
  }

  // Index resolved assets by both map key and engineAssetId cleanly
  type ResolvedAssetMeta = EngineProjectSpecV1["resolvedAssets"][string];
  const assetLookup = new Map<string, ResolvedAssetMeta>();
  for (const [key, meta] of Object.entries(spec.resolvedAssets)) {
    assetLookup.set(key, meta);
    assetLookup.set(meta.engineAssetId, meta);
  }

  const segmentMap = new Map(spec.segments.map((s) => [s.segmentId, s]));
  const scriptSectionOrder = new Map(
    spec.narration.scriptSections.map((sec, idx) => [sec.sectionKey, idx])
  );

  // 4. Validate SpeechAlignmentV1 when narration mode requires timing/audio
  let speechAlignment: SpeechAlignmentV1 | null = null;
  if (input.speechAlignment) {
    const alnParsed = SpeechAlignmentV1Schema.safeParse(input.speechAlignment);
    if (!alnParsed.success) {
      return fail(
        makeCompileError(
          "ERR_SPEECH_ALIGNMENT_INVALID",
          `Invalid SpeechAlignmentV1 payload: ${alnParsed.error.message}`
        )
      );
    }
    speechAlignment = alnParsed.data;
  }

  let narrationAudioAsset: ResolvedAssetMeta | null = null;
  let narrationWindowStartMs = 0;
  let narrationWindowEndMs: number | null = null;
  let narrationWindowDurationMs: number | null = null;

  if (spec.narration.mode !== "no_narration") {
    if (!spec.narration.audioAssetId) {
      return fail(
        makeCompileError(
          "ERR_EMPTY_NARRATION_FOR_REQUIRED_MODE",
          `Narration mode '${spec.narration.mode}' requires narration.audioAssetId.`
        )
      );
    }
    narrationAudioAsset = assetLookup.get(spec.narration.audioAssetId) ?? null;
    if (!narrationAudioAsset) {
      return fail(
        makeCompileError(
          "ERR_ASSET_MISSING",
          `Narration audioAssetId '${spec.narration.audioAssetId}' is missing from resolvedAssets.`
        )
      );
    }
    if (narrationAudioAsset.kind !== "audio" || !narrationAudioAsset.durationMs) {
      return fail(
        makeCompileError(
          "ERR_UNSUPPORTED_MEDIA_TYPE",
          `Narration asset '${narrationAudioAsset.engineAssetId}' must be an audio asset with positive durationMs.`
        )
      );
    }

    narrationWindowStartMs = spec.narration.trimStartMs;
    narrationWindowEndMs = spec.narration.trimEndMs ?? narrationAudioAsset.durationMs;
    if (narrationWindowEndMs > narrationAudioAsset.durationMs) {
      return fail(
        makeCompileError(
          "ERR_AUDIO_TRIM_EXCEEDS_SOURCE",
          `Narration trimEndMs (${narrationWindowEndMs}ms) exceeds source audio duration (${narrationAudioAsset.durationMs}ms).`
        )
      );
    }
    narrationWindowDurationMs = narrationWindowEndMs - narrationWindowStartMs;

    if (spec.narration.mode === "audio_with_external_timing") {
      if (!spec.narration.externalTimingAssetId) {
        return fail(
          makeCompileError(
            "ERR_EMPTY_NARRATION_FOR_REQUIRED_MODE",
            "Narration mode 'audio_with_external_timing' requires narration.externalTimingAssetId."
          )
        );
      }
      const extTimingAsset = assetLookup.get(spec.narration.externalTimingAssetId);
      if (!extTimingAsset) {
        return fail(
          makeCompileError(
            "ERR_ASSET_MISSING",
            `External timing asset '${spec.narration.externalTimingAssetId}' is missing from resolvedAssets.`
          )
        );
      }
      if (extTimingAsset.kind !== "subtitle" && extTimingAsset.kind !== "timing_json") {
        return fail(
          makeCompileError(
            "ERR_UNSUPPORTED_MEDIA_TYPE",
            `External timing asset '${extTimingAsset.engineAssetId}' has kind '${extTimingAsset.kind}', expected 'subtitle' or 'timing_json'.`
          )
        );
      }
      if (speechAlignment) {
        if (
          speechAlignment.provider.providerKind === "external_json" &&
          extTimingAsset.kind !== "timing_json"
        ) {
          return fail(
            makeCompileError(
              "ERR_SPEECH_ALIGNMENT_INVALID",
              `External timing asset '${extTimingAsset.engineAssetId}' has kind '${extTimingAsset.kind}', expected 'timing_json' for external_json alignment.`
            )
          );
        }
        if (
          (speechAlignment.provider.providerKind === "external_srt" ||
            speechAlignment.provider.providerKind === "external_vtt") &&
          extTimingAsset.kind !== "subtitle"
        ) {
          return fail(
            makeCompileError(
              "ERR_SPEECH_ALIGNMENT_INVALID",
              `External timing asset '${extTimingAsset.engineAssetId}' has kind '${extTimingAsset.kind}', expected 'subtitle' for ${speechAlignment.provider.providerKind} alignment.`
            )
          );
        }
      }
    }

    if (!speechAlignment) {
      return fail(
        makeCompileError(
          "ERR_EMPTY_NARRATION_FOR_REQUIRED_MODE",
          `Narration mode '${spec.narration.mode}' requires a SpeechAlignmentV1 input.`
        )
      );
    }
    if (speechAlignment.audioAssetSha256 !== narrationAudioAsset.sha256) {
      return fail(
        makeCompileError(
          "ERR_SPEECH_ALIGNMENT_INVALID",
          `SpeechAlignment audioAssetSha256 (${speechAlignment.audioAssetSha256}) does not match narration asset digest (${narrationAudioAsset.sha256}).`
        )
      );
    }
    if (speechAlignment.quality.meanConfidence !== null && speechAlignment.quality.meanConfidence < 0.55) {
      diagnostics.push({
        severity: "warning",
        code: "LOW_SPEECH_CONFIDENCE",
        message: `Narration alignment mean confidence (${speechAlignment.quality.meanConfidence}) is below 0.55.`,
      });
    }
  }

  // 5. Validate sceneDirectives against SceneRegistry, segments, and asset dependencies
  const sortedSegments = [...spec.segments].sort(
    (a, b) => a.order - b.order || a.segmentId.localeCompare(b.segmentId)
  );
  const validatedDirectives: Array<{
    directive: EngineProjectSpecV1["sceneDirectives"][number];
    validatedProps: Record<string, SafeJsonValue>;
  }> = [];

  const segmentToDirectiveIds = new Map<string, string[]>();
  for (const seg of sortedSegments) {
    segmentToDirectiveIds.set(seg.segmentId, []);
  }

  for (const dir of spec.sceneDirectives) {
    if (spec.segments.length > 0) {
      for (const segId of dir.sourceSegmentIds) {
        if (!segmentMap.has(segId)) {
          errors.push(
            makeCompileError(
              "ERR_TIMELINE_COMPILATION_FAILED",
              `Scene directive '${dir.directiveId}' references unknown segment '${segId}'.`,
              { directiveId: dir.directiveId, segmentId: segId }
            )
          );
        } else {
          segmentToDirectiveIds.get(segId)!.push(dir.directiveId);
        }
      }
    }

    try {
      const stage5Motion =
        input.motionPresetOverride ??
        spec.stage5Processing?.defaultMotionPreset ??
        (input.applyProfileDefaultMotionPreset ? profile.defaultMotionPreset : undefined);

      const mergedDirectiveProps: Record<string, unknown> = { ...dir.props };

      if (stage5Motion && dir.sceneType !== "pause-beat" && mergedDirectiveProps.motionPreset === undefined) {
        mergedDirectiveProps.motionPreset = stage5Motion;
      }

      if (dir.sceneType === "media-asset-showcase" && input.reframePlansByAssetId) {
        const refAssetId = typeof mergedDirectiveProps.assetId === "string" ? mergedDirectiveProps.assetId : null;
        const rp = refAssetId ? input.reframePlansByAssetId.get(refAssetId) : undefined;
        if (rp) {
          mergedDirectiveProps.fitMode = rp.fitMode;
          mergedDirectiveProps.objectPositionXPct = rp.objectPositionPct.x;
          mergedDirectiveProps.objectPositionYPct = rp.objectPositionPct.y;
          const cssRot = rp.cssRotationDeg ?? 0;
          if (cssRot !== 0 && mergedDirectiveProps.rotationDeg === undefined) {
            mergedDirectiveProps.rotationDeg = cssRot;
          }
          if (rp.keyframes.length > 0 && mergedDirectiveProps.subjectKeyframes === undefined) {
            mergedDirectiveProps.subjectKeyframes = rp.keyframes;
          }
        }
      }

      const checked = validateSceneDirectiveAgainstRegistry(
        dir.sceneType,
        mergedDirectiveProps,
        input.customScenes
      );
      if (spec.segments.length > 0) {
        for (const segId of dir.sourceSegmentIds) {
          const seg = segmentMap.get(segId);
          if (seg && !checked.definition.supportedSegmentModes.includes(seg.mode)) {
            errors.push(
              makeCompileError(
                "ERR_UNSUPPORTED_SEGMENT_MODE",
                `Segment '${seg.segmentId}' mode '${seg.mode}' is not supported by sceneType '${dir.sceneType}'.`,
                {
                  directiveId: dir.directiveId,
                  segmentId: seg.segmentId,
                  segmentMode: seg.mode,
                  sceneType: dir.sceneType,
                  supportedSegmentModes: [...checked.definition.supportedSegmentModes],
                }
              )
            );
          }
        }
      }
      for (const dep of checked.assetDependencies) {
        const assetMeta = assetLookup.get(dep.assetId);
        if (!assetMeta) {
          errors.push(
            makeCompileError(
              "ERR_ASSET_MISSING",
              `Scene '${dir.directiveId}' (${dir.sceneType}) references missing asset '${dep.assetId}'.`,
              { directiveId: dir.directiveId, assetId: dep.assetId }
            )
          );
        } else if (!dep.allowedKinds.includes(assetMeta.kind as "image" | "video")) {
          errors.push(
            makeCompileError(
              "ERR_INVALID_SCENE_PROPS",
              `Scene '${dir.directiveId}' asset '${dep.assetId}' has kind '${assetMeta.kind}', expected ${dep.allowedKinds.join(" or ")}.`,
              { directiveId: dir.directiveId, assetId: dep.assetId }
            )
          );
        }
      }
      validatedDirectives.push({
        directive: dir,
        validatedProps: SafeMetadataRecordSchema.parse(checked.validatedProps),
      });
    } catch (err) {
      errors.push(
        err instanceof EngineError
          ? err
          : makeCompileError("ERR_INVALID_SCENE_PROPS", String(err), { directiveId: dir.directiveId })
      );
    }
  }

  if (spec.segments.length > 0) {
    for (const seg of spec.segments) {
      if ((segmentToDirectiveIds.get(seg.segmentId) ?? []).length === 0) {
        errors.push(
          makeCompileError(
            "ERR_UNMAPPED_SEGMENT",
            `Production segment '${seg.segmentId}' is not mapped to any sceneDirective.`,
            { segmentId: seg.segmentId }
          )
        );
      }
    }
  }

  if (errors.length > 0) {
    return fail();
  }

  // 6. Resolve exact scene durations (ms) from timingAnchor + speechAlignment
  const findPhraseWindowMs = (
    startKey: string,
    endKey?: string
  ): { startMs: number; endMs: number } | null => {
    const startIdx = scriptSectionOrder.get(startKey);
    const endIdx = endKey ? scriptSectionOrder.get(endKey) : startIdx;
    if (startIdx === undefined || endIdx === undefined || endIdx < startIdx) {
      return null;
    }
    const targetKeys = new Set(
      spec.narration.scriptSections.slice(startIdx, endIdx + 1).map((s) => s.sectionKey)
    );
    if (!speechAlignment) {
      return null;
    }

    const matchingWords = speechAlignment.words.filter(
      (w) =>
        w.sectionKey !== null &&
        targetKeys.has(w.sectionKey) &&
        w.startMs !== null &&
        w.endMs !== null
    );
    if (matchingWords.length > 0) {
      return {
        startMs: matchingWords[0]!.startMs!,
        endMs: matchingWords[matchingWords.length - 1]!.endMs!,
      };
    }

    const matchingPhrases = speechAlignment.phrases.filter(
      (p) =>
        p.sectionKey !== null &&
        targetKeys.has(p.sectionKey) &&
        p.startMs !== null &&
        p.endMs !== null
    );
    if (matchingPhrases.length > 0) {
      return {
        startMs: matchingPhrases[0]!.startMs!,
        endMs: matchingPhrases[matchingPhrases.length - 1]!.endMs!,
      };
    }
    return null;
  };

  interface ProvisionalTiming {
    kind: EngineProjectSpecV1["sceneDirectives"][number]["timingAnchor"]["kind"];
    speechWindow: { startMs: number; endMs: number } | null;
    durationMs: number | null;
  }

  const provisionals: ProvisionalTiming[] = [];
  let fillRemainingCount = 0;

  for (const { directive } of validatedDirectives) {
    const anchor = directive.timingAnchor;
    if (anchor.kind === "explicit_ms") {
      provisionals.push({ kind: "explicit_ms", speechWindow: null, durationMs: anchor.durationMs });
    } else if (anchor.kind === "fill_remaining") {
      fillRemainingCount += 1;
      if (fillRemainingCount > 1) {
        return fail(
          makeCompileError(
            "ERR_TIMELINE_COMPILATION_FAILED",
            "Only one sceneDirective may use timingAnchor.kind = 'fill_remaining'."
          )
        );
      }
      provisionals.push({ kind: "fill_remaining", speechWindow: null, durationMs: null });
    } else {
      const startIdx = scriptSectionOrder.get(anchor.startSectionKey);
      const endIdx = anchor.endSectionKey
        ? scriptSectionOrder.get(anchor.endSectionKey)
        : startIdx;
      if (startIdx === undefined || endIdx === undefined || endIdx < startIdx) {
        return fail(
          makeCompileError(
            "ERR_TIMELINE_COMPILATION_FAILED",
            `Scene '${directive.directiveId}' phrase_range references invalid section keys ('${anchor.startSectionKey}'..'${anchor.endSectionKey ?? anchor.startSectionKey}').`
          )
        );
      }

      const win = findPhraseWindowMs(anchor.startSectionKey, anchor.endSectionKey);
      if (win) {
        // Shift into trimmed narration window
        const adjStart = Math.max(0, win.startMs - narrationWindowStartMs);
        const adjEnd = Math.max(adjStart + 1, win.endMs - narrationWindowStartMs);
        provisionals.push({
          kind: "phrase_range",
          speechWindow: { startMs: adjStart, endMs: adjEnd },
          durationMs: null,
        });
      } else {
        // Unanchored phrase: fall back strictly if contributing segment provides estimatedDurationMs
        const fallbackMs = directive.sourceSegmentIds.reduce(
          (sum, id) => sum + (segmentMap.get(id)?.estimatedDurationMs ?? 0),
          0
        );
        if (fallbackMs > 0) {
          diagnostics.push({
            severity: "warning",
            code: "UNALIGNED_PHRASE_FALLBACK",
            subjectId: directive.directiveId,
            message: `Scene '${directive.directiveId}' phrase_range had no aligned speech timestamps; using segment estimatedDurationMs (${fallbackMs}ms).`,
          });
          provisionals.push({ kind: "phrase_range", speechWindow: null, durationMs: fallbackMs });
        } else {
          return fail(
            makeCompileError(
              "ERR_SPEECH_ALIGNMENT_INVALID",
              `Scene '${directive.directiveId}' phrase_range ('${anchor.startSectionKey}') could not be anchored to speech timings and has no segment fallback duration.`
            )
          );
        }
      }
    }
  }

  // Determine transition overlap policy first so overlap subtraction participates cleanly in cumulative & fill_remaining math
  const lastDir = validatedDirectives[validatedDirectives.length - 1]!;
  if (
    lastDir.directive.transitionAfter !== null &&
    lastDir.directive.transitionAfter.type !== "cut" &&
    lastDir.directive.transitionAfter.durationMs > 0
  ) {
    diagnostics.push({
      severity: "warning",
      code: "TRAILING_TRANSITION_IGNORED",
      subjectId: lastDir.directive.directiveId,
      message: `Final scene '${lastDir.directive.directiveId}' defines transitionAfter with no subsequent scene; ignored.`,
    });
  }

  const hasNonCutTransitions = validatedDirectives.slice(0, -1).some(
    ({ directive }) =>
      directive.transitionAfter !== null &&
      directive.transitionAfter.type !== "cut" &&
      directive.transitionAfter.durationMs > 0
  );
  const transitionOverlapPolicy: "non_overlapping_cuts" | "overlap_subtracted" =
    input.transitionOverlapPolicy ??
    (hasNonCutTransitions ? "overlap_subtracted" : "non_overlapping_cuts");

  const transitionOverlapMs = validatedDirectives.map(({ directive }, idx) => {
    if (
      idx < validatedDirectives.length - 1 &&
      transitionOverlapPolicy === "overlap_subtracted" &&
      directive.transitionAfter &&
      directive.transitionAfter.type !== "cut" &&
      directive.transitionAfter.durationMs > 0
    ) {
      return directive.transitionAfter.durationMs;
    }
    return 0;
  });
  const totalOverlapMs = transitionOverlapMs.reduce((a, b) => a + b, 0);

  // Resolve sequential durations in ms with exact overlap & overrun checks
  const resolvedDurationsMs = new Array<number>(validatedDirectives.length).fill(0);
  let cursorVisualMs = 0;
  let fillIndex = -1;

  for (let idx = 0; idx < provisionals.length; idx++) {
    const cur = provisionals[idx]!;
    const prevOverlapMs = idx > 0 ? transitionOverlapMs[idx - 1]! : 0;
    if (fillIndex >= 0 && cur.kind === "phrase_range" && cur.speechWindow) {
      return fail(
        makeCompileError(
          "ERR_TIMELINE_COMPILATION_FAILED",
          `Scene '${validatedDirectives[idx]!.directive.directiveId}' uses phrase_range after a fill_remaining scene, which is ambiguous.`
        )
      );
    }

    if (cur.kind === "fill_remaining") {
      fillIndex = idx;
      continue;
    }

    if (cur.durationMs !== null) {
      resolvedDurationsMs[idx] = cur.durationMs;
      if (fillIndex < 0) {
        cursorVisualMs = cursorVisualMs - prevOverlapMs + cur.durationMs;
      }
      continue;
    }

    // phrase_range anchored to speechWindow
    const sceneStartMs = cursorVisualMs - prevOverlapMs;
    if (sceneStartMs < 0) {
      return fail(
        makeCompileError(
          "ERR_TRANSITION_OVERLAP_EXCEEDS_SCENE",
          `Transition overlap (${prevOverlapMs}ms) before '${validatedDirectives[idx]!.directive.directiveId}' pushes scene start negative (${sceneStartMs}ms).`
        )
      );
    }

    const win = cur.speechWindow!;
    if (sceneStartMs >= win.endMs) {
      return fail(
        makeCompileError(
          "ERR_TIMELINE_COMPILATION_FAILED",
          `Scene '${validatedDirectives[idx]!.directive.directiveId}' phrase_range ends at ${win.endMs}ms, already overtaken at ${sceneStartMs}ms by preceding scenes.`
        )
      );
    }

    const next = provisionals[idx + 1] ?? null;
    const nextOverlapMs = transitionOverlapMs[idx]!;
    let sceneEndMs: number;

    if (next && next.kind === "phrase_range" && next.speechWindow) {
      sceneEndMs = Math.max(win.endMs, next.speechWindow.startMs + nextOverlapMs);
    } else if (!next && narrationWindowDurationMs !== null && idx === provisionals.length - 1) {
      // Final phrase_range scene extends cleanly to trimmed narration end if audio continues past last word
      sceneEndMs = Math.max(win.endMs, narrationWindowDurationMs);
    } else {
      sceneEndMs = win.endMs;
    }

    const durMs = sceneEndMs - sceneStartMs;
    if (durMs <= 0) {
      return fail(
        makeCompileError(
          "ERR_TIMELINE_COMPILATION_FAILED",
          `Scene '${validatedDirectives[idx]!.directive.directiveId}' resolved to non-positive duration (${durMs}ms).`
        )
      );
    }
    resolvedDurationsMs[idx] = durMs;
    cursorVisualMs = sceneEndMs;
  }

  if (fillIndex >= 0) {
    const fixedBeforeOrAfterMs = resolvedDurationsMs.reduce((a, b) => a + b, 0);
    if (narrationWindowDurationMs === null) {
      return fail(
        makeCompileError(
          "ERR_TIMELINE_COMPILATION_FAILED",
          "fill_remaining scene timing requires narration audio duration."
        )
      );
    }
    // Total overlapped visual duration equals sum(durations) - totalOverlapMs
    const remainingMs = narrationWindowDurationMs + totalOverlapMs - fixedBeforeOrAfterMs;
    if (remainingMs <= 0) {
      return fail(
        makeCompileError(
          "ERR_FRAME_GAP_OR_OVERLAP",
          `fill_remaining scene '${validatedDirectives[fillIndex]!.directive.directiveId}' has ${remainingMs}ms remaining (fixed scenes=${fixedBeforeOrAfterMs}ms, overlap=${totalOverlapMs}ms, narration=${narrationWindowDurationMs}ms).`
        )
      );
    }
    resolvedDurationsMs[fillIndex] = remainingMs;
  }

  // Validate transition overlap constraints in exact ms before converting to cumulative frames
  for (let i = 0; i < validatedDirectives.length - 1; i++) {
    const ovMs = transitionOverlapMs[i]!;
    if (ovMs <= 0) continue;
    const prevOvMs = i > 0 ? transitionOverlapMs[i - 1]! : 0;
    const durA = resolvedDurationsMs[i]!;
    const durB = resolvedDurationsMs[i + 1]!;
    if (ovMs >= durA || ovMs >= durB || prevOvMs + ovMs >= durA) {
      return fail(
        makeCompileError(
          "ERR_TRANSITION_OVERLAP_EXCEEDS_SCENE",
          `Transition (${ovMs}ms) after '${validatedDirectives[i]!.directive.directiveId}' exceeds valid scene overlap budget (scene durations: ${durA}ms / ${durB}ms, incoming overlap: ${prevOvMs}ms).`
        )
      );
    }
  }

  // 7. Compile cumulative boundary integer frames (locked BigInt cumulative policy)
  const sceneMsBounds: Array<{ startMs: number; endMs: number; startFrame: number; endFrame: number }> = [];
  if (transitionOverlapPolicy === "non_overlapping_cuts") {
    const cumulativeSpans = compileCumulativeFrameBoundaries(resolvedDurationsMs, profile.fps);
    for (const span of cumulativeSpans) {
      if (span.clampedToMinOneFrame) {
        diagnostics.push({
          severity: "warning",
          code: "SHORT_SCENE_CLAMPED_MIN_FRAME",
          subjectId: validatedDirectives[span.index]!.directive.directiveId,
          message: `Scene '${validatedDirectives[span.index]!.directive.directiveId}' duration (${span.durationMs}ms) clamped to minimum 1 frame under ${profile.fps.numerator}/${profile.fps.denominator} FPS.`,
        });
      }
      sceneMsBounds.push({
        startMs: span.cumulativeMs - span.durationMs,
        endMs: span.cumulativeMs,
        startFrame: span.startFrame,
        endFrame: span.endFrame,
      });
    }
  } else {
    let runMs = 0;
    for (let i = 0; i < resolvedDurationsMs.length; i++) {
      const startMs = i === 0 ? 0 : runMs - transitionOverlapMs[i - 1]!;
      const endMs = startMs + resolvedDurationsMs[i]!;
      const startFrame = integerMsToFrames(startMs, profile.fps, "nearest_half_up");
      let endFrame = integerMsToFrames(endMs, profile.fps, "nearest_half_up");
      if (endFrame <= startFrame) {
        endFrame = startFrame + 1;
        diagnostics.push({
          severity: "warning",
          code: "SHORT_SCENE_CLAMPED_MIN_FRAME",
          subjectId: validatedDirectives[i]!.directive.directiveId,
          message: `Scene '${validatedDirectives[i]!.directive.directiveId}' duration (${resolvedDurationsMs[i]}ms) clamped to minimum 1 frame under ${profile.fps.numerator}/${profile.fps.denominator} FPS.`,
        });
      }
      sceneMsBounds.push({ startMs, endMs, startFrame, endFrame });
      runMs = endMs;
    }
  }

  // Build master scene intervals [startFrame, endFrame) using cumulative frame boundaries
  const scenes: TimelineIRV1["scenes"] = [];
  for (let i = 0; i < validatedDirectives.length; i++) {
    const { directive, validatedProps } = validatedDirectives[i]!;
    const bounds = sceneMsBounds[i]!;
    const sceneId = `scn_${String(i + 1).padStart(3, "0")}_${directive.directiveId}`;
    const sortedSegmentIds = [...new Set(directive.sourceSegmentIds)].sort();

    scenes.push({
      sceneId,
      sceneType: directive.sceneType,
      sourceSegmentIds: sortedSegmentIds,
      startFrame: bounds.startFrame,
      endFrame: bounds.endFrame,
      durationFrames: bounds.endFrame - bounds.startFrame,
      props: validatedProps,
      transitionIn: null,
      transitionOut: null,
    });
  }

  // Populate transitions directly from cumulative boundary differences
  if (transitionOverlapPolicy === "overlap_subtracted") {
    for (let i = 0; i < scenes.length - 1; i++) {
      const tr = validatedDirectives[i]!.directive.transitionAfter;
      if (!tr || tr.type === "cut" || tr.durationMs <= 0) continue;

      const cur = scenes[i]!;
      const nxt = scenes[i + 1]!;
      const trFrames = cur.endFrame - nxt.startFrame;

      if (trFrames < 0) {
        return fail(
          makeCompileError(
            "ERR_FRAME_GAP_OR_OVERLAP",
            `Cumulative boundary placement produced unexpected frame gap (${-trFrames} frames) between '${cur.sceneId}' and '${nxt.sceneId}'.`
          )
        );
      }

      const prevInFrames = cur.transitionIn?.durationFrames ?? 0;
      if (trFrames >= cur.durationFrames || trFrames >= nxt.durationFrames || prevInFrames + trFrames >= cur.durationFrames) {
        return fail(
          makeCompileError(
            "ERR_TRANSITION_OVERLAP_EXCEEDS_SCENE",
            `Transition (${trFrames} frames) between '${validatedDirectives[i]!.directive.directiveId}' and '${validatedDirectives[i + 1]!.directive.directiveId}' must be strictly shorter than both scenes and incoming overlap.`
          )
        );
      }

      if (trFrames === 0) {
        diagnostics.push({
          severity: "warning",
          code: "SUBFRAME_TRANSITION_COLLAPSED",
          subjectId: validatedDirectives[i]!.directive.directiveId,
          message: `Transition (${tr.durationMs}ms) after '${validatedDirectives[i]!.directive.directiveId}' collapsed to 0 frames under ${profile.fps.numerator}/${profile.fps.denominator} FPS.`,
        });
      }

      cur.transitionOut = { type: tr.type, durationFrames: trFrames };
      nxt.transitionIn = { type: tr.type, durationFrames: trFrames };
    }
  }

  // Optional Stage 5 Beat-Aligned Scene Boundary Snapping (confidence-gated & speech/overlap safe)
  let appliedBeatSnapsCount = 0;
  let beatSnapStatus: string | null = null;
  if (input.beatAnalysis && spec.stage5Processing?.beatAlignment?.enabled) {
    const beatCfg = spec.stage5Processing.beatAlignment;
    const minFramesFromProfile = beatCfg.minSceneFrames ?? Math.max(6, Math.round((profile.fps.numerator / profile.fps.denominator) * 0.4));
    const overlapsAfter = scenes.map((s) => s.transitionOut?.durationFrames ?? 0);
    const protectedFrames: Array<{ startFrame: number; endFrame: number }> = [];

    if (beatCfg.respectSpeechPhrases !== false && speechAlignment) {
      for (const p of speechAlignment.phrases) {
        if (p.startMs !== null && p.endMs !== null && p.endMs > narrationWindowStartMs) {
          const sf = integerMsToFrames(Math.max(0, p.startMs - narrationWindowStartMs), profile.fps, "floor");
          const ef = integerMsToFrames(Math.max(0, p.endMs - narrationWindowStartMs), profile.fps, "ceil");
          if (ef > sf) {
            protectedFrames.push({ startFrame: sf, endFrame: ef });
          }
        }
      }
    }

    const snapRes = alignSceneBoundariesToBeats({
      boundaryFrames: scenes.map((s) => s.endFrame),
      beatsMs: input.beatAnalysis.beatsMs,
      fps: profile.fps,
      maxSnapDeltaMs: beatCfg.maxSnapDeltaMs ?? 240,
      minSceneFrames: minFramesFromProfile,
      transitionOverlapsAfter: overlapsAfter,
      protectedSpeechRangesFrames: protectedFrames,
      confidence: input.beatAnalysis.confidence,
      minConfidence: beatCfg.minConfidence ?? 0.45,
    });

    if (snapRes.skippedReason) {
      beatSnapStatus = snapRes.skippedReason;
      diagnostics.push({
        severity: "warning",
        code: "BEAT_ALIGNMENT_SKIPPED",
        message: `Beat snapping skipped safely (${snapRes.skippedReason}); retained deterministic speech/anchor boundaries.`,
      });
    } else if (snapRes.snaps.length > 0) {
      appliedBeatSnapsCount = snapRes.snaps.length;
      beatSnapStatus = `snapped_${snapRes.snaps.length}_boundaries`;
      for (let i = 0; i < scenes.length - 1; i++) {
        const snappedEnd = snapRes.adjustedBoundaries[i]!;
        const overlap = overlapsAfter[i] ?? 0;
        const cur = scenes[i]!;
        const nxt = scenes[i + 1]!;
        cur.endFrame = snappedEnd;
        cur.durationFrames = cur.endFrame - cur.startFrame;
        nxt.startFrame = snappedEnd - overlap;
        nxt.durationFrames = nxt.endFrame - nxt.startFrame;
      }
    } else {
      beatSnapStatus = "no_eligible_snaps_within_constraints";
    }
  }

  const totalFrames = scenes[scenes.length - 1]!.endFrame;
  const expectedDurationRational = framesToDurationRationalSeconds(totalFrames, profile.fps);
  const totalSamples = framesToAudioSamples(totalFrames, profile.fps, AUDIO_SAMPLE_RATE_HZ);

  // Build provenance maps & duration consistency diagnostics
  const segmentToSceneMap: Record<string, string[]> = {};
  for (const seg of sortedSegments) {
    segmentToSceneMap[seg.segmentId] = [];
  }
  const sceneToSegmentMap: Record<string, string[]> = {};

  for (const scn of scenes) {
    sceneToSegmentMap[scn.sceneId] = scn.sourceSegmentIds;
    for (const segId of scn.sourceSegmentIds) {
      if (!segmentToSceneMap[segId]) segmentToSceneMap[segId] = [];
      segmentToSceneMap[segId]!.push(scn.sceneId);
    }
  }

  for (const seg of sortedSegments) {
    if (seg.estimatedDurationMs !== null) {
      const linkedFrames = scenes
        .filter((s) => s.sourceSegmentIds.includes(seg.segmentId))
        .reduce((acc, s) => acc + s.durationFrames, 0);
      const actualMs = framesToIntegerMs(linkedFrames, profile.fps);
      const ratioDiff = Math.abs(actualMs - seg.estimatedDurationMs) / seg.estimatedDurationMs;
      if (ratioDiff > consistencyTolerance) {
        diagnostics.push({
          severity: "warning",
          code: "SCENE_DURATION_MISMATCH",
          subjectId: seg.segmentId,
          message: `Segment '${seg.segmentId}' estimated ${seg.estimatedDurationMs}ms vs compiled ${actualMs}ms (${(ratioDiff * 100).toFixed(1)}% delta).`,
        });
      }
    }
  }

  // 8. Compile synchronized word & phrase captions onto [0, totalFrames)
  const captions: TimelineIRV1["captions"] = [];
  if (spec.captions.enabled && spec.captions.mode !== "off" && speechAlignment) {
    const maxWordsPerCue = Math.max(
      1,
      spec.captions.maxWordsPerLine * spec.captions.maxLinesPerCue
    );

    const findOwningSceneId = (frameMid: number): string | null => {
      for (const scn of scenes) {
        if (frameMid >= scn.startFrame && frameMid < scn.endFrame) {
          return scn.sceneId;
        }
      }
      return scenes[scenes.length - 1]?.sceneId ?? null;
    };

    const alignedWords = speechAlignment.words.filter(
      (w) =>
        w.timingProvenance !== "unaligned" &&
        w.startMs !== null &&
        w.endMs !== null &&
        w.startMs >= narrationWindowStartMs &&
        (narrationWindowEndMs === null || w.endMs <= narrationWindowEndMs + 50)
    );

    if (alignedWords.length > 0) {
      let wordBuf: Array<{
        wordIndex: number;
        text: string;
        normalized: string;
        startFrame: number;
        endFrame: number;
        confidence: number;
        source: "aligned" | "external";
        endMs: number;
        startMs: number;
      }> = [];
      let cueCounter = 0;

      const flushCue = () => {
        if (wordBuf.length === 0) return;
        const cueStart = wordBuf[0]!.startFrame;
        const cueEnd = Math.min(totalFrames, Math.max(cueStart + 1, wordBuf[wordBuf.length - 1]!.endFrame));
        if (cueStart >= totalFrames || cueEnd <= cueStart) {
          wordBuf = [];
          return;
        }

        cueCounter += 1;
        const midFrame = Math.floor((cueStart + cueEnd) / 2);
        captions.push({
          cueId: `cue_${String(cueCounter).padStart(3, "0")}`,
          sceneId: findOwningSceneId(midFrame),
          text: wordBuf.map((w) => w.text).join(" "),
          startFrame: cueStart,
          endFrame: cueEnd,
          words: wordBuf.map((w) => ({
            wordIndex: w.wordIndex,
            text: w.text,
            normalized: w.normalized,
            startFrame: w.startFrame,
            endFrame: Math.min(cueEnd, w.endFrame),
            confidence: w.confidence,
            source: w.source,
          })),
        });
        wordBuf = [];
      };

      for (let idx = 0; idx < alignedWords.length; idx++) {
        const w = alignedWords[idx]!;
        const relStartMs = Math.max(0, w.startMs! - narrationWindowStartMs);
        const relEndMs = Math.max(relStartMs + 1, w.endMs! - narrationWindowStartMs);
        const rawStartFrame = integerMsToFrames(relStartMs, profile.fps);
        const rawEndFrame = integerMsToFrames(relEndMs, profile.fps);

        if (rawStartFrame >= totalFrames) {
          break;
        }

        const startFrame = rawStartFrame;
        const endFrame = Math.min(totalFrames, Math.max(startFrame + 1, rawEndFrame));
        const wordNorm = w.normalizedWord || normalizeSpeechToken(w.displayWord);

        const prev = wordBuf[wordBuf.length - 1];
        const gapMs = prev ? relStartMs - prev.endMs : 0;
        const splitBefore =
          wordBuf.length >= maxWordsPerCue ||
          (prev && /[.!?।]$/.test(prev.text)) ||
          gapMs > 350;

        if (splitBefore) {
          flushCue();
        }

        wordBuf.push({
          wordIndex: idx,
          text: w.displayWord,
          normalized: wordNorm,
          startFrame,
          endFrame,
          confidence: w.confidence ?? 1.0,
          source: w.timingProvenance === "external_word" ? "external" : "aligned",
          startMs: relStartMs,
          endMs: relEndMs,
        });
      }
      flushCue();
    } else if (speechAlignment.quality.method === "external_cue_alignment") {
      // Cue-only external SRT/VTT: emit cue-level captions with zero fabricated word timestamps
      const externalCues = speechAlignment.phrases.filter(
        (p) =>
          p.timingProvenance === "external_cue" &&
          p.startMs !== null &&
          p.endMs !== null &&
          p.endMs > narrationWindowStartMs &&
          (narrationWindowEndMs === null || p.startMs < narrationWindowEndMs)
      );

      if (externalCues.length > 0 && spec.captions.mode === "word_highlight") {
        diagnostics.push({
          severity: "warning",
          code: "CUE_ONLY_CAPTIONS_COMPILED",
          message:
            "Captions requested word_highlight mode, but speech alignment is cue-only external timing; compiled cue-level captions without fabricating word timings.",
        });
      }

      let cueCounter = 0;
      for (const p of externalCues) {
        const windowLimitMs =
          narrationWindowEndMs !== null ? narrationWindowEndMs - narrationWindowStartMs : Number.MAX_SAFE_INTEGER;
        const relStartMs = Math.max(0, p.startMs! - narrationWindowStartMs);
        const relEndMs = Math.min(windowLimitMs, p.endMs! - narrationWindowStartMs);
        if (relEndMs <= relStartMs) continue;

        const cueStart = integerMsToFrames(relStartMs, profile.fps);
        if (cueStart >= totalFrames) continue;
        const cueEnd = Math.min(totalFrames, Math.max(cueStart + 1, integerMsToFrames(relEndMs, profile.fps)));
        if (cueEnd <= cueStart) continue;

        cueCounter += 1;
        const midFrame = Math.floor((cueStart + cueEnd) / 2);
        captions.push({
          cueId: `cue_${String(cueCounter).padStart(3, "0")}`,
          sceneId: findOwningSceneId(midFrame),
          text: p.text,
          startFrame: cueStart,
          endFrame: cueEnd,
          words: [],
        });
      }
    }
  }

  // 9. Compile sample-exact 48 kHz audio clips & cross-clock anchors
  const audioClips: TimelineIRV1["audioClips"] = [];

  if (narrationAudioAsset && narrationWindowDurationMs !== null && narrationWindowEndMs !== null) {
    const srcTrimStart = integerMsToAudioSamples(narrationWindowStartMs, AUDIO_SAMPLE_RATE_HZ);
    const srcTrimEnd = integerMsToAudioSamples(narrationWindowEndMs, AUDIO_SAMPLE_RATE_HZ);
    const clipDurationSamples = srcTrimEnd - srcTrimStart;

    // Allow tiny frame-rounding quantization delta (up to 1 frame of audio samples) cleanly
    const oneFrameSamples = framesToAudioSamples(1, profile.fps, AUDIO_SAMPLE_RATE_HZ);
    if (clipDurationSamples > totalSamples + oneFrameSamples) {
      return fail(
        makeCompileError(
          "ERR_AUDIO_TRIM_EXCEEDS_SOURCE",
          `Narration audio (${clipDurationSamples} samples) exceeds compiled video duration (${totalSamples} samples) beyond quantization tolerance.`
        )
      );
    }

    const timelineEndSample = Math.min(totalSamples, clipDurationSamples);
    audioClips.push({
      clipId: "clip_001_narration",
      track: "narration",
      engineAssetId: narrationAudioAsset.engineAssetId,
      assetSha256: narrationAudioAsset.sha256,
      timelineStartSample: 0,
      timelineEndSample,
      sourceTrimStartSample: srcTrimStart,
      sourceTrimEndSample: srcTrimStart + timelineEndSample,
      anchorFrame: 0,
      gainDb: 0,
      fadeInSamples: 0,
      fadeOutSamples: 0,
      provenanceSegmentIds: spec.segments.map((s) => s.segmentId).sort(),
    });
  }

  if (spec.audioMix.bgm) {
    const bgmSpec = spec.audioMix.bgm;
    const bgmAsset = assetLookup.get(bgmSpec.engineAssetId);
    if (!bgmAsset || bgmAsset.kind !== "audio") {
      return fail(
        makeCompileError(
          "ERR_ASSET_MISSING",
          `BGM audio asset '${bgmSpec.engineAssetId}' is missing or not audio.`
        )
      );
    }
    const bgmSourceSamples = bgmAsset.durationMs
      ? integerMsToAudioSamples(bgmAsset.durationMs, AUDIO_SAMPLE_RATE_HZ)
      : totalSamples;
    if (bgmSourceSamples < totalSamples) {
      diagnostics.push({
        severity: "warning",
        code: "BGM_SHORTER_THAN_TIMELINE",
        subjectId: bgmAsset.engineAssetId,
        message: `BGM duration (${bgmSourceSamples} samples) is shorter than timeline (${totalSamples} samples).`,
      });
    }
    const clipEndSample = Math.min(totalSamples, bgmSourceSamples);
    const fadeInSamples = integerMsToAudioSamples(bgmSpec.fadeInMs, AUDIO_SAMPLE_RATE_HZ);
    const fadeOutSamples = integerMsToAudioSamples(bgmSpec.fadeOutMs, AUDIO_SAMPLE_RATE_HZ);

    audioClips.push({
      clipId: "clip_002_bgm",
      track: "bgm",
      engineAssetId: bgmAsset.engineAssetId,
      assetSha256: bgmAsset.sha256,
      timelineStartSample: 0,
      timelineEndSample: clipEndSample,
      sourceTrimStartSample: 0,
      sourceTrimEndSample: clipEndSample,
      anchorFrame: 0,
      gainDb: bgmSpec.gainDb,
      fadeInSamples,
      fadeOutSamples,
      ...(bgmSpec.ducking.enabled && narrationAudioAsset
        ? {
            duckingTarget: {
              sidechainTrack: "narration" as const,
              duckGainDb: bgmSpec.ducking.duckGainDb,
              thresholdDb: bgmSpec.ducking.thresholdDb,
              attackMs: bgmSpec.ducking.attackMs,
              releaseMs: bgmSpec.ducking.releaseMs,
            },
          }
        : {}),
      provenanceSegmentIds: [],
    });
  }

  const samplesPerFrameExactNum = BigInt(AUDIO_SAMPLE_RATE_HZ) * BigInt(profile.fps.denominator);
  const samplesPerFrameExactDen = BigInt(profile.fps.numerator);

  for (let sIdx = 0; sIdx < spec.audioMix.sfx.length; sIdx++) {
    const sfx = spec.audioMix.sfx[sIdx]!;
    const sfxAsset = assetLookup.get(sfx.engineAssetId);
    if (!sfxAsset || sfxAsset.kind !== "audio" || !sfxAsset.durationMs) {
      return fail(
        makeCompileError(
          "ERR_ASSET_MISSING",
          `SFX audio asset '${sfx.engineAssetId}' is missing or lacks probed durationMs.`
        )
      );
    }

    let baseSample = 0;
    let provenanceSegIds: string[] = [];

    if (sfx.anchor.kind === "absolute_ms") {
      baseSample = integerMsToAudioSamples(sfx.anchor.timelineMs, AUDIO_SAMPLE_RATE_HZ);
    } else if (sfx.anchor.kind === "scene_start") {
      const targetDir = sfx.anchor.directiveId;
      const targetIdx = validatedDirectives.findIndex(
        (d) => d.directive.directiveId === targetDir
      );
      if (targetIdx < 0) {
        return fail(
          makeCompileError(
            "ERR_TIMELINE_COMPILATION_FAILED",
            `SFX '${sfx.id}' references unknown scene directive '${targetDir}'.`
          )
        );
      }
      const targetScene = scenes[targetIdx]!;
      baseSample =
        framesToAudioSamples(targetScene.startFrame, profile.fps, AUDIO_SAMPLE_RATE_HZ) +
        signedMsToAudioSamples(sfx.anchor.offsetMs, AUDIO_SAMPLE_RATE_HZ);
      provenanceSegIds = targetScene.sourceSegmentIds;
    } else {
      // word_match (supports both single tokens and contiguous multi-word phrases cleanly)
      const phraseTokens = sfx.anchor.phrase
        .normalize("NFC")
        .split(/\s+/u)
        .map((t) => normalizeSpeechToken(t))
        .filter(Boolean);

      const timedWords = (speechAlignment?.words ?? []).filter(
        (w) => w.startMs !== null && (w.normalizedWord || normalizeSpeechToken(w.displayWord))
      );

      let matchedStartMs: number | null = null;
      if (phraseTokens.length === 1) {
        const target = phraseTokens[0]!;
        const single = timedWords.find(
          (w) => (w.normalizedWord || normalizeSpeechToken(w.displayWord)) === target
        );
        matchedStartMs = single?.startMs ?? null;
      } else if (phraseTokens.length > 1) {
        for (let wIdx = 0; wIdx <= timedWords.length - phraseTokens.length; wIdx++) {
          let allMatch = true;
          for (let k = 0; k < phraseTokens.length; k++) {
            const wNorm =
              timedWords[wIdx + k]!.normalizedWord ||
              normalizeSpeechToken(timedWords[wIdx + k]!.displayWord);
            if (wNorm !== phraseTokens[k]) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            matchedStartMs = timedWords[wIdx]!.startMs!;
            break;
          }
        }
      }

      if (matchedStartMs === null) {
        diagnostics.push({
          severity: "warning",
          code: "MISSING_SFX_WORD_MATCH",
          subjectId: sfx.id,
          message: `SFX '${sfx.id}' could not find aligned word/phrase matching '${sfx.anchor.phrase}'; skipped.`,
        });
        continue;
      }

      const relMs = matchedStartMs - narrationWindowStartMs + sfx.anchor.offsetMs;
      if (relMs < 0) {
        return fail(
          makeCompileError(
            "ERR_FRAME_GAP_OR_OVERLAP",
            `SFX '${sfx.id}' word_match resolved to negative timeline offset (${relMs}ms).`
          )
        );
      }
      baseSample = integerMsToAudioSamples(relMs, AUDIO_SAMPLE_RATE_HZ);
    }

    if (baseSample < 0) {
      return fail(
        makeCompileError(
          "ERR_FRAME_GAP_OR_OVERLAP",
          `SFX '${sfx.id}' resolved to negative sample position (${baseSample}).`
        )
      );
    }

    const sfxDurationSamples = integerMsToAudioSamples(sfxAsset.durationMs, AUDIO_SAMPLE_RATE_HZ);
    const clipEndSample = Math.min(totalSamples, baseSample + sfxDurationSamples);
    if (baseSample >= totalSamples || clipEndSample <= baseSample) {
      return fail(
        makeCompileError(
          "ERR_FRAME_GAP_OR_OVERLAP",
          `SFX '${sfx.id}' starts at ${baseSample} samples outside timeline [0, ${totalSamples}).`
        )
      );
    }

    if ((BigInt(baseSample) * samplesPerFrameExactDen) % samplesPerFrameExactNum !== 0n) {
      diagnostics.push({
        severity: "warning",
        code: "SUBFRAME_AUDIO_OFFSET",
        subjectId: sfx.id,
        message: `SFX '${sfx.id}' preserves exact sample offset ${baseSample} (sub-frame boundary).`,
      });
    }

    const anchorFrame = audioSamplesToFrames(
      baseSample,
      profile.fps,
      AUDIO_SAMPLE_RATE_HZ,
      "nearest_half_up"
    );

    audioClips.push({
      clipId: `clip_sfx_${String(sIdx + 1).padStart(3, "0")}_${sfx.id}`,
      track: "sfx",
      engineAssetId: sfxAsset.engineAssetId,
      assetSha256: sfxAsset.sha256,
      timelineStartSample: baseSample,
      timelineEndSample: clipEndSample,
      sourceTrimStartSample: 0,
      sourceTrimEndSample: clipEndSample - baseSample,
      anchorFrame,
      gainDb: sfx.gainDb,
      fadeInSamples: 0,
      fadeOutSamples: 0,
      provenanceSegmentIds: provenanceSegIds,
    });
  }

  // Emit original_video audio clips for unmuted media-asset-showcase video scenes
  for (let i = 0; i < scenes.length; i++) {
    const scn = scenes[i]!;
    if (scn.sceneType !== "media-asset-showcase") continue;
    if (scn.props.muted !== false) continue;

    const vidMeta = assetLookup.get(String(scn.props.assetId));
    if (!vidMeta || vidMeta.kind !== "video") continue;

    if (vidMeta.hasAudio === false) {
      diagnostics.push({
        severity: "warning",
        code: "UNMUTED_VIDEO_HAS_NO_AUDIO_STREAM",
        subjectId: scn.sceneId,
        message: `Unmuted video asset '${vidMeta.engineAssetId}' in scene '${scn.sceneId}' has no audio stream; skipped original_video clip.`,
      });
      continue;
    }

    const hasAudioMetadata =
      vidMeta.hasAudio === true ||
      (vidMeta.sampleRateHz !== undefined && vidMeta.channels !== undefined);
    if (!hasAudioMetadata || !vidMeta.durationMs || vidMeta.durationMs <= 0) {
      return fail(
        makeCompileError(
          "ERR_MEDIA_CORRUPT_FFPROBE",
          `Unmuted video asset '${vidMeta.engineAssetId}' in scene '${scn.sceneId}' lacks audio metadata (hasAudio/sampleRateHz and positive durationMs) required to represent original_video audio in TimelineIRV1.`
        )
      );
    }

    const timelineStartSample = framesToAudioSamples(scn.startFrame, profile.fps, AUDIO_SAMPLE_RATE_HZ);
    const sceneEndSample = framesToAudioSamples(scn.endFrame, profile.fps, AUDIO_SAMPLE_RATE_HZ);
    const sourceSamples = integerMsToAudioSamples(vidMeta.durationMs, AUDIO_SAMPLE_RATE_HZ);
    const sceneSpanSamples = sceneEndSample - timelineStartSample;

    if (sourceSamples < sceneSpanSamples) {
      diagnostics.push({
        severity: "warning",
        code: "ORIGINAL_VIDEO_AUDIO_SHORTER_THAN_SCENE",
        subjectId: scn.sceneId,
        message: `Original video audio (${sourceSamples} samples) is shorter than scene '${scn.sceneId}' (${sceneSpanSamples} samples).`,
      });
    }

    const timelineEndSample = Math.min(totalSamples, sceneEndSample, timelineStartSample + sourceSamples);
    if (timelineEndSample > timelineStartSample) {
      audioClips.push({
        clipId: `clip_origvid_${String(i + 1).padStart(3, "0")}_${scn.sceneId}`,
        track: "original_video",
        engineAssetId: vidMeta.engineAssetId,
        assetSha256: vidMeta.sha256,
        timelineStartSample,
        timelineEndSample,
        sourceTrimStartSample: 0,
        sourceTrimEndSample: timelineEndSample - timelineStartSample,
        anchorFrame: scn.startFrame,
        gainDb: 0,
        fadeInSamples: 0,
        fadeOutSamples: 0,
        provenanceSegmentIds: scn.sourceSegmentIds,
      });
    }
  }

  // Warn on same-track SFX overlaps
  const sfxClips = audioClips.filter((c) => c.track === "sfx");
  for (let aIdx = 0; aIdx < sfxClips.length; aIdx++) {
    for (let bIdx = aIdx + 1; bIdx < sfxClips.length; bIdx++) {
      const a = sfxClips[aIdx]!;
      const b = sfxClips[bIdx]!;
      if (
        a.timelineStartSample < b.timelineEndSample &&
        b.timelineStartSample < a.timelineEndSample
      ) {
        diagnostics.push({
          severity: "warning",
          code: "AUDIO_OVERLAP_DETECTED",
          message: `SFX clips '${a.clipId}' and '${b.clipId}' overlap on the audio timeline.`,
        });
      }
    }
  }

  const effectiveBrandOverlay = input.brandOverlay ?? spec.stage5Processing?.brandOverlay ?? null;
  const effectiveCaptionExt = input.captionStyleExtended ?? spec.stage5Processing?.captionStyleExtended ?? null;
  const effectivePlatformTech = input.platformTechnicalSpec ?? null;
  const effectiveMotionPreset =
    input.motionPresetOverride ??
    spec.stage5Processing?.defaultMotionPreset ??
    (input.applyProfileDefaultMotionPreset ? profile.defaultMotionPreset : undefined);
  const resolvedTargetLufs =
    effectivePlatformTech?.targetIntegratedLufs ?? profile.targetIntegratedLufs;
  const resolvedMaxTruePeak = Math.min(
    0,
    effectivePlatformTech?.maxTruePeakDbtp ?? profile.targetTruePeakDbtp
  );
  const hasStage5TransformMeta = Boolean(
    input.stage5Transformations ||
      beatSnapStatus ||
      input.reframePlansByAssetId?.size ||
      speechAlignment?.transformProvenance
  );
  const combinedStage5Transforms: Record<string, SafeJsonValue> | undefined = hasStage5TransformMeta
    ? {
        ...(input.stage5Transformations ?? {}),
        ...(beatSnapStatus ? { beatSnapStatus, appliedBeatSnapsCount } : {}),
        ...(input.reframePlansByAssetId?.size
          ? { reframedAssetIds: [...input.reframePlansByAssetId.keys()].sort() }
          : {}),
        ...(speechAlignment?.transformProvenance
          ? { silenceTransform: speechAlignment.transformProvenance }
          : {}),
      }
    : undefined;

  // 10. Compute deterministic canonical compilation identity covering EVERY material dependency
  const { sha256: inputContentHash } = computeDeterministicInputHash({
    spec: {
      ...spec,
      segments: sortedSegments,
    },
    speechAlignment: speechAlignment
      ? {
          schemaVersion: speechAlignment.schemaVersion,
          audioAssetSha256: speechAlignment.audioAssetSha256,
          audioDurationMs: speechAlignment.audioDurationMs,
          alignmentInputHash: speechAlignment.alignmentInputHash ?? null,
          scriptHash: speechAlignment.scriptHash,
          transformProvenance: speechAlignment.transformProvenance ?? null,
          words: speechAlignment.words,
          phrases: speechAlignment.phrases,
        }
      : null,
    compilerVersion: JSON.stringify({
      compilerVersion,
      styleHash: resolvedStyle.styleHash,
      transitionOverlapPolicy,
      speechAlignmentId: input.speechAlignmentId ?? null,
      resolvedProfile: {
        id: profile.id,
        width: profile.width,
        height: profile.height,
        fps: profile.fps,
        targetIntegratedLufs: resolvedTargetLufs,
        targetTruePeakDbtp: resolvedMaxTruePeak,
        defaultCaptionPlacement: profile.defaultCaptionPlacement ?? null,
        defaultMotionPreset: effectiveMotionPreset ?? profile.defaultMotionPreset ?? null,
        requireCta: Boolean(profile.requireCta),
      },
      brandOverlay: effectiveBrandOverlay,
      captionStyleExtended: effectiveCaptionExt,
      platformTechnicalSpec: effectivePlatformTech,
      beatAnalysisSha: input.beatAnalysis
        ? sha256Canonical(input.beatAnalysis).sha256
        : null,
      reframePlanSha:
        input.reframePlansByAssetId && input.reframePlansByAssetId.size > 0
          ? sha256Canonical(
              [...input.reframePlansByAssetId.entries()].sort((a, b) =>
                a[0].localeCompare(b[0])
              )
            ).sha256
          : null,
    }),
  });

  const draftIr: TimelineIRV1 = {
    irVersion: "timeline-ir.v1",
    compilerVersion,
    determinism: {
      inputContentHash,
      irHash: "",
      roundingPolicy: "cumulative_boundary",
      transitionOverlapPolicy,
    },
    video: {
      width: profile.width,
      height: profile.height,
      fps: profile.fps,
      totalFrames,
      expectedDurationRational,
      stylePackId: resolvedStyle.baseStylePackId,
      styleHash: resolvedStyle.styleHash,
      backgroundColor: resolvedStyle.resolved.colors.background,
      productionProfileId: profile.id,
      ...(effectiveMotionPreset ? { defaultMotionPreset: effectiveMotionPreset } : {}),
      ...(effectiveBrandOverlay ? { brandOverlay: effectiveBrandOverlay } : {}),
      ...(effectiveCaptionExt ? { captionStyleExtended: effectiveCaptionExt } : {}),
      ...(effectivePlatformTech ? { platformTechnicalSpec: effectivePlatformTech } : {}),
    },
    audio: {
      sampleRateHz: AUDIO_SAMPLE_RATE_HZ,
      channels: profile.audioChannels,
      totalSamples,
      targetIntegratedLufs: resolvedTargetLufs,
      targetTruePeakDbtp: resolvedMaxTruePeak,
    },
    scenes,
    captions,
    audioClips,
    provenance: {
      projectId: spec.projectId,
      runMode: spec.runMode,
      contentItemId: spec.origin.contentItemId ?? null,
      scriptVersionId: spec.origin.scriptVersionId ?? null,
      productionPlanId: spec.origin.productionPlanId ?? null,
      segmentToSceneMap,
      sceneToSegmentMap,
      ...(input.speechAlignmentId !== undefined
        ? { speechAlignmentId: input.speechAlignmentId }
        : {}),
      ...(combinedStage5Transforms
        ? { stage5Transformations: SafeMetadataRecordSchema.parse(combinedStage5Transforms) }
        : {}),
    },
    diagnostics,
  };

  const { sha256: irHash } = hashTimelineIrPayload(draftIr);
  const finalizedIr = TimelineIRV1Schema.parse({
    ...draftIr,
    determinism: {
      ...draftIr.determinism,
      irHash,
    },
  });

  const finalCanonical = hashTimelineIrPayload(finalizedIr).canonicalJson;

  return {
    ok: true,
    ir: finalizedIr,
    canonicalJson: finalCanonical,
    irHash,
    inputContentHash,
    resolvedStyle,
    diagnostics,
  };
}

/**
 * Resolves & persists immutable style snapshot, compiles `TimelineIRV1`, and stores
 * the compiled timeline with full provenance links in SQLite.
 */
export function compileAndPersistTimeline(input: {
  db?: SqliteDb;
  styleRepo: StyleRepository;
  timelineRepo: TimelineRepository;
  projectId: string;
  specSnapshotId: string;
  speechAlignmentId?: string | null;
  compileInput: Omit<CompileTimelineInput, "resolvedStyleSnapshot">;
}): {
  result: CompileTimelineSuccess;
  persistedTimeline: TimelineRecord;
  styleSnapshotId: string;
} {
  const profile = resolveProductionProfile(
    input.compileInput.spec.output.productionProfileId,
    input.compileInput.customProfiles
  );

  // Pure style resolution and timeline compilation happen BEFORE any database write
  const { basePack, snapshot } = resolveStylePack({
    stylePackId: input.compileInput.spec.output.stylePackId,
    overrides: input.compileInput.styleOverrides,
    customPacks: input.compileInput.customStylePacks,
    expectedComposition: { width: profile.width, height: profile.height },
  });

  const compiled = compileProjectTimeline({
    ...input.compileInput,
    ...(input.speechAlignmentId !== undefined && input.compileInput.speechAlignmentId === undefined
      ? { speechAlignmentId: input.speechAlignmentId }
      : {}),
    resolvedStyleSnapshot: snapshot,
  });

  if (!compiled.ok) {
    throw compiled.errors[0]!;
  }

  // Persist style snapshot and timeline atomically so failed DB writes never orphan style_snapshots
  const db = input.db ?? input.styleRepo.getConnection();
  return withTransaction(db, () => {
    const persisted = input.styleRepo.saveOrGetStyleSnapshot({
      basePack,
      snapshot,
    });

    const persistedTimeline = input.timelineRepo.saveTimeline({
      projectId: input.projectId,
      specSnapshotId: input.specSnapshotId,
      speechAlignmentId: input.speechAlignmentId ?? null,
      styleSnapshotId: persisted.id,
      styleHash: persisted.styleHash,
      ir: compiled.ir,
    });

    return {
      result: compiled,
      persistedTimeline,
      styleSnapshotId: persisted.id,
    };
  });
}
