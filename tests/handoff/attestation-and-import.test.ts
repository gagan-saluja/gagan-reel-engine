import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeFileSha256 } from "../../src/assets/index.js";
import type { CreatorHandoffV1 } from "../../src/contracts/index.js";
import { serializeCanonicalJson } from "../../src/core/canonical-json.js";
import { EngineError } from "../../src/core/errors.js";
import { createEngineRepositories, openEngineDatabase, runMigrations } from "../../src/db/index.js";
import {
  importCreatorHandoffBundle,
  signApprovalAttestation,
  verifyHandoffApprovalAttestation,
} from "../../src/handoff/index.js";

function makePngFixture(filePath: string): void {
  const res = spawnSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "color=c=0x1e293b:s=1080x1920:d=0.1", "-frames:v", "1", filePath],
    { shell: false, windowsHide: true, encoding: "utf8" }
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg png fixture failed: ${res.stderr}`);
  }
}

async function buildSignedHandoffBundle(params: {
  rootDir: string;
  handoffId: string;
  hmacSecret?: string;
  mode?: "approved_production" | "draft_preview";
  decision?: "approved" | "pending";
  signed?: boolean;
}): Promise<{ bundleDir: string; handoff: CreatorHandoffV1 }> {
  const bundleDir = join(params.rootDir, "outbox", params.handoffId);
  const assetsDir = join(bundleDir, "assets");
  mkdirSync(assetsDir, { recursive: true });

  const pngRel = "assets/hero.png";
  const pngPath = join(bundleDir, pngRel);
  makePngFixture(pngPath);
  const { sha256, byteSize } = await computeFileSha256(pngPath);

  const now = "2026-12-06T04:00:00.000Z";
  const snapshotHashes = {
    brief: "b111111111111111",
    research: "r111111111111111",
    direction: "d111111111111111",
    script: "s111111111111111",
    production: "p111111111111111",
    combined: "c111111111111111",
  };

  const mode = params.mode ?? "approved_production";
  const decision = params.decision ?? (mode === "approved_production" ? "approved" : "pending");
  const attestation =
    params.signed && params.hmacSecret
      ? signApprovalAttestation({
          approvalRecordId: "apr_001",
          reviewCycleId: "rc_001",
          approvedAt: now,
          issuedAt: now,
          boundRefs: {
            contentItemId: "ci_001",
            scriptVersionId: "sv_001",
            productionPlanId: "pp_001",
            materialFingerprint: snapshotHashes.combined,
            snapshotHashes,
          },
          hmacSecret: params.hmacSecret,
        })
      : null;

  const handoff: CreatorHandoffV1 = {
    contractVersion: "creator-handoff.v1",
    handoffId: params.handoffId,
    exportedAt: now,
    sourceSystem: {
      app: "gagan-creator-os",
      appVersion: "stage-5",
      schemaVersion: "011",
    },
    approvalGate: {
      mode,
      approvalRecordId: decision === "approved" ? "apr_001" : null,
      reviewCycleId: decision === "approved" ? "rc_001" : null,
      decision,
      approvedAt: decision === "approved" ? now : null,
      materialFingerprint: decision === "approved" ? snapshotHashes.combined : null,
      snapshotHashes,
      attestation,
    },
    contentItem: {
      id: "ci_001",
      title: "Stage 4 Launch Reel",
      topic: "Automated Production",
      pillarCategory: "Engineering",
      contentFormat: "reel",
      targetPlatforms: ["Instagram"],
      language: "en",
      targetDurationSec: 6,
      workflowMode: "hybrid",
    },
    creativeIntent: {
      briefId: "br_001",
      creativeDirectionNotes: "Sharp visual contrast",
      styleProfile: null,
      formatTemplate: null,
    },
    script: {
      draftId: "drf_001",
      versionId: "sv_001",
      versionNumber: 1,
      selectedHook: "Build deterministic reels locally",
      selectedEnding: "Deploy with confidence",
      ctaText: "Try it locally",
      estimatedDurationSec: 6,
      tone: "technical",
      fullScriptText: "Build deterministic reels locally. See the visual flow.",
      sections: [
        {
          id: "sec_1",
          sectionOrder: 0,
          sectionKey: "hook",
          sectionType: "hook",
          heading: "Hook",
          contentText: "Build deterministic reels locally",
          visualCue: "Hero visual",
          durationEstimateSec: 2,
        },
        {
          id: "sec_2",
          sectionOrder: 1,
          sectionKey: "body",
          sectionType: "body",
          heading: "Body",
          contentText: "See the visual flow",
          visualCue: "Showcase screenshot",
          durationEstimateSec: 4,
        },
      ],
    },
    productionPlan: {
      id: "pp_001",
      versionNumber: 1,
      title: "Production Plan v1",
      linkedScriptVersionId: "sv_001",
      segments: [
        {
          id: "seg_1",
          segmentOrder: 0,
          title: "Opening Hook",
          segmentMode: "talking_head",
          purpose: "Hook",
          durationEstimateSec: 2,
          scriptSectionKey: "hook",
          narrationDialogue: "Build deterministic reels locally",
          visualDirection: "Bold headline",
          onScreenText: "Deterministic Local Reels",
          productionNotes: null,
          assetLinks: [],
        },
        {
          id: "seg_2",
          segmentOrder: 1,
          title: "Visual Showcase",
          segmentMode: "screen_recording",
          purpose: "Demo",
          durationEstimateSec: 4,
          scriptSectionKey: "body",
          narrationDialogue: "See the visual flow",
          visualDirection: "Show UI asset",
          onScreenText: "Verified Frame by Frame",
          productionNotes: null,
          assetLinks: [{ assetId: "ast_hero", roleKind: "required_asset" }],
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
    audioPreferences: {
      bgmAssetId: null,
      sfxAssets: [],
      captionsEnabled: true,
    },
    assets: [
      {
        assetId: "ast_hero",
        title: "Hero Visual",
        assetKind: "image",
        storageKind: "local_file",
        renderEligibility: "renderable",
        bundleRelativePath: pngRel,
        originalFilename: "hero.png",
        mimeType: "image/png",
        fileSizeBytes: byteSize,
        sha256,
        externalUrl: null,
        inlineText: null,
      },
    ],
    requestedOutput: {
      productionProfileId: "reel-vertical-1080x1920-30fps",
    },
  };

  writeFileSync(join(bundleDir, "handoff.manifest.json"), serializeCanonicalJson(handoff), "utf8");
  return { bundleDir, handoff };
}

test("Attestation trust policy: verifies valid HMAC, rejects tampered/unsigned, supports draft_preview", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-stage4-att-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const secret = "test-shared-hmac-secret-stage4";
  const { handoff: signedHandoff } = await buildSignedHandoffBundle({
    rootDir: workDir,
    handoffId: "hoff_signed",
    hmacSecret: secret,
    signed: true,
  });

  const ok = verifyHandoffApprovalAttestation(signedHandoff, { hmacSecret: secret });
  assert.equal(ok.attestationStatus, "verified");
  assert.equal(ok.runMode, "approved_production");

  // Tampered signature must fail
  const tampered: CreatorHandoffV1 = structuredClone(signedHandoff);
  tampered.approvalGate.attestation!.signature = "0".repeat(64);
  assert.throws(
    () => verifyHandoffApprovalAttestation(tampered, { hmacSecret: secret }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_APPROVAL_ATTESTATION_FAILED"
  );

  // Unsigned approved_production fails closed unless explicit override, and override NEVER yields 'verified'
  const { handoff: unsignedApproved } = await buildSignedHandoffBundle({
    rootDir: workDir,
    handoffId: "hoff_unsigned",
    signed: false,
  });
  assert.throws(
    () => verifyHandoffApprovalAttestation(unsignedApproved, { hmacSecret: secret }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_APPROVAL_ATTESTATION_FAILED"
  );

  const overrideRes = verifyHandoffApprovalAttestation(unsignedApproved, {
    hmacSecret: secret,
    allowUnverifiedUnsignedApproved: true,
  });
  assert.equal(overrideRes.attestationStatus, "unverified_unsigned");
  assert.notEqual(overrideRes.attestationStatus, "verified");

  // Draft preview is explicitly not_applicable_draft
  const { handoff: draft } = await buildSignedHandoffBundle({
    rootDir: workDir,
    handoffId: "hoff_draft",
    mode: "draft_preview",
  });
  const draftRes = verifyHandoffApprovalAttestation(draft, { hmacSecret: secret });
  assert.equal(draftRes.attestationStatus, "not_applicable_draft");
  assert.equal(draftRes.runMode, "draft_preview");

  // Pending decision under approved_production rejected
  const { handoff: stale } = await buildSignedHandoffBundle({
    rootDir: workDir,
    handoffId: "hoff_stale",
    mode: "approved_production",
    decision: "pending",
  });
  assert.throws(
    () => verifyHandoffApprovalAttestation(stale, { hmacSecret: secret }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_APPROVAL_MISSING_OR_STALE"
  );
});

test("Handoff importer: idempotent duplicates, changed manifest rejection, and asset SHA mismatch prevention", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "gre-stage4-imp-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = join(workDir, "engine-data");
  const secret = "import-secret-123";
  const { bundleDir, handoff } = await buildSignedHandoffBundle({
    rootDir: workDir,
    handoffId: "hoff_import_01",
    hmacSecret: secret,
    signed: true,
  });

  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  t.after(() => db.close());
  runMigrations(db);
  const { projects, assets } = createEngineRepositories(db);

  // First import succeeds
  const first = await importCreatorHandoffBundle({
    db,
    projectRepo: projects,
    assetRepo: assets,
    bundleDir,
    dataDir,
    attestationOptions: { hmacSecret: secret },
  });
  assert.equal(first.duplicate, false);
  assert.equal(first.attestationStatus, "verified");
  assert.equal(first.project.creatorContentItemId, "ci_001");
  assert.equal(assets.listProjectAssets(first.project.id).length, 1);

  // Second identical import is idempotent
  const second = await importCreatorHandoffBundle({
    db,
    projectRepo: projects,
    assetRepo: assets,
    bundleDir,
    dataDir,
    attestationOptions: { hmacSecret: secret },
  });
  assert.equal(second.duplicate, true);
  assert.equal(second.project.id, first.project.id);
  assert.equal(projects.listProjects().length, 1);

  // Changed manifest with same handoffId is rejected
  const modified = structuredClone(handoff);
  modified.contentItem.title = "Tampered Title";
  writeFileSync(join(bundleDir, "handoff.manifest.json"), serializeCanonicalJson(modified), "utf8");

  await assert.rejects(
    () =>
      importCreatorHandoffBundle({
        db,
        projectRepo: projects,
        assetRepo: assets,
        bundleDir,
        dataDir,
        attestationOptions: { hmacSecret: secret },
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_CONSTRAINT_VIOLATION"
  );

  // Asset checksum mismatch rejects BEFORE creating orphaned project
  const { bundleDir: badAssetDir, handoff: badAssetHandoff } = await buildSignedHandoffBundle({
    rootDir: workDir,
    handoffId: "hoff_bad_asset",
    hmacSecret: secret,
    signed: true,
  });
  const corruptedPng = readFileSync(join(badAssetDir, "assets", "hero.png"));
  corruptedPng[corruptedPng.length - 1] = corruptedPng[corruptedPng.length - 1]! ^ 0xff;
  writeFileSync(join(badAssetDir, "assets", "hero.png"), corruptedPng);
  assert.equal(badAssetHandoff.handoffId, "hoff_bad_asset");

  await assert.rejects(
    () =>
      importCreatorHandoffBundle({
        db,
        projectRepo: projects,
        assetRepo: assets,
        bundleDir: badAssetDir,
        dataDir,
        attestationOptions: { hmacSecret: secret },
      }),
    (err: unknown) => err instanceof EngineError && err.code === "ERR_ASSET_SHA256_MISMATCH"
  );
  assert.equal(projects.listProjects().length, 1);
});
