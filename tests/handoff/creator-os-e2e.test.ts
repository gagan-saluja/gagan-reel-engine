import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { computeFileSha256 } from "../../src/assets/index.js";
import { inspectMediaWithFfprobe } from "../../src/assets/ffprobe.js";
import { createEngineRepositories, openEngineDatabase } from "../../src/db/index.js";
import { ReelEngineResultV1Schema } from "../../src/contracts/index.js";

/**
 * Real cross-repository End-to-End Integration Test (Stage 4):
 * Creator OS (temp SQLite + real assets + human approval + HMAC attestation)
 *   -> CREATOR_OS export bundle into HANDOFF_DIR/outbox/<handoffId>/
 *   -> Real subprocess launch of Reel Engine CLI (`render --handoff-id ...`)
 *   -> Reel Engine import + HMAC verification + external SRT speech alignment
 *      + TimelineIRV1 compile + real Remotion Chromium render + FFmpeg Hybrid C
 *      + Independent QC + RenderReceipt persistence
 *   -> Atomic write of ReelEngineResultV1 to HANDOFF_DIR/inbox/<handoffId>.result.json
 *   -> Creator OS automatic result ingestion & verification into `engine_handoffs`
 */
test("Real End-to-End: Creator OS approved content -> Reel Engine Chromium/FFmpeg render -> Creator OS result ingestion", async (t) => {
  const creatorOsRoot = resolve(process.cwd(), "..", "gagan-creator-os");
  const creatorOsAppEntry = resolve(creatorOsRoot, "dist-server", "app.js");
  assert.ok(
    existsSync(creatorOsAppEntry),
    `Creator OS dist-server build required at '${creatorOsAppEntry}'. Run npm run build:server in gagan-creator-os first.`
  );

  const workDir = mkdtempSync(join(tmpdir(), "gre-cos-e2e-"));
  const prevSecret = process.env.CREATOR_OS_ATTESTATION_HMAC_SECRET;
  const sharedSecret = "e2e-stage4-hmac-secret-2026";
  process.env.CREATOR_OS_ATTESTATION_HMAC_SECRET = sharedSecret;

  const cosModule = await import(pathToFileURL(creatorOsAppEntry).href);
  const { createAppContext } = cosModule;

  const cosDbPath = join(workDir, "creator-os.sqlite");
  const cosAssetsDir = join(workDir, "creator-os-assets");
  const handoffDir = join(workDir, "shared-handoff");
  const engineDataDir = join(workDir, "reel-engine-data");
  const mediaTmp = join(workDir, "media-src");
  mkdirSync(mediaTmp, { recursive: true });

  // Generate real WAV narration (2.6s), real 1080x1920 PNG visual, and real SRT external timing
  const voWavPath = join(mediaTmp, "vo.wav");
  const pngPath = join(mediaTmp, "visual.png");
  const srtPath = join(mediaTmp, "timing.srt");

  const r1 = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:sample_rate=48000:duration=2.6",
      "-filter:a",
      "volume=-14dB",
      "-ac",
      "2",
      voWavPath,
    ],
    { shell: false, windowsHide: true, encoding: "utf8" }
  );
  assert.equal(r1.status, 0, r1.stderr);

  const r2 = spawnSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "color=c=0x1d4ed8:s=1080x1920:d=0.1", "-frames:v", "1", pngPath],
    { shell: false, windowsHide: true, encoding: "utf8" }
  );
  assert.equal(r2.status, 0, r2.stderr);

  writeFileSync(
    srtPath,
    "1\n00:00:00,000 --> 00:00:01,300\nLocal Creator Studio\n\n2\n00:00:01,300 --> 00:00:02,600\nVerified Render Engine\n",
    "utf8"
  );

  const ctx = createAppContext({
    config: {
      port: 4310,
      host: "127.0.0.1",
      dbPath: cosDbPath,
      assetsDir: cosAssetsDir,
      maxAssetUploadBytes: 10 * 1024 * 1024,
      handoffDir,
      reelEngineDir: process.cwd(),
      reelEngineCliEntry: resolve(process.cwd(), "src", "cli", "reel-engine-cli.ts"),
      reelEngineDataDir: engineDataDir,
      aiDefaultBudgetPolicy: "free_only",
      aiAllowPaidModels: false,
      aiMaxPaidSpendUsd: 0,
      ollamaBaseUrl: "http://127.0.0.1:59999",
      openrouterBaseUrl: "https://openrouter.ai/api/v1",
      openrouterSiteUrl: "http://127.0.0.1:4310",
      openrouterAppName: "Creator OS E2E",
    },
  });

  t.after(() => {
    if (prevSecret === undefined) {
      delete process.env.CREATOR_OS_ATTESTATION_HMAC_SECRET;
    } else {
      process.env.CREATOR_OS_ATTESTATION_HMAC_SECRET = prevSecret;
    }
    ctx.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  // 1. Seed Creator OS content item, script, uploaded assets, production plan, and approval
  const item = ctx.contentRepo.createContentItem({
    title: "Real Stage 4 E2E Production",
    topic: "Local Automation",
    contentFormat: "reel",
    status: "Scripted",
    platforms: ["Instagram"],
  });

  const brief = ctx.creativeRepo.createBrief(item.id, {
    title: "E2E Brief",
    briefSourceType: "product_launch",
    cta: "Build locally",
    desiredDurationSec: 3,
    setActive: true,
  });
  assert.ok(brief.id);

  const draft = ctx.scriptRepo.createDraft(item.id, {
    title: "E2E Script",
    scriptFormat: "hybrid",
    language: "English",
    setActiveForContent: true,
    initialVersion: {
      selectedHook: "Local Creator Studio",
      sections: [
        {
          sectionKey: "hook_sec",
          sectionType: "hook",
          heading: "Opening",
          contentText: "Local Creator Studio",
          durationEstimateSec: 1.3,
        },
        {
          sectionKey: "body_sec",
          sectionType: "body",
          heading: "Proof",
          contentText: "Verified Render Engine",
          durationEstimateSec: 1.3,
        },
      ],
      ctaText: "Build locally",
      selectedEnding: "Verified Render Engine",
      estimatedDurationSec: 2.6,
    },
  });
  const ver = draft.versions[0]!;

  // Upload real files into Creator OS asset repository
  const pngAsset = ctx.creativeRepo.createLocalFileAsset({
    assetsDir: cosAssetsDir,
    maxBytes: 10 * 1024 * 1024,
    title: "Blue Frame",
    assetKind: "image",
    filename: "visual.png",
    mimeType: "image/png",
    data: readFileSync(pngPath),
  });
  const voAsset = ctx.creativeRepo.createLocalFileAsset({
    assetsDir: cosAssetsDir,
    maxBytes: 10 * 1024 * 1024,
    title: "Narration Audio",
    assetKind: "other",
    filename: "vo.wav",
    mimeType: "audio/wav",
    data: readFileSync(voWavPath),
  });
  const srtAsset = ctx.creativeRepo.createLocalFileAsset({
    assetsDir: cosAssetsDir,
    maxBytes: 10 * 1024 * 1024,
    title: "External SRT Timing",
    assetKind: "transcript",
    filename: "timing.srt",
    mimeType: "application/x-subrip",
    data: readFileSync(srtPath),
  });

  const plan = ctx.productionRepo.createPlan(item.id, {
    title: "E2E Production Plan",
    linkedScriptVersionId: ver.id,
    setActive: true,
  });
  const seg1 = ctx.productionRepo.addSegment(plan.id, {
    title: "Hook Beat",
    segmentMode: "talking_head",
    durationEstimateSec: 1.3,
    scriptSectionKey: "hook_sec",
    onScreenText: "Local Creator Studio",
  });
  assert.ok(seg1.id);
  const seg2 = ctx.productionRepo.addSegment(plan.id, {
    title: "Visual Showcase Beat",
    segmentMode: "image_screenshot",
    durationEstimateSec: 1.3,
    scriptSectionKey: "body_sec",
    onScreenText: "Verified Render Engine",
  });
  ctx.productionRepo.attachAssetToSegment(seg2.id, pngAsset.id, "required_asset");

  // Complete Stage 5 human review & approval
  const ws0 = ctx.reviewRepo.submitForReview(item.id, {
    submittedBy: "creator",
    submittedNotes: "Ready for E2E render",
  });
  for (const itemCheck of ws0.checklist) {
    ctx.reviewRepo.updateChecklistItem(ws0.activeCycle!.id, itemCheck.itemKey, {
      humanStatus: itemCheck.autoStatus === "not_applicable" ? "not_applicable" : "passed",
      reviewedBy: "reviewer",
    });
  }
  const approvedDecision = ctx.reviewRepo.recordDecision(item.id, {
    decision: "approved",
    reviewerLabel: "E2E Approver",
    overallComments: "Approved for E2E production render",
  });
  assert.equal(approvedDecision.workspace.approvalValid, true);

  // 2. Export & submit through Creator OS Handoff Service -> spawns real Reel Engine CLI!
  const handoffId = "hoff_real_cos_e2e_01";
  const submission = await ctx.handoffService.exportAndMaybeSubmit({
    contentItemId: item.id,
    runMode: "approved_production",
    handoffId,
    narration: {
      sourceMode: "external_timing",
      audioAssetId: voAsset.id,
      externalTimingAssetId: srtAsset.id,
      speakerType: "human",
    },
    submitToEngine: true,
  });

  assert.equal(submission.engineConnected, true);
  assert.equal(submission.engineSubmitted, true);
  assert.equal(
    submission.cliOutput?.exitCode,
    0,
    `Reel Engine CLI failed:\nstdout=${submission.cliOutput?.stdout}\nstderr=${submission.cliOutput?.stderr}`
  );
  assert.ok(submission.ingested, "Creator OS must automatically ingest the inbox result JSON");

  const ingestedRecord = submission.ingested.record;
  assert.equal(ingestedRecord.status, "succeeded");
  assert.equal(ingestedRecord.attestationStatus, "verified");
  assert.equal(ingestedRecord.qcPassed, true);
  assert.ok(ingestedRecord.receiptId);
  assert.ok(ingestedRecord.outputVideoPath && existsSync(ingestedRecord.outputVideoPath));

  // Verify inbox file directly matches schema & recorded values
  const inboxJson = ReelEngineResultV1Schema.parse(
    JSON.parse(readFileSync(join(handoffDir, "inbox", `${handoffId}.result.json`), "utf8"))
  );
  assert.equal(inboxJson.status, "succeeded");
  assert.equal(inboxJson.receiptId, ingestedRecord.receiptId);

  // Verify real MP4 on disk via SHA-256 + ffprobe
  const { sha256: diskSha } = await computeFileSha256(ingestedRecord.outputVideoPath!);
  assert.equal(diskSha, ingestedRecord.outputVideoSha256);

  const probe = await inspectMediaWithFfprobe(ingestedRecord.outputVideoPath!, "video");
  assert.equal(probe.width, 1080);
  assert.equal(probe.height, 1920);
  assert.ok((probe.durationMs ?? 0) > 2000);

  // Verify Reel Engine SQLite database state independently
  const { db: engineDb } = openEngineDatabase({ dataDir: engineDataDir });
  try {
    const engineRepos = createEngineRepositories(engineDb);
    const imp = engineRepos.projects.getHandoffImportByHandoffId(handoffId);
    assert.ok(imp);
    assert.equal(imp.attestationStatus, "verified");
    assert.equal(imp.approvalRecordId, approvedDecision.record.id);

    const receipt = engineRepos.jobs.getReceiptByJobId(ingestedRecord.engineJobId!);
    assert.ok(receipt);
    assert.equal(receipt.qcPassed, true);
    assert.equal(receipt.outputVideoSha256, diskSha);
    assert.equal(receipt.receipt.creatorOsOrigin.attestationStatus, "verified");
  } finally {
    engineDb.close();
  }

  // Verify Creator OS approval record and editorial status remain uncorrupted
  const finalItem = ctx.contentRepo.getContentItem(item.id)!;
  assert.equal(finalItem.status, "Approved");
  assert.equal(ctx.reviewRepo.getReviewWorkspace(item.id).approvalValid, true);
});
