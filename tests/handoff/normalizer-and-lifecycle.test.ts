import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeFileSha256, ingestLocalAsset } from "../../src/assets/index.js";
import {
  ReelEngineResultV1Schema,
  type CreatorHandoffV1,
} from "../../src/contracts/index.js";
import { serializeCanonicalJson } from "../../src/core/canonical-json.js";
import { EngineError } from "../../src/core/errors.js";
import { createEngineRepositories, openEngineDatabase, runMigrations } from "../../src/db/index.js";
import {
  cancelCreatorHandoffJob,
  normalizeCreatorHandoffToProjectSpec,
  runCreatorHandoffPipeline,
  signApprovalAttestation,
} from "../../src/handoff/index.js";
import { runReelEngineCli } from "../../src/cli/reel-engine-cli.js";

function makeMediaFixtures(dir: string) {
  mkdirSync(dir, { recursive: true });
  const imgA = join(dir, "img-a.png");
  const imgB = join(dir, "img-b.png");
  const voWav = join(dir, "vo.wav");
  const bgmWav = join(dir, "bgm.wav");
  const srtPath = join(dir, "timing.srt");

  spawnSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "color=c=0x0ea5e9:s=1080x1920:d=0.1", "-frames:v", "1", imgA],
    { shell: false, windowsHide: true }
  );
  spawnSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "color=c=0xf59e0b:s=1080x1920:d=0.1", "-frames:v", "1", imgB],
    { shell: false, windowsHide: true }
  );
  spawnSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=3.0", "-ac", "2", voWav],
    { shell: false, windowsHide: true }
  );
  spawnSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "sine=frequency=110:sample_rate=48000:duration=4.0", "-ac", "2", bgmWav],
    { shell: false, windowsHide: true }
  );
  writeFileSync(
    srtPath,
    "1\n00:00:00,000 --> 00:00:01,500\nFirst visual point\n\n2\n00:00:01,500 --> 00:00:03,000\nSecond action closing\n",
    "utf8"
  );
  return { imgA, imgB, voWav, bgmWav, srtPath };
}

test("Normalizer supports 1:N, N:1 multi-segment combination, style resolution, and audio/timing modes", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-stage4-norm-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = join(workDir, "data");
  const media = makeMediaFixtures(join(workDir, "media"));

  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  t.after(() => db.close());
  runMigrations(db);
  const { assets } = createEngineRepositories(db);

  const recImgA = await ingestLocalAsset(assets, { sourcePath: media.imgA, dataDir });
  const recImgB = await ingestLocalAsset(assets, { sourcePath: media.imgB, dataDir });
  const recVo = await ingestLocalAsset(assets, { sourcePath: media.voWav, dataDir });
  const recBgm = await ingestLocalAsset(assets, { sourcePath: media.bgmWav, dataDir });
  const recSrt = await ingestLocalAsset(assets, {
    sourcePath: media.srtPath,
    expectedMediaKind: "subtitle",
    dataDir,
  });

  const ingestedMap = new Map([
    ["ast_img_a", { sourceAssetId: "ast_img_a", asset: recImgA.asset, storageAbsPath: recImgA.storageAbsPath }],
    ["ast_img_b", { sourceAssetId: "ast_img_b", asset: recImgB.asset, storageAbsPath: recImgB.storageAbsPath }],
    ["ast_vo", { sourceAssetId: "ast_vo", asset: recVo.asset, storageAbsPath: recVo.storageAbsPath }],
    ["ast_bgm", { sourceAssetId: "ast_bgm", asset: recBgm.asset, storageAbsPath: recBgm.storageAbsPath }],
    ["ast_srt", { sourceAssetId: "ast_srt", asset: recSrt.asset, storageAbsPath: recSrt.storageAbsPath }],
  ]);

  const now = "2026-12-06T04:10:00.000Z";
  const handoff: CreatorHandoffV1 = {
    contractVersion: "creator-handoff.v1",
    handoffId: "hoff_m2m",
    exportedAt: now,
    sourceSystem: { app: "gagan-creator-os", appVersion: "stage-5", schemaVersion: "011" },
    approvalGate: {
      mode: "draft_preview",
      approvalRecordId: null,
      reviewCycleId: null,
      decision: "pending",
      approvedAt: null,
      materialFingerprint: null,
      snapshotHashes: null,
      attestation: null,
    },
    contentItem: {
      id: "ci_m2m",
      title: "Editorial Multi-Mapping Demo",
      topic: "Architecture",
      pillarCategory: "Tech",
      contentFormat: "reel",
      targetPlatforms: ["YouTube"],
      language: "en",
      targetDurationSec: 8,
      workflowMode: "brief_led",
    },
    creativeIntent: {
      briefId: null,
      creativeDirectionNotes: null,
      styleProfile: {
        id: "sp_editorial",
        name: "Warm Editorial Paper",
        profileKind: "user_original",
        visualLanguage: { theme: "editorial minimal paper light" },
        editingCharacteristics: { pace: "steady" },
        captionStyle: "Clean serif",
        onScreenTextPreferences: "Minimal",
        musicSoundPreferences: "Soft ambient",
        overrides: null,
      },
      formatTemplate: null,
    },
    script: {
      draftId: "d1",
      versionId: "v1",
      versionNumber: 1,
      selectedHook: "Dual visuals",
      selectedEnding: "Finish cleanly",
      ctaText: "Subscribe",
      estimatedDurationSec: 8,
      tone: "informative",
      fullScriptText: "First visual point. Second action closing.",
      sections: [
        {
          id: "s1",
          sectionOrder: 0,
          sectionKey: "sec_1",
          sectionType: "body",
          heading: "Point 1",
          contentText: "First visual point",
          visualCue: null,
          durationEstimateSec: 4,
        },
        {
          id: "s2",
          sectionOrder: 1,
          sectionKey: "sec_2",
          sectionType: "body",
          heading: "Point 2",
          contentText: "Second action closing",
          visualCue: null,
          durationEstimateSec: 4,
        },
      ],
    },
    productionPlan: {
      id: "pp_m2m",
      versionNumber: 1,
      title: "M2M Plan",
      linkedScriptVersionId: "v1",
      segments: [
        // 1:N segment (2 visual assets -> 2 scenes sharing seg_multi_asset)
        {
          id: "seg_multi_asset",
          segmentOrder: 0,
          title: "Dual Visual Segment",
          segmentMode: "voice_over",
          purpose: "Showcase two assets",
          durationEstimateSec: 2,
          scriptSectionKey: "sec_1",
          narrationDialogue: "First visual point",
          visualDirection: "Show both frames",
          onScreenText: "Before & After",
          productionNotes: null,
          assetLinks: [
            { assetId: "ast_img_a", roleKind: "required_asset" },
            { assetId: "ast_img_b", roleKind: "brand_visual" },
          ],
        },
        // N:1 segments (2 consecutive text_card segments combined into 1 infographic-process-steps scene)
        {
          id: "seg_step_1",
          segmentOrder: 1,
          title: "Step One",
          segmentMode: "text_card",
          purpose: "Checklist",
          durationEstimateSec: 1.2,
          scriptSectionKey: "sec_2",
          narrationDialogue: "Step one detail",
          visualDirection: null,
          onScreenText: "Install Dependencies",
          productionNotes: null,
          assetLinks: [],
        },
        {
          id: "seg_step_2",
          segmentOrder: 2,
          title: "Step Two",
          segmentMode: "text_card",
          purpose: "Checklist",
          durationEstimateSec: 1.2,
          scriptSectionKey: "sec_2",
          narrationDialogue: "Step two detail",
          visualDirection: null,
          onScreenText: "Verify Output QC",
          productionNotes: null,
          assetLinks: [],
        },
      ],
    },
    narrationInput: {
      sourceMode: "external_timing",
      audioAssetId: "ast_vo",
      externalTimingAssetId: "ast_srt",
      speakerType: "human",
      declaredLanguage: "en",
    },
    audioPreferences: {
      bgmAssetId: "ast_bgm",
      sfxAssets: [],
      captionsEnabled: true,
    },
    assets: [],
    requestedOutput: {
      productionProfileId: "reel-vertical-1080x1920-30fps",
    },
  };

  const spec = normalizeCreatorHandoffToProjectSpec({
    handoff,
    projectId: "proj_m2m",
    attestationStatus: "not_applicable_draft",
    ingestedAssetsBySourceId: ingestedMap,
  });

  assert.equal(spec.output.stylePackId, "editorial-paper-light");
  assert.equal(spec.narration.mode, "audio_with_external_timing");
  assert.ok(spec.audioMix.bgm);

  // Verify 1:N (2 scenes referencing seg_multi_asset)
  const fromMultiAsset = spec.sceneDirectives.filter((d) =>
    d.sourceSegmentIds.includes("seg_multi_asset")
  );
  assert.equal(fromMultiAsset.length, 2);
  assert.equal(fromMultiAsset[0]!.sceneType, "media-asset-showcase");
  assert.equal(fromMultiAsset[1]!.sceneType, "media-asset-showcase");

  // Verify N:1 (1 infographic-process-steps scene referencing BOTH seg_step_1 & seg_step_2)
  const combinedSteps = spec.sceneDirectives.filter(
    (d) =>
      d.sourceSegmentIds.includes("seg_step_1") &&
      d.sourceSegmentIds.includes("seg_step_2")
  );
  assert.equal(combinedSteps.length, 1);
  assert.equal(combinedSteps[0]!.sceneType, "infographic-process-steps");

  // Explicit tts_pending failure when disabled
  const ttsPendingHandoff: CreatorHandoffV1 = {
    ...handoff,
    narrationInput: {
      sourceMode: "tts_pending",
      audioAssetId: null,
      externalTimingAssetId: null,
      speakerType: "none",
      declaredLanguage: "en",
    },
  };
  assert.throws(
    () =>
      normalizeCreatorHandoffToProjectSpec({
        handoff: ttsPendingHandoff,
        projectId: "proj_tts_fail",
        attestationStatus: "not_applicable_draft",
        ingestedAssetsBySourceId: ingestedMap,
        allowTtsPendingAsNoNarration: false,
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_SPEECH_WORKER_FAILED"
  );
});

test("Handoff pipeline & CLI lifecycle: queue, inbox emission, cancel, retry attempt, and crash recovery", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-stage4-life-"));
  let dbToClose: { close(): void } | null = null;
  let reopenedToClose: { close(): void } | null = null;
  try {
  const dataDir = join(workDir, "engine-data");
  const handoffDir = join(workDir, "handoff");
  const bundleDir = join(handoffDir, "outbox", "hoff_life_01");
  mkdirSync(join(bundleDir, "assets"), { recursive: true });

  const media = makeMediaFixtures(join(workDir, "raw"));
  const pngTarget = join(bundleDir, "assets", "hero.png");
  writeFileSync(pngTarget, readFileSync(media.imgA));
  const { sha256, byteSize } = await computeFileSha256(pngTarget);

  const secret = "lifecycle-hmac-secret";
  const now = "2026-12-06T04:20:00.000Z";
  const snapshotHashes = { combined: "f123456789abcdef" };
  const attestation = signApprovalAttestation({
    approvalRecordId: "apr_life_1",
    reviewCycleId: "rc_life_1",
    approvedAt: now,
    issuedAt: now,
    boundRefs: {
      contentItemId: "ci_life_1",
      scriptVersionId: "sv_life_1",
      productionPlanId: "pp_life_1",
      materialFingerprint: snapshotHashes.combined,
      snapshotHashes,
    },
    hmacSecret: secret,
  });

  const manifest: CreatorHandoffV1 = {
    contractVersion: "creator-handoff.v1",
    handoffId: "hoff_life_01",
    exportedAt: now,
    sourceSystem: { app: "gagan-creator-os", appVersion: "stage-5", schemaVersion: "011" },
    approvalGate: {
      mode: "approved_production",
      approvalRecordId: "apr_life_1",
      reviewCycleId: "rc_life_1",
      decision: "approved",
      approvedAt: now,
      materialFingerprint: snapshotHashes.combined,
      snapshotHashes,
      attestation,
    },
    contentItem: {
      id: "ci_life_1",
      title: "Lifecycle Check",
      topic: "QC",
      pillarCategory: null,
      contentFormat: "reel",
      targetPlatforms: ["Instagram"],
      language: "en",
      targetDurationSec: 2,
      workflowMode: "hybrid",
    },
    creativeIntent: {
      briefId: null,
      creativeDirectionNotes: null,
      styleProfile: null,
      formatTemplate: null,
    },
    script: {
      draftId: "d1",
      versionId: "sv_life_1",
      versionNumber: 1,
      selectedHook: "Lifecycle Hook",
      selectedEnding: null,
      ctaText: null,
      estimatedDurationSec: 2,
      tone: null,
      fullScriptText: "Lifecycle Hook",
      sections: [
        {
          id: "s1",
          sectionOrder: 0,
          sectionKey: "hook",
          sectionType: "hook",
          heading: "Hook",
          contentText: "Lifecycle Hook",
          visualCue: null,
          durationEstimateSec: 2,
        },
      ],
    },
    productionPlan: {
      id: "pp_life_1",
      versionNumber: 1,
      title: "Lifecycle Plan",
      linkedScriptVersionId: "sv_life_1",
      segments: [
        {
          id: "seg_1",
          segmentOrder: 0,
          title: "Visual Beat",
          segmentMode: "image_screenshot",
          purpose: "Main",
          durationEstimateSec: 2,
          scriptSectionKey: "hook",
          narrationDialogue: null,
          visualDirection: null,
          onScreenText: "Main Frame",
          productionNotes: null,
          assetLinks: [{ assetId: "ast_1", roleKind: "required_asset" }],
        },
      ],
    },
    narrationInput: {
      sourceMode: "tts_pending",
      audioAssetId: null,
      externalTimingAssetId: null,
      speakerType: "none",
      declaredLanguage: "en",
    },
    audioPreferences: { bgmAssetId: null, sfxAssets: [], captionsEnabled: false },
    assets: [
      {
        assetId: "ast_1",
        title: "Hero",
        assetKind: "image",
        storageKind: "local_file",
        renderEligibility: "renderable",
        bundleRelativePath: "assets/hero.png",
        originalFilename: "hero.png",
        mimeType: "image/png",
        fileSizeBytes: byteSize,
        sha256,
        externalUrl: null,
        inlineText: null,
      },
    ],
    requestedOutput: { productionProfileId: "reel-vertical-1080x1920-30fps" },
  };
  writeFileSync(join(bundleDir, "handoff.manifest.json"), serializeCanonicalJson(manifest), "utf8");

  const { db } = openEngineDatabase({ dataDir });
  dbToClose = db;
  runMigrations(db);

  // 1. Compile and queue without executing render
  const queued = await runCreatorHandoffPipeline({
    db,
    bundleDir,
    handoffDir,
    dataDir,
    attestationOptions: { hmacSecret: secret },
    executeRender: false,
  });
  assert.equal(queued.job.status, "queued");
  assert.equal(queued.engineResult.status, "queued");
  assert.ok(existsSync(queued.inboxPath));

  const parsedInbox = ReelEngineResultV1Schema.parse(
    JSON.parse(readFileSync(queued.inboxPath, "utf8"))
  );
  assert.equal(parsedInbox.status, "queued");
  assert.equal(parsedInbox.attestationStatus, "verified");

  // 2. Cancel queued job and verify updated inbox result
  const cancelled = cancelCreatorHandoffJob({
    db,
    handoffId: "hoff_life_01",
    reason: "User aborted preview",
    dataDir,
    handoffDir,
  });
  assert.equal(cancelled.job.status, "cancelled");
  assert.equal(cancelled.engineResult.status, "cancelled");

  // 3. Retry after cancelled creates attempt #2
  const retried = await runCreatorHandoffPipeline({
    db,
    bundleDir,
    handoffDir,
    dataDir,
    attestationOptions: { hmacSecret: secret },
    executeRender: false,
    retryIfFailedOrCancelled: true,
  });
  assert.equal(retried.job.attemptNumber, 2);
  assert.equal(retried.job.parentJobId, queued.job.id);
  assert.equal(retried.job.status, "queued");

  // 4. Simulate interrupted leased job -> CLI `recover` transitions to failed (ERR_PROCESS_INTERRUPTED)
  const { jobs } = createEngineRepositories(db);
  jobs.claimQueuedJob({
    jobId: retried.job.id,
    workerRunId: "dead_worker_01",
    workerPid: 99999,
    leaseDurationMs: 1,
    nowIso: "2020-01-01T00:00:00.000Z",
  });
  db.close();
  dbToClose = null;

  const cliExit = await runReelEngineCli(["recover", "--data-dir", dataDir, "--handoff-dir", handoffDir]);
  assert.equal(cliExit, 0);

  const reopened = openEngineDatabase({ dataDir });
  reopenedToClose = reopened.db;
  const jobsAfter = new (createEngineRepositories(reopened.db).jobs.constructor as any)(reopened.db);
  const recoveredJob = jobsAfter.getJobById(retried.job.id);
  assert.equal(recoveredJob.status, "failed");
  assert.equal(recoveredJob.errorCode, "ERR_PROCESS_INTERRUPTED");
  } finally {
    try { dbToClose?.close(); } catch {}
    try { reopenedToClose?.close(); } catch {}
    rmSync(workDir, { recursive: true, force: true });
  }
});
