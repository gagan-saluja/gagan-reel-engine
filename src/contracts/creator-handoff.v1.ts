import { z } from "zod";
import {
  AssetRoleKindSchema,
  IsoDatetimeSchema,
  LanguageSchema,
  NonEmptyStringSchema,
  PlatformTargetSchema,
  RelativeBundlePathSchema,
  RunModeSchema,
  SafeMetadataRecordSchema,
  SegmentModeSchema,
  Sha256HexSchema,
} from "./common.js";

/**
 * External Handoff & Approval-Attestation Contracts (Stage 1.2).
 *
 * Mirrors CreatorHandoffV1 and ApprovalAttestationV1 from
 * docs/stage-1/architecture-and-contract-design.md (Section 4.1–4.2).
 *
 * Important trust boundary rule:
 * - Declarative approval metadata (`approvalRecordId`, `decision`, `materialFingerprint`)
 *   is NOT proof of authentic approval.
 * - Cryptographic signing/verification belongs to Reel Engine Stage 4 / Creator OS Stage 6
 *   and is intentionally NOT implemented here.
 */

export const ApprovalAttestationV1Schema = z
  .strictObject({
    attestationVersion: z.literal("approval-attestation.v1"),
    issuer: NonEmptyStringSchema,
    issuedAt: IsoDatetimeSchema,
    approvalRecordId: NonEmptyStringSchema,
    reviewCycleId: NonEmptyStringSchema,
    decision: z.literal("approved"),
    approvedAt: IsoDatetimeSchema,
    boundRefs: z.strictObject({
      contentItemId: NonEmptyStringSchema,
      scriptVersionId: NonEmptyStringSchema,
      productionPlanId: NonEmptyStringSchema,
      materialFingerprint: NonEmptyStringSchema,
      snapshotHashes: z.record(z.string(), NonEmptyStringSchema),
    }),
    keyId: NonEmptyStringSchema.optional(),
    signatureAlgorithm: z.enum(["hmac-sha256", "ed25519"]).optional(),
    signature: NonEmptyStringSchema.optional(),
  })
  .superRefine((att, ctx) => {
    const hasSig = att.signature !== undefined;
    const hasAlg = att.signatureAlgorithm !== undefined;
    if (hasSig !== hasAlg) {
      ctx.addIssue({
        code: "custom",
        path: [hasSig ? "signatureAlgorithm" : "signature"],
        message: "signatureAlgorithm and signature must either both be present or both omitted.",
      });
    }
  });
export type ApprovalAttestationV1 = z.infer<typeof ApprovalAttestationV1Schema>;

const StyleProfileSummarySchema = z.strictObject({
  id: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  profileKind: z.enum(["creator_inspired", "user_original"]),
  visualLanguage: SafeMetadataRecordSchema,
  editingCharacteristics: SafeMetadataRecordSchema,
  captionStyle: NonEmptyStringSchema.nullable(),
  onScreenTextPreferences: NonEmptyStringSchema.nullable(),
  musicSoundPreferences: NonEmptyStringSchema.nullable(),
  overrides: SafeMetadataRecordSchema.nullable(),
});

const FormatTemplateSummarySchema = z.strictObject({
  id: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  structureHint: NonEmptyStringSchema.nullable(),
  overrides: SafeMetadataRecordSchema.nullable(),
});

const HandoffScriptSectionSchema = z.strictObject({
  id: NonEmptyStringSchema,
  sectionOrder: z.number().int().nonnegative(),
  sectionKey: NonEmptyStringSchema,
  sectionType: NonEmptyStringSchema,
  heading: z.string().nullable(),
  contentText: z.string(),
  visualCue: z.string().nullable(),
  durationEstimateSec: z.number().finite().positive().nullable(),
});

const HandoffSegmentSchema = z.strictObject({
  id: NonEmptyStringSchema,
  segmentOrder: z.number().int().nonnegative(),
  title: NonEmptyStringSchema,
  segmentMode: SegmentModeSchema,
  purpose: z.string().nullable(),
  durationEstimateSec: z.number().finite().positive().nullable(),
  scriptSectionKey: NonEmptyStringSchema.nullable(),
  narrationDialogue: z.string().nullable(),
  visualDirection: z.string().nullable(),
  onScreenText: z.string().nullable(),
  productionNotes: z.string().nullable(),
  assetLinks: z.array(
    z.strictObject({
      assetId: NonEmptyStringSchema,
      roleKind: AssetRoleKindSchema,
    })
  ),
});

const HandoffAssetSchema = z
  .strictObject({
    assetId: NonEmptyStringSchema,
    title: NonEmptyStringSchema,
    assetKind: NonEmptyStringSchema,
    storageKind: z.enum(["local_file", "external_url", "inline_text"]),
    renderEligibility: z.enum(["renderable", "editorial_reference_only"]),
    bundleRelativePath: RelativeBundlePathSchema.nullable(),
    originalFilename: NonEmptyStringSchema.nullable(),
    mimeType: NonEmptyStringSchema.nullable(),
    fileSizeBytes: z.number().int().nonnegative().nullable(),
    sha256: Sha256HexSchema.nullable(),
    externalUrl: z.url().nullable(),
    inlineText: z.string().nullable(),
  })
  .superRefine((asset, ctx) => {
    if (asset.renderEligibility === "renderable" && asset.storageKind === "external_url") {
      ctx.addIssue({
        code: "custom",
        path: ["storageKind"],
        message: "Renderable media cannot rely on external_url; materialize locally with sha256 instead.",
      });
    }
    if (asset.renderEligibility === "renderable" && asset.storageKind === "local_file") {
      if (!asset.bundleRelativePath) {
        ctx.addIssue({
          code: "custom",
          path: ["bundleRelativePath"],
          message: "Renderable local_file assets require bundleRelativePath.",
        });
      }
      if (!asset.sha256) {
        ctx.addIssue({
          code: "custom",
          path: ["sha256"],
          message: "Renderable local_file assets require sha256 checksum.",
        });
      }
    }
    if (asset.storageKind === "external_url" && !asset.externalUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["externalUrl"],
        message: "Assets with storageKind 'external_url' must specify externalUrl.",
      });
    }
    if (asset.storageKind === "inline_text" && asset.inlineText === null) {
      ctx.addIssue({
        code: "custom",
        path: ["inlineText"],
        message: "Assets with storageKind 'inline_text' must specify inlineText.",
      });
    }
  });

export const CreatorHandoffV1Schema = z
  .strictObject({
    contractVersion: z.literal("creator-handoff.v1"),
    handoffId: NonEmptyStringSchema,
    exportedAt: IsoDatetimeSchema,
    sourceSystem: z.strictObject({
      app: z.literal("gagan-creator-os"),
      appVersion: NonEmptyStringSchema,
      schemaVersion: NonEmptyStringSchema,
    }),

    approvalGate: z.strictObject({
      mode: RunModeSchema,
      approvalRecordId: NonEmptyStringSchema.nullable(),
      reviewCycleId: NonEmptyStringSchema.nullable(),
      decision: z.enum(["approved", "changes_requested", "pending"]).nullable(),
      approvedAt: IsoDatetimeSchema.nullable(),
      materialFingerprint: NonEmptyStringSchema.nullable(),
      snapshotHashes: z.record(z.string(), NonEmptyStringSchema).nullable(),
      attestation: ApprovalAttestationV1Schema.nullable(),
    }),

    contentItem: z.strictObject({
      id: NonEmptyStringSchema,
      title: NonEmptyStringSchema,
      topic: NonEmptyStringSchema,
      pillarCategory: NonEmptyStringSchema.nullable(),
      contentFormat: NonEmptyStringSchema,
      targetPlatforms: z.array(PlatformTargetSchema).min(1),
      language: LanguageSchema,
      targetDurationSec: z.number().finite().positive().nullable(),
      workflowMode: NonEmptyStringSchema.nullable(),
    }),

    creativeIntent: z.strictObject({
      briefId: NonEmptyStringSchema.nullable(),
      creativeDirectionNotes: z.string().nullable(),
      styleProfile: StyleProfileSummarySchema.nullable(),
      formatTemplate: FormatTemplateSummarySchema.nullable(),
    }),

    script: z.strictObject({
      draftId: NonEmptyStringSchema,
      versionId: NonEmptyStringSchema,
      versionNumber: z.number().int().positive(),
      selectedHook: z.string().nullable(),
      selectedEnding: z.string().nullable(),
      ctaText: z.string().nullable(),
      estimatedDurationSec: z.number().finite().positive().nullable(),
      tone: NonEmptyStringSchema.nullable(),
      fullScriptText: z.string(),
      sections: z.array(HandoffScriptSectionSchema).min(1),
    }),

    productionPlan: z.strictObject({
      id: NonEmptyStringSchema,
      versionNumber: z.number().int().positive(),
      title: NonEmptyStringSchema,
      linkedScriptVersionId: NonEmptyStringSchema,
      segments: z.array(HandoffSegmentSchema).min(1),
    }),

    narrationInput: z.strictObject({
      sourceMode: z.enum(["supplied_audio", "external_timing", "tts_pending"]),
      audioAssetId: NonEmptyStringSchema.nullable(),
      externalTimingAssetId: NonEmptyStringSchema.nullable(),
      speakerType: z.enum(["human", "authorized_clone", "ai_tts", "none"]),
      declaredLanguage: LanguageSchema,
    }),

    audioPreferences: z.strictObject({
      bgmAssetId: NonEmptyStringSchema.nullable(),
      sfxAssets: z.array(
        z.strictObject({
          assetId: NonEmptyStringSchema,
          triggerSegmentId: NonEmptyStringSchema.nullable(),
          hint: z.string().nullable(),
        })
      ),
      captionsEnabled: z.boolean(),
    }),

    assets: z.array(HandoffAssetSchema),

    requestedOutput: z.strictObject({
      productionProfileId: NonEmptyStringSchema,
      stylePackIdOverride: NonEmptyStringSchema.optional(),
    }),
  })
  .superRefine((handoff, ctx) => {
    if (handoff.productionPlan.linkedScriptVersionId !== handoff.script.versionId) {
      ctx.addIssue({
        code: "custom",
        path: ["productionPlan", "linkedScriptVersionId"],
        message: "productionPlan.linkedScriptVersionId must match script.versionId.",
      });
    }

    const assetIds = new Set(handoff.assets.map((a) => a.assetId));
    if (handoff.narrationInput.sourceMode === "supplied_audio") {
      if (!handoff.narrationInput.audioAssetId || !assetIds.has(handoff.narrationInput.audioAssetId)) {
        ctx.addIssue({
          code: "custom",
          path: ["narrationInput", "audioAssetId"],
          message: "narrationInput.audioAssetId must reference an entry in assets[] for sourceMode 'supplied_audio'.",
        });
      }
    }
    if (handoff.narrationInput.sourceMode === "external_timing") {
      if (
        !handoff.narrationInput.externalTimingAssetId ||
        !assetIds.has(handoff.narrationInput.externalTimingAssetId)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["narrationInput", "externalTimingAssetId"],
          message: "narrationInput.externalTimingAssetId must reference an entry in assets[] for sourceMode 'external_timing'.",
        });
      }
    }

    if (handoff.audioPreferences.bgmAssetId && !assetIds.has(handoff.audioPreferences.bgmAssetId)) {
      ctx.addIssue({
        code: "custom",
        path: ["audioPreferences", "bgmAssetId"],
        message: "audioPreferences.bgmAssetId must reference an entry in assets[].",
      });
    }

    for (let i = 0; i < handoff.audioPreferences.sfxAssets.length; i++) {
      const sfx = handoff.audioPreferences.sfxAssets[i]!;
      if (!assetIds.has(sfx.assetId)) {
        ctx.addIssue({
          code: "custom",
          path: ["audioPreferences", "sfxAssets", i, "assetId"],
          message: "audioPreferences.sfxAssets[].assetId must reference an entry in assets[].",
        });
      }
    }

    const att = handoff.approvalGate.attestation;
    if (att) {
      if (att.boundRefs.contentItemId !== handoff.contentItem.id) {
        ctx.addIssue({
          code: "custom",
          path: ["approvalGate", "attestation", "boundRefs", "contentItemId"],
          message: "attestation.boundRefs.contentItemId does not match contentItem.id.",
        });
      }
      if (att.boundRefs.scriptVersionId !== handoff.script.versionId) {
        ctx.addIssue({
          code: "custom",
          path: ["approvalGate", "attestation", "boundRefs", "scriptVersionId"],
          message: "attestation.boundRefs.scriptVersionId does not match script.versionId.",
        });
      }
      if (att.boundRefs.productionPlanId !== handoff.productionPlan.id) {
        ctx.addIssue({
          code: "custom",
          path: ["approvalGate", "attestation", "boundRefs", "productionPlanId"],
          message: "attestation.boundRefs.productionPlanId does not match productionPlan.id.",
        });
      }
      if (
        handoff.approvalGate.approvalRecordId &&
        att.approvalRecordId !== handoff.approvalGate.approvalRecordId
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["approvalGate", "attestation", "approvalRecordId"],
          message: "attestation.approvalRecordId does not match approvalGate.approvalRecordId.",
        });
      }
      if (
        handoff.approvalGate.materialFingerprint &&
        att.boundRefs.materialFingerprint !== handoff.approvalGate.materialFingerprint
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["approvalGate", "attestation", "boundRefs", "materialFingerprint"],
          message: "attestation.boundRefs.materialFingerprint does not match approvalGate.materialFingerprint.",
        });
      }
    }
  });
export type CreatorHandoffV1 = z.infer<typeof CreatorHandoffV1Schema>;

export interface HandoffApprovalInspectionResult {
  runMode: "approved_production" | "draft_preview";
  metadataPresent: boolean;
  hasSignedAttestationEnvelope: boolean;
  attestationStatus: "unverified_unsigned" | "verification_failed" | "not_applicable_draft";
  reason: string;
}

/**
 * Evaluates declarative approval metadata vs trust-boundary status without performing
 * cryptographic signature verification (which belongs to Reel Engine Stage 4).
 *
 * Notice: Even when `decision === "approved"` and `materialFingerprint` is present,
 * this helper never claims `attestationStatus === "verified"` because metadata alone
 * is not proof of authenticity.
 */
export function inspectHandoffApprovalBoundary(
  handoff: CreatorHandoffV1
): HandoffApprovalInspectionResult {
  const gate = handoff.approvalGate;

  if (gate.mode === "draft_preview") {
    return {
      runMode: "draft_preview",
      metadataPresent: Boolean(gate.approvalRecordId && gate.materialFingerprint),
      hasSignedAttestationEnvelope: Boolean(gate.attestation?.signature),
      attestationStatus: "not_applicable_draft",
      reason: "Explicit draft_preview mode does not establish approved production trust.",
    };
  }

  const metadataPresent = Boolean(
    gate.approvalRecordId &&
      gate.reviewCycleId &&
      gate.decision === "approved" &&
      gate.materialFingerprint
  );

  if (!metadataPresent) {
    return {
      runMode: "approved_production",
      metadataPresent: false,
      hasSignedAttestationEnvelope: Boolean(gate.attestation?.signature),
      attestationStatus: "verification_failed",
      reason: "approved_production handoff is missing required approval metadata or 'approved' decision.",
    };
  }

  const att = gate.attestation;
  if (!att || !att.signature || !att.signatureAlgorithm) {
    return {
      runMode: "approved_production",
      metadataPresent: true,
      hasSignedAttestationEnvelope: false,
      attestationStatus: "unverified_unsigned",
      reason:
        "Declarative approval metadata is present, but no signed attestation is attached; cryptographic verification belongs to Stage 4.",
    };
  }

  return {
    runMode: "approved_production",
    metadataPresent: true,
    hasSignedAttestationEnvelope: true,
    attestationStatus: "unverified_unsigned",
    reason:
      "Signed attestation envelope is well-formed structurally, but cryptographic verification is not yet enabled (Stage 4).",
  };
}
