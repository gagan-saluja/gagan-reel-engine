import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SpeechGenerationRequestSchema,
  SpeechGenerationResultSchema,
  type EngineLanguage,
  type SpeechAlignmentV1,
  type SpeechGenerationRequest,
  type SpeechGenerationResult,
} from "../contracts/index.js";
import { ingestLocalAsset, type AssetIngestResult, type InspectMediaOptions } from "../assets/index.js";
import { EngineError } from "../core/errors.js";
import { sha256Canonical } from "../core/hashing.js";
import type { AssetRepository } from "../db/repositories/asset-repo.js";
import type { SpeechAlignmentRecord, TimelineRepository } from "../db/repositories/timeline-repo.js";
import { alignAndPersistNarrationAsset, type ScriptSectionInput } from "./aligner.js";
import type { SpeechGenerationProvider, SpeechRecognitionOutput, SpeechRecognitionProvider } from "./provider.js";

/**
 * Wraps precomputed word timestamps returned by a `SpeechGenerationProvider` as a
 * `SpeechRecognitionProvider` while preserving generation provenance cleanly.
 */
export class GeneratedPrecomputedTimingProvider implements SpeechRecognitionProvider {
  readonly capabilities: SpeechRecognitionOutput["capabilities"];

  constructor(
    private readonly generationResult: SpeechGenerationResult,
    private readonly generationRequest: SpeechGenerationRequest
  ) {
    this.capabilities = {
      providerId: `generated-precomputed:${generationResult.providerId}${
        generationResult.modelId ? `:${generationResult.modelId}` : ""
      }`,
      providerKind: "generated_precomputed",
      wordTimestamps: true,
      segmentTimestamps: true,
      confidenceScores: true,
      languageDetection: false,
      supportedLanguages: [generationRequest.language],
    };
  }

  getCacheIdentity(): Record<string, unknown> {
    return {
      generationProviderId: this.generationResult.providerId,
      modelId: this.generationResult.modelId ?? null,
      speakerType: this.generationRequest.speakerType,
      voiceId: this.generationRequest.voiceId ?? null,
      precomputedWordsHash: sha256Canonical(this.generationResult.precomputedWords ?? []).sha256,
    };
  }

  async recognize(): Promise<SpeechRecognitionOutput> {
    const words = this.generationResult.precomputedWords ?? [];
    if (words.length === 0) {
      throw new EngineError({
        code: "ERR_SPEECH_ALIGNMENT_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: "GeneratedPrecomputedTimingProvider requires non-empty precomputedWords.",
      });
    }
    const text = words.map((w) => w.text).join(" ");
    const first = words[0]!;
    const last = words[words.length - 1]!;
    return {
      providerId: this.capabilities.providerId,
      providerKind: this.capabilities.providerKind,
      modelId: this.generationResult.modelId ?? null,
      computeType: null,
      capabilities: this.capabilities,
      detectedLanguage: this.generationRequest.language,
      text,
      segments: [{ text, startSec: first.startSec, endSec: last.endSec }],
      words,
      generationSource: {
        generationProviderId: this.generationResult.providerId,
        speakerType: this.generationRequest.speakerType,
        voiceId: this.generationRequest.voiceId ?? null,
      },
    };
  }
}

export interface GenerateAndPersistNarrationInput {
  assetRepo: AssetRepository;
  timelineRepo: TimelineRepository;
  dataDir?: string;
  generator: SpeechGenerationProvider;
  speakerType: SpeechGenerationRequest["speakerType"];
  voiceId?: string;
  speedRatio?: number;
  language: EngineLanguage;
  scriptSections: readonly ScriptSectionInput[];
  outputPath?: string;
  fallbackRecognizer?: SpeechRecognitionProvider;
  durationToleranceMs?: number;
  glossary?: readonly string[];
  pauseThresholdMs?: number;
  lowConfidenceThreshold?: number;
  lowMeanConfidenceThreshold?: number;
  useCache?: boolean;
  ffprobeOptions?: InspectMediaOptions;
}

export interface GenerateAndPersistNarrationResult {
  generationResult: SpeechGenerationResult;
  ingested: AssetIngestResult;
  alignmentRecord: SpeechAlignmentRecord;
  alignment: SpeechAlignmentV1;
  timingSource: "precomputed_words" | "fallback_recognizer";
  cacheHit: boolean;
}

/**
 * Provider-independent generated-narration orchestration (Stage 2):
 *   1. Invokes injected/external `SpeechGenerationProvider`
 *   2. Validates output file + ingests into content-addressed managed storage (without
 *      leaking mutable provider metadata into SHA-256 asset identity)
 *   3. Validates duration agreement against FFprobe asset durationMs
 *   4. Routes valid `precomputedWords` or explicit `fallbackRecognizer` through DP alignment
 *      and persists `SpeechAlignmentV1` with generation provenance.
 */
export async function generateAndPersistNarration(
  input: GenerateAndPersistNarrationInput
): Promise<GenerateAndPersistNarrationResult> {
  const fullText = input.scriptSections.map((s) => s.text.trim()).filter(Boolean).join(" ");
  if (!fullText) {
    throw new EngineError({
      code: "ERR_EMPTY_NARRATION_FOR_REQUIRED_MODE",
      category: "speech",
      stage: "speech_alignment",
      retryable: false,
      message: "Generated narration requires non-empty scriptSections text.",
    });
  }

  const manageTemp = !input.outputPath;
  const stagingDir = manageTemp ? mkdtempSync(join(tmpdir(), "reel-tts-gen-")) : null;
  const outputPath = input.outputPath ?? join(stagingDir!, `generated-${randomUUID()}.wav`);

  try {
    const req = SpeechGenerationRequestSchema.parse({
      text: fullText,
      language: input.language,
      speakerType: input.speakerType,
      ...(input.voiceId !== undefined ? { voiceId: input.voiceId } : {}),
      speedRatio: input.speedRatio ?? 1.0,
      outputPath,
    });

    let rawResult: SpeechGenerationResult;
    try {
      rawResult = await input.generator.generate(req);
    } catch (err) {
      if (err instanceof EngineError) throw err;
      throw new EngineError(
        {
          code: "ERR_SPEECH_WORKER_FAILED",
          category: "speech",
          stage: "speech_alignment",
          retryable: true,
          message: `Speech generation provider '${input.generator.providerId}' failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        },
        { cause: err }
      );
    }

    const genResParsed = SpeechGenerationResultSchema.safeParse(rawResult);
    if (!genResParsed.success) {
      throw new EngineError({
        code: "ERR_SPEECH_WORKER_FAILED",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `Generated speech result failed schema validation: ${genResParsed.error.message}`,
      });
    }
    const generationResult = genResParsed.data;

    // Ingest generated audio via Stage 1.4 asset pipeline (pure content-addressed storage)
    const ingested = await ingestLocalAsset(input.assetRepo, {
      dataDir: input.dataDir,
      sourcePath: generationResult.audioPath,
      expectedMediaKind: "audio",
      ffprobeOptions: input.ffprobeOptions,
    });

    const probedDurationMs = ingested.asset.durationMs;
    if (probedDurationMs === null || probedDurationMs <= 0) {
      throw new EngineError({
        code: "ERR_MEDIA_CORRUPT_FFPROBE",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `Generated audio asset '${ingested.asset.id}' lacks positive FFprobe durationMs.`,
      });
    }

    const durTolMs = input.durationToleranceMs ?? 250;
    if (Math.abs(probedDurationMs - generationResult.durationMs) > durTolMs) {
      throw new EngineError({
        code: "ERR_SPEECH_ALIGNMENT_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `Generated audio metadata durationMs (${generationResult.durationMs}ms) diverges from FFprobe asset duration (${probedDurationMs}ms) beyond ${durTolMs}ms tolerance.`,
        details: {
          reportedDurationMs: generationResult.durationMs,
          probedDurationMs,
          toleranceMs: durTolMs,
        },
      });
    }

    const hasPrecomputedWords =
      Array.isArray(generationResult.precomputedWords) &&
      generationResult.precomputedWords.length > 0;

    let provider: SpeechRecognitionProvider;
    let timingSource: "precomputed_words" | "fallback_recognizer";

    if (hasPrecomputedWords) {
      provider = new GeneratedPrecomputedTimingProvider(generationResult, req);
      timingSource = "precomputed_words";
    } else if (input.fallbackRecognizer) {
      const inner = input.fallbackRecognizer;
      provider = {
        capabilities: inner.capabilities,
        getCacheIdentity: () => ({
          inner: inner.getCacheIdentity?.() ?? { providerId: inner.capabilities.providerId },
          generationProviderId: generationResult.providerId,
          speakerType: req.speakerType,
          voiceId: req.voiceId ?? null,
        }),
        recognize: async (recInput) => {
          const recOut = await inner.recognize(recInput);
          return {
            ...recOut,
            generationSource: {
              generationProviderId: generationResult.providerId,
              speakerType: req.speakerType,
              voiceId: req.voiceId ?? null,
            },
          };
        },
      };
      timingSource = "fallback_recognizer";
    } else {
      throw new EngineError({
        code: "ERR_SPEECH_WORKER_FAILED",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `Speech generation provider '${generationResult.providerId}' omitted precomputedWords and no fallbackRecognizer was provided.`,
      });
    }

    const aligned = await alignAndPersistNarrationAsset({
      assetRepo: input.assetRepo,
      timelineRepo: input.timelineRepo,
      dataDir: input.dataDir,
      audioAssetId: ingested.asset.id,
      language: input.language,
      scriptSections: input.scriptSections,
      provider,
      glossary: input.glossary,
      pauseThresholdMs: input.pauseThresholdMs,
      lowConfidenceThreshold: input.lowConfidenceThreshold,
      lowMeanConfidenceThreshold: input.lowMeanConfidenceThreshold,
      useCache: input.useCache,
    });

    return {
      generationResult,
      ingested,
      alignmentRecord: aligned.record,
      alignment: aligned.alignment,
      timingSource,
      cacheHit: aligned.cacheHit,
    };
  } finally {
    if (stagingDir) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort staging dir cleanup
      }
    }
  }
}
