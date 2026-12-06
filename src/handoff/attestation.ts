import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ApprovalAttestationV1Schema,
  inspectHandoffApprovalBoundary,
  type ApprovalAttestationV1,
  type AttestationStatus,
  type CreatorHandoffV1,
} from "../contracts/index.js";
import { serializeCanonicalJson } from "../core/canonical-json.js";
import { EngineError } from "../core/errors.js";

export const APPROVAL_ATTESTATION_DOMAIN = "gagan-creator-os/approval-attestation/v1" as const;

export interface ApprovalAttestationVerificationOptions {
  hmacSecret?: string | null;
  /**
   * Explicit opt-in for local development / unsigned handoffs when HMAC verification
   * cannot establish cryptographic authenticity. NEVER produces `verified`; always
   * records `unverified_unsigned` when used for unsigned or keyless approved runs.
   */
  allowUnverifiedUnsignedApproved?: boolean;
}

export interface VerifiedApprovalAttestationResult {
  runMode: "approved_production" | "draft_preview";
  attestationStatus: AttestationStatus;
  reason: string;
}

export interface SignApprovalAttestationInput {
  issuer?: string;
  issuedAt?: string;
  approvalRecordId: string;
  reviewCycleId: string;
  approvedAt: string;
  boundRefs: {
    contentItemId: string;
    scriptVersionId: string;
    productionPlanId: string;
    materialFingerprint: string;
    snapshotHashes: Record<string, string>;
  };
  keyId?: string;
  hmacSecret: string;
}

export function buildApprovalAttestationSigningPayload(att: {
  attestationVersion: "approval-attestation.v1";
  issuer: string;
  issuedAt: string;
  approvalRecordId: string;
  reviewCycleId: string;
  decision: "approved";
  approvedAt: string;
  boundRefs: ApprovalAttestationV1["boundRefs"];
}): string {
  return serializeCanonicalJson({
    domain: APPROVAL_ATTESTATION_DOMAIN,
    attestationVersion: att.attestationVersion,
    issuer: att.issuer,
    issuedAt: att.issuedAt,
    approvalRecordId: att.approvalRecordId,
    reviewCycleId: att.reviewCycleId,
    decision: att.decision,
    approvedAt: att.approvedAt,
    boundRefs: att.boundRefs,
  });
}

export function signApprovalAttestation(input: SignApprovalAttestationInput): ApprovalAttestationV1 {
  if (!input.hmacSecret || !input.hmacSecret.trim()) {
    throw new EngineError({
      code: "ERR_APPROVAL_ATTESTATION_FAILED",
      category: "trust_boundary",
      stage: "handoff_ingest",
      retryable: false,
      message: "Cannot sign ApprovalAttestationV1 without a non-empty HMAC secret.",
    });
  }

  const unsignedEnvelope = {
    attestationVersion: "approval-attestation.v1" as const,
    issuer: input.issuer?.trim() || "gagan-creator-os",
    issuedAt: input.issuedAt ?? input.approvedAt,
    approvalRecordId: input.approvalRecordId,
    reviewCycleId: input.reviewCycleId,
    decision: "approved" as const,
    approvedAt: input.approvedAt,
    boundRefs: input.boundRefs,
  };

  const payload = buildApprovalAttestationSigningPayload(unsignedEnvelope);
  const signature = createHmac("sha256", input.hmacSecret)
    .update(payload, "utf8")
    .digest("hex");

  return ApprovalAttestationV1Schema.parse({
    ...unsignedEnvelope,
    ...(input.keyId ? { keyId: input.keyId } : {}),
    signatureAlgorithm: "hmac-sha256",
    signature,
  });
}

function constantTimeHexEqual(expectedHex: string, actualHex: string): boolean {
  const normExpected = expectedHex.trim().toLowerCase();
  const normActual = actualHex.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(normActual) || normExpected.length !== normActual.length) {
    return false;
  }
  const a = Buffer.from(normExpected, "hex");
  const b = Buffer.from(normActual, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function assertAttestationBindingConsistency(handoff: CreatorHandoffV1): void {
  const gate = handoff.approvalGate;
  const att = gate.attestation;
  if (!att) return;

  if (gate.approvalRecordId && att.approvalRecordId !== gate.approvalRecordId) {
    throw new EngineError({
      code: "ERR_APPROVAL_ATTESTATION_FAILED",
      category: "trust_boundary",
      stage: "handoff_ingest",
      retryable: false,
      message: "Approval attestation approvalRecordId does not match approvalGate.approvalRecordId.",
    });
  }
  if (gate.reviewCycleId && att.reviewCycleId !== gate.reviewCycleId) {
    throw new EngineError({
      code: "ERR_APPROVAL_ATTESTATION_FAILED",
      category: "trust_boundary",
      stage: "handoff_ingest",
      retryable: false,
      message: "Approval attestation reviewCycleId does not match approvalGate.reviewCycleId.",
    });
  }
  if (
    gate.materialFingerprint &&
    att.boundRefs.materialFingerprint !== gate.materialFingerprint
  ) {
    throw new EngineError({
      code: "ERR_APPROVAL_ATTESTATION_FAILED",
      category: "trust_boundary",
      stage: "handoff_ingest",
      retryable: false,
      message: "Approval attestation materialFingerprint does not match approvalGate.materialFingerprint.",
    });
  }
  if (gate.snapshotHashes) {
    const gateCanonical = serializeCanonicalJson(gate.snapshotHashes);
    const attCanonical = serializeCanonicalJson(att.boundRefs.snapshotHashes);
    if (gateCanonical !== attCanonical) {
      throw new EngineError({
        code: "ERR_APPROVAL_ATTESTATION_FAILED",
        category: "trust_boundary",
        stage: "handoff_ingest",
        retryable: false,
        message: "Approval attestation snapshotHashes do not match approvalGate.snapshotHashes.",
      });
    }
  }
}

export function verifyHandoffApprovalAttestation(
  handoff: CreatorHandoffV1,
  options: ApprovalAttestationVerificationOptions = {}
): VerifiedApprovalAttestationResult {
  const boundary = inspectHandoffApprovalBoundary(handoff);
  assertAttestationBindingConsistency(handoff);

  const secret =
    options.hmacSecret !== undefined
      ? options.hmacSecret
      : (process.env.CREATOR_OS_ATTESTATION_HMAC_SECRET?.trim() || null);

  if (handoff.approvalGate.mode === "draft_preview") {
    const att = handoff.approvalGate.attestation;
    if (att?.signatureAlgorithm === "hmac-sha256" && att.signature && secret) {
      const payload = buildApprovalAttestationSigningPayload(att);
      const expected = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
      if (!constantTimeHexEqual(expected, att.signature)) {
        throw new EngineError({
          code: "ERR_APPROVAL_ATTESTATION_FAILED",
          category: "trust_boundary",
          stage: "handoff_ingest",
          retryable: false,
          message: "Draft handoff includes an invalid/tampered approval attestation signature.",
        });
      }
    }
    return {
      runMode: "draft_preview",
      attestationStatus: "not_applicable_draft",
      reason: boundary.reason,
    };
  }

  // approved_production mode
  if (!boundary.metadataPresent) {
    throw new EngineError({
      code: "ERR_APPROVAL_MISSING_OR_STALE",
      category: "trust_boundary",
      stage: "handoff_ingest",
      retryable: false,
      message: boundary.reason,
    });
  }

  const att = handoff.approvalGate.attestation;
  if (att?.signatureAlgorithm === "hmac-sha256" && att.signature) {
    if (secret) {
      const payload = buildApprovalAttestationSigningPayload(att);
      const expected = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
      if (!constantTimeHexEqual(expected, att.signature)) {
        throw new EngineError({
          code: "ERR_APPROVAL_ATTESTATION_FAILED",
          category: "trust_boundary",
          stage: "handoff_ingest",
          retryable: false,
          message: "Approval attestation HMAC-SHA256 signature verification failed.",
        });
      }
      return {
        runMode: "approved_production",
        attestationStatus: "verified",
        reason: "Approved production handoff signature verified via HMAC-SHA256.",
      };
    }

    if (options.allowUnverifiedUnsignedApproved) {
      return {
        runMode: "approved_production",
        attestationStatus: "unverified_unsigned",
        reason:
          "Signed attestation present, but no verification secret is configured; accepted only via explicit unverified dev override.",
      };
    }

    throw new EngineError({
      code: "ERR_APPROVAL_ATTESTATION_FAILED",
      category: "trust_boundary",
      stage: "handoff_ingest",
      retryable: false,
      message:
        "approved_production handoff has signed attestation but CREATOR_OS_ATTESTATION_HMAC_SECRET is not configured for verification.",
    });
  }

  if (options.allowUnverifiedUnsignedApproved) {
    return {
      runMode: "approved_production",
      attestationStatus: "unverified_unsigned",
      reason:
        "Unsigned approved_production handoff accepted only via explicit unverified override (status='unverified_unsigned', never 'verified').",
    };
  }

  throw new EngineError({
    code: "ERR_APPROVAL_ATTESTATION_FAILED",
    category: "trust_boundary",
    stage: "handoff_ingest",
    retryable: false,
    message:
      "approved_production handoff lacks a cryptographically verifiable approval attestation.",
  });
}
