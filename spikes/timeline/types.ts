export interface RationalFps {
  numerator: number;
  denominator: number;
}

export interface MockAssetSpec {
  id: string;
  kind: "audio" | "video" | "image" | "font";
  relativePath: string;
  sha256: string;
  durationMs?: number;
  sampleRate?: number;
}

export interface MockScriptSection {
  id: string;
  order: number;
  role: string;
  text: string;
}

export interface MockProductionSegment {
  id: string;
  order: number;
  mode: string;
  purpose: string;
  scriptSectionId: string;
  estimatedDurationMs: number;
  visualDirection: string;
}

export interface MockSceneBlueprint {
  id: string;
  order: number;
  sceneType: string;
  sourceSegmentIds: string[];
  sourceScriptSectionIds: string[];
  durationMs: number;
  params: Record<string, unknown>;
}

export interface MockWordTiming {
  start: number;
  end: number;
  word: string;
  confidence?: number;
}

export interface MockAudioClip {
  id: string;
  assetId: string;
  role: "vo" | "music" | "sfx";
  startMs: number;
  trimStartMs: number;
  durationMs: number;
  volume: number;
  fadeInMs: number;
  fadeOutMs: number;
  muted: boolean;
  ducking?: {
    enabled: boolean;
    duckVolume: number;
    normalVolume: number;
  };
}

export interface MockProductionSpecV1Spike {
  specId: string;
  specVersion: "0.1.0-spike";
  title: string;
  outputProfile: {
    width: number;
    height: number;
    fps: RationalFps;
    audioSampleRate: number;
  };
  timingOrigin: "synthetic_mock_fixture" | "external_timing" | "asr_word_timings";
  language: string;
  glossary: string[];
  assets: MockAssetSpec[];
  scriptSections: MockScriptSection[];
  segments: MockProductionSegment[];
  sceneBlueprints: MockSceneBlueprint[];
  syntheticWordTimings: MockWordTiming[];
  audioClips: MockAudioClip[];
}

export type FrameRoundingPolicy = "nearest_half_up" | "ceil" | "floor";

export interface CompilerOptions {
  roundingPolicy?: FrameRoundingPolicy;
  maxCaptionWordsPerCue?: number;
  durationConsistencyToleranceRatio?: number;
}

export interface TimelineDiagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  entityId?: string;
}

export interface CompiledSceneIR {
  sceneId: string;
  blueprintId: string;
  order: number;
  sceneType: string;
  /** Half-open frame interval [startFrame, endFrame) */
  startFrame: number;
  endFrame: number;
  durationFrames: number;
  sourceSegmentIds: string[];
  sourceScriptSectionIds: string[];
  params: Record<string, unknown>;
}

export interface CompiledCaptionIR {
  captionId: string;
  order: number;
  text: string;
  /** Sample-accurate timing at outputProfile.audioSampleRate */
  startSample: number;
  endSample: number;
  sceneId: string | null;
  sourceSegmentIds: string[];
  sourceScriptSectionIds: string[];
  meanConfidence: number | null;
}

export interface CompiledAudioClipIR {
  clipId: string;
  sourceClipId: string;
  assetId: string;
  role: "vo" | "music" | "sfx";
  /** Sample-accurate offsets and trims at outputProfile.audioSampleRate */
  startSample: number;
  endSample: number;
  durationSamples: number;
  trimStartSample: number;
  fadeInSamples: number;
  fadeOutSamples: number;
  volume: number;
  muted: boolean;
  ducking: {
    enabled: boolean;
    duckVolume: number;
    normalVolume: number;
  } | null;
}

export interface TimelineIRV1Spike {
  schemaVersion: "timeline-ir-v1-spike";
  compilerVersion: "0.6.0-spike";
  roundingPolicy: FrameRoundingPolicy;
  outputProfile: {
    width: number;
    height: number;
    fps: RationalFps;
    totalFrames: number;
    audioSampleRate: number;
    totalAudioSamples: number;
  };
  provenance: {
    specId: string;
    specVersion: string;
    inputContentHash: string;
    timingOrigin: string;
    language: string;
    segmentToSceneMap: Record<string, string[]>;
    sceneToSegmentMap: Record<string, string[]>;
  };
  assets: MockAssetSpec[];
  scenes: CompiledSceneIR[];
  captions: CompiledCaptionIR[];
  audioClips: CompiledAudioClipIR[];
  diagnostics: TimelineDiagnostic[];
}

export interface CompilationOutcome {
  ok: boolean;
  ir: TimelineIRV1Spike | null;
  canonicalJson: string | null;
  irHash: string | null;
  diagnostics: TimelineDiagnostic[];
}
