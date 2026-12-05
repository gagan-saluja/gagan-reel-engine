import assert from "node:assert/strict";
import test from "node:test";
import {
  CreatorHandoffV1Schema,
  EngineProjectSpecV1Schema,
  RenderReceiptV1Schema,
  TimelineIRV1Schema,
  inspectHandoffApprovalBoundary,
  type CreatorHandoffV1,
  type EngineProjectSpecV1,
  type RenderReceiptV1,
  type TimelineIRV1,
} from "../../src/contracts/index.js";

const SAMPLE_SHA = "a".repeat(64);
const SAMPLE_SHA_2 = "b".repeat(64);
const SAMPLE_SHA_3 = "c".repeat(64);

function makeValidHandoff(overrides: Partial<CreatorHandoffV1> = {}): CreatorHandoffV1 {
  return {
    contractVersion: "creator-handoff.v1",
    handoffId: "hoff-001",
    exportedAt: "2026-12-06T00:00:00Z",
    sourceSystem: {
      app: "gagan-creator-os",
      appVersion: "0.5.0",
      schemaVersion: "creator-os-stage6-exporter.1.0",
    },
    approvalGate: {
      mode: "approved_production",
      approvalRecordId: "appr-001",
      reviewCycleId: "rc-001",
      decision: "approved",
      approvedAt: "2026-12-05T23:55:00Z",
      materialFingerprint: "fp-sha256-placeholder",
      snapshotHashes: { script: SAMPLE_SHA },
      attestation: {
        attestationVersion: "approval-attestation.v1",
        issuer: "gagan-creator-os:local",
        issuedAt: "2026-12-05T23:56:00Z",
        approvalRecordId: "appr-001",
        reviewCycleId: "rc-001",
        decision: "approved",
        approvedAt: "2026-12-05T23:55:00Z",
        boundRefs: {
          contentItemId: "ci-001",
          scriptVersionId: "sv-001",
          productionPlanId: "pp-001",
          materialFingerprint: "fp-sha256-placeholder",
          snapshotHashes: { script: SAMPLE_SHA },
        },
      },
    },
    contentItem: {
      id: "ci-001",
      title: "AI Workflow Explained",
      topic: "Local-first video production",
      pillarCategory: "Engineering",
      contentFormat: "reel",
      targetPlatforms: ["Instagram", "YouTube"],
      language: "en",
      targetDurationSec: 20,
      workflowMode: "infographic_vo",
    },
    creativeIntent: {
      briefId: "br-001",
      creativeDirectionNotes: "Clean high-contrast dark infographic",
      styleProfile: {
        id: "sp-001",
        name: "Creator Dark Tech",
        profileKind: "user_original",
        visualLanguage: { theme: "dark", accent: "#38BDF8" },
        editingCharacteristics: { pace: "tight" },
        captionStyle: "bold_word_highlight",
        onScreenTextPreferences: "short phrases",
        musicSoundPreferences: "subtle synth bed",
        overrides: null,
      },
      formatTemplate: {
        id: "ft-001",
        name: "Vertical Infographic 9:16",
        structureHint: "hook -> 3 steps -> cta",
        overrides: null,
      },
    },
    script: {
      draftId: "sd-001",
      versionId: "sv-001",
      versionNumber: 2,
      selectedHook: "Stop fixing broken captions by hand.",
      selectedEnding: "Build deterministic timelines instead.",
      ctaText: "Follow for more architecture breakdowns.",
      estimatedDurationSec: 18.5,
      tone: "crisp",
      fullScriptText: "Stop fixing broken captions by hand. Build deterministic timelines instead.",
      sections: [
        {
          id: "sec-01",
          sectionOrder: 0,
          sectionKey: "hook",
          sectionType: "hook",
          heading: "Hook",
          contentText: "Stop fixing broken captions by hand.",
          visualCue: "Kinetic title card",
          durationEstimateSec: 3.5,
        },
      ],
    },
    productionPlan: {
      id: "pp-001",
      versionNumber: 1,
      title: "v1 Infographic Plan",
      linkedScriptVersionId: "sv-001",
      segments: [
        {
          id: "seg-01",
          segmentOrder: 0,
          title: "Opening Hook",
          segmentMode: "voice_over",
          purpose: "Grab attention",
          durationEstimateSec: 3.5,
          scriptSectionKey: "hook",
          narrationDialogue: "Stop fixing broken captions by hand.",
          visualDirection: "Dark slate card with cyan accent",
          onScreenText: "BROKEN CAPTIONS?",
          productionNotes: null,
          assetLinks: [{ assetId: "asset-vo", roleKind: "required_asset" }],
        },
      ],
    },
    narrationInput: {
      sourceMode: "supplied_audio",
      audioAssetId: "asset-vo",
      externalTimingAssetId: null,
      speakerType: "human",
      declaredLanguage: "en",
    },
    audioPreferences: {
      bgmAssetId: null,
      sfxAssets: [],
      captionsEnabled: true,
    },
    assets: [
      {
        assetId: "asset-vo",
        title: "Narration Master",
        assetKind: "voiceover_audio",
        storageKind: "local_file",
        renderEligibility: "renderable",
        bundleRelativePath: "assets/vo.wav",
        originalFilename: "vo.wav",
        mimeType: "audio/wav",
        fileSizeBytes: 102400,
        sha256: SAMPLE_SHA,
        externalUrl: null,
        inlineText: null,
      },
      {
        assetId: "asset-ref-link",
        title: "Reference Article",
        assetKind: "research_reference",
        storageKind: "external_url",
        renderEligibility: "editorial_reference_only",
        bundleRelativePath: null,
        originalFilename: null,
        mimeType: null,
        fileSizeBytes: null,
        sha256: null,
        externalUrl: "https://example.com/reference",
        inlineText: null,
      },
    ],
    requestedOutput: {
      productionProfileId: "reel-vertical-1080x1920-30fps",
    },
    ...overrides,
  };
}

function makeValidStandaloneSpec(): EngineProjectSpecV1 {
  return {
    schemaVersion: "engine-project-spec.v1",
    projectId: "proj-standalone-001",
    runMode: "draft_preview",
    origin: {
      kind: "standalone_spec",
      attestationStatus: "standalone_local",
    },
    output: {
      productionProfileId: "reel-vertical-1080x1920-30fps",
      stylePackId: "clean-tech-dark",
      language: "en",
    },
    resolvedAssets: {
      "asset-vo": {
        engineAssetId: "eng-vo-1",
        sha256: SAMPLE_SHA,
        kind: "audio",
        mimeType: "audio/wav",
        durationMs: 10000,
        sampleRateHz: 48000,
        channels: 2,
      },
    },
    narration: {
      mode: "audio_with_asr",
      audioAssetId: "eng-vo-1",
      externalTimingAssetId: null,
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections: [{ sectionKey: "hook", sectionType: "hook", text: "Hello world." }],
    },
    segments: [
      {
        segmentId: "seg-01",
        order: 0,
        mode: "voice_over",
        scriptSectionKey: "hook",
        narrationText: "Hello world.",
        visualDirection: "Title card",
        onScreenText: "HELLO WORLD",
        estimatedDurationMs: 3000,
        assetRefs: [{ engineAssetId: "eng-vo-1", role: "narration" }],
      },
    ],
    sceneDirectives: [
      {
        directiveId: "dir-01",
        sourceSegmentIds: ["seg-01"],
        sceneType: "hook-kinetic-title",
        timingAnchor: { kind: "explicit_ms", durationMs: 3000 },
        transitionAfter: null,
        props: { headline: "Hello World", metric: "< 50 ms" },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
    captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
  };
}

function makeValidTimelineIr(): TimelineIRV1 {
  return {
    irVersion: "timeline-ir.v1",
    compilerVersion: "1.0.0",
    determinism: {
      inputContentHash: SAMPLE_SHA,
      irHash: SAMPLE_SHA_2,
      roundingPolicy: "cumulative_boundary",
      transitionOverlapPolicy: "non_overlapping_cuts",
    },
    video: {
      width: 1080,
      height: 1920,
      fps: { numerator: 30, denominator: 1 },
      totalFrames: 90,
      expectedDurationRational: { numerator: 3, denominator: 1 },
      stylePackId: "clean-tech-dark",
      backgroundColor: "#0B1120",
    },
    audio: {
      sampleRateHz: 48000,
      channels: 2,
      totalSamples: 144000,
      targetIntegratedLufs: -14.0,
      targetTruePeakDbtp: -1.5,
    },
    scenes: [
      {
        sceneId: "scene-01",
        sceneType: "hook-kinetic-title",
        sourceSegmentIds: ["seg-01"],
        startFrame: 0,
        endFrame: 90,
        durationFrames: 90,
        props: { headline: "Hello World" },
        transitionIn: null,
        transitionOut: null,
      },
    ],
    captions: [
      {
        cueId: "cue-01",
        sceneId: "scene-01",
        text: "Hello world.",
        startFrame: 0,
        endFrame: 60,
        words: [
          {
            wordIndex: 0,
            text: "Hello",
            normalized: "hello",
            startFrame: 0,
            endFrame: 30,
            confidence: 0.94,
            source: "aligned",
          },
        ],
      },
    ],
    audioClips: [
      {
        clipId: "clip-vo-01",
        track: "narration",
        engineAssetId: "eng-vo-1",
        assetSha256: SAMPLE_SHA,
        timelineStartSample: 0,
        timelineEndSample: 144000,
        sourceTrimStartSample: 0,
        sourceTrimEndSample: 144000,
        anchorFrame: 0,
        gainDb: 0,
        fadeInSamples: 0,
        fadeOutSamples: 0,
        provenanceSegmentIds: ["seg-01"],
      },
    ],
    provenance: {
      projectId: "proj-standalone-001",
      runMode: "draft_preview",
      contentItemId: null,
      scriptVersionId: null,
      productionPlanId: null,
      segmentToSceneMap: { "seg-01": ["scene-01"] },
      sceneToSegmentMap: { "scene-01": ["seg-01"] },
    },
    diagnostics: [],
  };
}

function makeValidRenderReceipt(): RenderReceiptV1 {
  return {
    receiptVersion: "render-receipt.v1",
    jobId: "job-001",
    projectId: "proj-standalone-001",
    runMode: "draft_preview",
    creatorOsOrigin: {
      handoffId: null,
      contentItemId: null,
      approvalRecordId: null,
      materialFingerprint: null,
      attestationStatus: "not_applicable_draft",
    },
    determinism: {
      inputContentHash: SAMPLE_SHA,
      irHash: SAMPLE_SHA_2,
      outputVideoSha256: SAMPLE_SHA_3,
      outputAudioStemSha256: SAMPLE_SHA,
    },
    environment: {
      nodeVersion: "24.18.0",
      remotionVersion: "4.0.501",
      ffmpegVersion: "9.0.2",
      chromiumVersion: "130.0.0.0",
      speechBackend: "faster-whisper:small:int8",
      videoEncoder: "libx264",
      audioEncoder: "aac",
      actualAudioInitialPaddingSamples: 1024,
    },
    artifacts: {
      finalMp4Path: "jobs/job-001/final-reel.mp4",
      silentVideoPath: "jobs/job-001/video-silent.mp4",
      mixedAudioPath: "jobs/job-001/audio-master.m4a",
      timelineIrPath: "projects/proj-standalone-001/timelines/ir.json",
      captionsSrtPath: null,
    },
    metrics: {
      totalFrames: 90,
      expectedDurationMs: 3000,
      fileSizeBytes: 512000,
      stageTimingsMs: { audioMix: 420, videoRender: 3200, mux: 180 },
    },
    qcReport: {
      passed: true,
      videoStream: {
        codec: "h264",
        width: 1080,
        height: 1920,
        avgFps: "30/1",
        actualFrameCount: 90,
        actualDurationMs: 3000,
      },
      audioStream: {
        codec: "aac",
        sampleRateHz: 48000,
        channels: 2,
        initialPadding: 1024,
        actualDurationMs: 3000,
        integratedLufs: -14.0,
        truePeakDbtp: -1.9,
      },
      durationDeltaMs: 0,
      avSyncOffsetMs: -2,
      checks: [
        {
          checkType: "frame_count",
          passed: true,
          severity: "error",
          expected: "90",
          actual: "90",
        },
        {
          checkType: "av_sync_offset",
          passed: true,
          severity: "error",
          expected: "|offset| <= 20ms",
          actual: "-2ms",
        },
      ],
    },
    completedAt: "2026-12-06T00:10:00Z",
  };
}

test("1. Representative valid Stage 1.2 contracts pass strict Zod validation", () => {
  const handoff = CreatorHandoffV1Schema.parse(makeValidHandoff());
  assert.equal(handoff.contractVersion, "creator-handoff.v1");

  const spec = EngineProjectSpecV1Schema.parse(makeValidStandaloneSpec());
  assert.equal(spec.origin.kind, "standalone_spec");

  const ir = TimelineIRV1Schema.parse(makeValidTimelineIr());
  assert.equal(ir.irVersion, "timeline-ir.v1");

  const receipt = RenderReceiptV1Schema.parse(makeValidRenderReceipt());
  assert.equal(receipt.receiptVersion, "render-receipt.v1");
});

test("2. Missing required fields, invalid enums, nested errors, and version mismatches fail", () => {
  // Missing required field
  const missingTitle = makeValidHandoff() as Record<string, unknown>;
  delete missingTitle.contentItem;
  assert.equal(CreatorHandoffV1Schema.safeParse(missingTitle).success, false);

  // Version mismatch
  assert.equal(
    TimelineIRV1Schema.safeParse({ ...makeValidTimelineIr(), irVersion: "timeline-ir.v2" }).success,
    false
  );
  assert.equal(
    RenderReceiptV1Schema.safeParse({ ...makeValidRenderReceipt(), receiptVersion: "v0" }).success,
    false
  );

  // Invalid enum in nested production segment
  const badSegment = makeValidHandoff();
  (badSegment.productionPlan.segments[0] as Record<string, unknown>).segmentMode = "invalid_mode";
  assert.equal(CreatorHandoffV1Schema.safeParse(badSegment).success, false);

  // Invalid nested scene bounds (endFrame - startFrame != durationFrames)
  const badIr = makeValidTimelineIr();
  badIr.scenes[0]!.durationFrames = 89;
  assert.equal(TimelineIRV1Schema.safeParse(badIr).success, false);

  // Cross-clock disagreement (> 0.5 frame mismatch between anchorFrame and timelineStartSample)
  const badSyncIr = makeValidTimelineIr();
  badSyncIr.audioClips[0]!.anchorFrame = 5; // 8000 samples vs timelineStartSample 0
  assert.equal(TimelineIRV1Schema.safeParse(badSyncIr).success, false);
});

test("3. Trust boundary distinguishes draft_preview, unverified metadata, and rejects unmaterialized render URLs", () => {
  // Declarative approval metadata alone never produces "verified" status
  const unsignedApproved = makeValidHandoff();
  const unsignedCheck = inspectHandoffApprovalBoundary(unsignedApproved);
  assert.equal(unsignedCheck.runMode, "approved_production");
  assert.equal(unsignedCheck.metadataPresent, true);
  assert.equal(unsignedCheck.hasSignedAttestationEnvelope, false);
  assert.equal(unsignedCheck.attestationStatus, "unverified_unsigned");

  // Even a signed envelope stays unverified until Stage 4 crypto verification is enabled
  const signedEnvelope = makeValidHandoff();
  signedEnvelope.approvalGate.attestation!.signatureAlgorithm = "ed25519";
  signedEnvelope.approvalGate.attestation!.signature = "deadbeef";
  const signedCheck = inspectHandoffApprovalBoundary(signedEnvelope);
  assert.equal(signedCheck.hasSignedAttestationEnvelope, true);
  assert.equal(signedCheck.attestationStatus, "unverified_unsigned");

  // draft_preview cannot spoof "verified" in EngineProjectSpecV1 or RenderReceiptV1
  const draftHandoff = makeValidHandoff({
    approvalGate: {
      mode: "draft_preview",
      approvalRecordId: null,
      reviewCycleId: null,
      decision: null,
      approvedAt: null,
      materialFingerprint: null,
      snapshotHashes: null,
      attestation: null,
    },
  });
  const draftCheck = inspectHandoffApprovalBoundary(draftHandoff);
  assert.equal(draftCheck.runMode, "draft_preview");
  assert.equal(draftCheck.attestationStatus, "not_applicable_draft");

  const illegalDraftSpec = makeValidStandaloneSpec();
  illegalDraftSpec.origin.attestationStatus = "verified";
  assert.equal(EngineProjectSpecV1Schema.safeParse(illegalDraftSpec).success, false);

  const illegalDraftReceipt = makeValidRenderReceipt();
  illegalDraftReceipt.creatorOsOrigin.attestationStatus = "verified";
  assert.equal(RenderReceiptV1Schema.safeParse(illegalDraftReceipt).success, false);

  // Renderable remote URL must fail while editorial_reference_only remote URL passes
  const badUrlHandoff = makeValidHandoff();
  badUrlHandoff.assets[1]!.renderEligibility = "renderable";
  assert.equal(CreatorHandoffV1Schema.safeParse(badUrlHandoff).success, false);
});

test("4. External contracts reject HTML/script/CSS code injection and React element keys", () => {
  const scriptInjectedSpec = makeValidStandaloneSpec();
  scriptInjectedSpec.sceneDirectives[0]!.props = {
    headline: '<script>alert("xss")</script>',
  };
  assert.equal(EngineProjectSpecV1Schema.safeParse(scriptInjectedSpec).success, false);

  const reactElementPropSpec = makeValidStandaloneSpec();
  reactElementPropSpec.sceneDirectives[0]!.props = {
    component: { $$typeof: "Symbol(react.element)", type: "div" },
  };
  assert.equal(EngineProjectSpecV1Schema.safeParse(reactElementPropSpec).success, false);
});
