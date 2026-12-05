import { existsSync } from "node:fs";
import {
  SpeechGenerationRequestSchema,
  SpeechGenerationResultSchema,
  type EngineLanguage,
  type RecognizedSpeechSegment,
  type RecognizedSpeechWord,
  type SpeechGenerationRequest,
  type SpeechGenerationResult,
  type SpeechProviderCapabilities,
} from "../contracts/index.js";
import { EngineError } from "../core/errors.js";

/**
 * Provider-independent speech generation interface (Stage 2).
 *
 * Distinct from speech recognition/alignment so human recordings, local TTS, or
 * authorized voice-clone generators remain decoupled from alignment and rendering.
 * External provider implementations belong outside Stage 2 core contracts.
 */
export interface SpeechGenerationProvider {
  readonly providerId: string;
  generate(request: SpeechGenerationRequest): Promise<SpeechGenerationResult>;
}

/**
 * Deterministic in-process SpeechGenerationProvider for testing and injected local synthesis
 * without coupling core engine logic to any commercial TTS provider.
 */
export class InjectedSpeechGenerationProvider implements SpeechGenerationProvider {
  readonly providerId: string;

  constructor(
    private readonly handler:
      | ((request: SpeechGenerationRequest) => Promise<SpeechGenerationResult> | SpeechGenerationResult)
      | SpeechGenerationResult,
    providerId = "injected-speech-generator"
  ) {
    this.providerId = providerId;
  }

  async generate(request: SpeechGenerationRequest): Promise<SpeechGenerationResult> {
    const parsedReq = SpeechGenerationRequestSchema.safeParse(request);
    if (!parsedReq.success) {
      throw new EngineError({
        code: "ERR_SCHEMA_INVALID",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `Invalid SpeechGenerationRequest: ${parsedReq.error.message}`,
      });
    }

    const rawRes =
      typeof this.handler === "function" ? await this.handler(parsedReq.data) : this.handler;
    const parsedRes = SpeechGenerationResultSchema.safeParse(rawRes);
    if (!parsedRes.success) {
      throw new EngineError({
        code: "ERR_SPEECH_WORKER_FAILED",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `SpeechGenerationProvider '${this.providerId}' returned invalid SpeechGenerationResult: ${parsedRes.error.message}`,
      });
    }

    if (!existsSync(parsedRes.data.audioPath)) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "speech",
        stage: "speech_alignment",
        retryable: false,
        message: `Generated audio file '${parsedRes.data.audioPath}' does not exist on disk.`,
      });
    }

    return parsedRes.data;
  }
}

export interface SpeechRecognitionInput {
  audioPath: string;
  audioDurationMs: number;
  language: EngineLanguage;
  referenceText?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}

export interface SpeechRecognitionOutput {
  providerId: string;
  providerKind: SpeechProviderCapabilities["providerKind"];
  modelId: string | null;
  computeType: string | null;
  capabilities: SpeechProviderCapabilities;
  detectedLanguage: string | null;
  text: string;
  segments: RecognizedSpeechSegment[];
  words: RecognizedSpeechWord[];
  timingSourceHash?: string | null;
  generationSource?: {
    generationProviderId: string;
    speakerType: SpeechGenerationRequest["speakerType"];
    voiceId: string | null;
  };
  metadata?: Record<string, unknown>;
}

/**
 * Provider-independent speech recognition / timing extraction interface (Stage 2).
 */
export interface SpeechRecognitionProvider {
  readonly capabilities: SpeechProviderCapabilities;
  getCacheIdentity?(): Record<string, unknown>;
  recognize(input: SpeechRecognitionInput): Promise<SpeechRecognitionOutput>;
}

/**
 * Deterministic in-process provider for pre-captured ASR results, fixtures, and
 * isolated unit testing without external Python or network execution.
 */
export class InjectedSpeechProvider implements SpeechRecognitionProvider {
  readonly capabilities: SpeechProviderCapabilities;

  constructor(
    private readonly handler:
      | ((
          input: SpeechRecognitionInput
        ) =>
          | Promise<Omit<SpeechRecognitionOutput, "capabilities" | "providerId" | "providerKind">>
          | Omit<SpeechRecognitionOutput, "capabilities" | "providerId" | "providerKind">)
      | Omit<SpeechRecognitionOutput, "capabilities" | "providerId" | "providerKind">,
    capabilities?: Partial<SpeechProviderCapabilities>
  ) {
    this.capabilities = {
      providerId: capabilities?.providerId ?? "injected-speech-provider",
      providerKind: capabilities?.providerKind ?? "injected_mock",
      wordTimestamps: capabilities?.wordTimestamps ?? true,
      segmentTimestamps: capabilities?.segmentTimestamps ?? true,
      confidenceScores: capabilities?.confidenceScores ?? true,
      languageDetection: capabilities?.languageDetection ?? true,
      supportedLanguages: capabilities?.supportedLanguages ?? ["en", "hi", "hinglish"],
    };
  }

  getCacheIdentity(): Record<string, unknown> {
    if (typeof this.handler === "function") {
      return { kind: "injected_fn", providerId: this.capabilities.providerId };
    }
    return {
      kind: "injected_static",
      providerId: this.capabilities.providerId,
      modelId: this.handler.modelId,
      computeType: this.handler.computeType,
      text: this.handler.text,
      words: this.handler.words,
      segments: this.handler.segments,
    };
  }

  async recognize(input: SpeechRecognitionInput): Promise<SpeechRecognitionOutput> {
    const out =
      typeof this.handler === "function" ? await this.handler(input) : this.handler;
    return {
      providerId: this.capabilities.providerId,
      providerKind: this.capabilities.providerKind,
      capabilities: this.capabilities,
      ...out,
    };
  }
}
