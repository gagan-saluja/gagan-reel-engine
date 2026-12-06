import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import {
  CreatorHandoffV1Schema,
  type AttestationStatus,
  type CreatorHandoffV1,
  type EngineProjectSpecV1,
} from "../contracts/index.js";
import {
  computeFileSha256,
  ingestLocalAsset,
  type InspectMediaOptions,
} from "../assets/index.js";
import { EngineError } from "../core/errors.js";
import { sha256Canonical } from "../core/hashing.js";
import { withTransaction, type SqliteDb } from "../db/connection.js";
import type { AssetRepository, MediaKind } from "../db/repositories/asset-repo.js";
import type {
  HandoffImportRecord,
  ProjectRecord,
  ProjectRepository,
  SpecSnapshotRecord,
} from "../db/repositories/project-repo.js";
import {
  verifyHandoffApprovalAttestation,
  type ApprovalAttestationVerificationOptions,
} from "./attestation.js";
import {
  normalizeCreatorHandoffToProjectSpec,
  type IngestedHandoffAsset,
} from "./normalizer.js";

export interface ImportCreatorHandoffBundleOptions {
  db: SqliteDb;
  projectRepo: ProjectRepository;
  assetRepo: AssetRepository;
  bundleDir: string;
  dataDir?: string;
  attestationOptions?: ApprovalAttestationVerificationOptions;
  ffprobeOptions?: InspectMediaOptions;
  allowTtsPendingAsNoNarration?: boolean;
}

export interface ImportCreatorHandoffBundleResult {
  duplicate: boolean;
  manifestSha256: string;
  attestationStatus: AttestationStatus;
  handoff: CreatorHandoffV1;
  project: ProjectRecord;
  handoffImport: HandoffImportRecord;
  specSnapshot: SpecSnapshotRecord;
  ingestedAssetsBySourceId: Map<string, IngestedHandoffAsset>;
}

export function resolveSafeBundleChildPath(bundleDir: string, relpath: string): string {
  if (!relpath || relpath.startsWith("/") || relpath.startsWith("\\") || /^[a-zA-Z]:/.test(relpath)) {
    throw new EngineError({
      code: "ERR_SCHEMA_INVALID",
      category: "validation",
      stage: "handoff_ingest",
      retryable: false,
      message: `Handoff asset path '${relpath}' must be relative to bundleDir.`,
    });
  }
  const normalizedBundleDir = resolve(bundleDir);
  const resolvedTarget = resolve(normalizedBundleDir, relpath);
  const prefix = normalizedBundleDir.endsWith(sep)
    ? normalizedBundleDir
    : `${normalizedBundleDir}${sep}`;
  if (resolvedTarget !== normalizedBundleDir && !resolvedTarget.startsWith(prefix)) {
    throw new EngineError({
      code: "ERR_UNSAFE_CONTRACT_PAYLOAD",
      category: "trust_boundary",
      stage: "handoff_ingest",
      retryable: false,
      message: `Path traversal blocked for handoff bundle path '${relpath}'.`,
    });
  }
  return resolvedTarget;
}

function inferEngineMediaKind(
  asset: CreatorHandoffV1["assets"][number],
  filePath: string
): MediaKind {
  const mime = (asset.mimeType ?? "").toLowerCase();
  const ext = extname(asset.originalFilename || filePath).toLowerCase();

  if (mime.startsWith("audio/") || [".wav", ".mp3", ".m4a", ".aac", ".ogg", ".flac"].includes(ext)) {
    return "audio";
  }
  if (mime.startsWith("video/") || [".mp4", ".mov", ".mkv", ".webm", ".avi"].includes(ext)) {
    return "video";
  }
  if (mime.startsWith("image/") || [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) {
    return "image";
  }
  if (ext === ".srt" || ext === ".vtt" || mime.includes("vtt") || mime.includes("subrip")) {
    return "subtitle";
  }
  if (ext === ".json" || mime === "application/json") {
    return "timing_json";
  }
  if (asset.assetKind === "video") return "video";
  if (asset.assetKind === "image" || asset.assetKind === "screenshot" || asset.assetKind === "brand_asset") {
    return "image";
  }
  if (asset.assetKind === "document") return "document";
  throw new EngineError({
    code: "ERR_UNSUPPORTED_MEDIA_TYPE",
    category: "asset_integrity",
    stage: "handoff_ingest",
    retryable: false,
    message: `Cannot infer supported Reel Engine mediaKind for handoff asset '${asset.assetId}' (kind='${asset.assetKind}', mime='${asset.mimeType ?? "unknown"}').`,
  });
}

function hydrateIngestedAssetsForDuplicate(
  assetRepo: AssetRepository,
  projectId: string,
  handoff: CreatorHandoffV1,
  dataDir: string
): Map<string, IngestedHandoffAsset> {
  const bindings = assetRepo.listProjectAssets(projectId);
  const byKey = new Map(bindings.map((b) => [b.sourceAssetKey, b.asset]));
  const result = new Map<string, IngestedHandoffAsset>();

  for (const hAsset of handoff.assets) {
    if (hAsset.renderEligibility !== "renderable") continue;
    const rec = byKey.get(hAsset.assetId);
    if (!rec) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: `Previously imported handoff '${handoff.handoffId}' is missing bound asset '${hAsset.assetId}'.`,
      });
    }
    result.set(hAsset.assetId, {
      sourceAssetId: hAsset.assetId,
      asset: rec,
      storageAbsPath: resolve(dataDir, rec.storageRelpath),
    });
  }
  return result;
}

export async function importCreatorHandoffBundle(
  options: ImportCreatorHandoffBundleOptions
): Promise<ImportCreatorHandoffBundleResult> {
  const bundleDir = resolve(options.bundleDir);
  const dataDir = resolve(options.dataDir ?? "./data");
  const manifestPath = resolveSafeBundleChildPath(bundleDir, "handoff.manifest.json");

  if (!existsSync(manifestPath)) {
    throw new EngineError({
      code: "ERR_DB_NOT_FOUND",
      category: "validation",
      stage: "handoff_ingest",
      retryable: false,
      message: `Handoff manifest not found at '${manifestPath}'.`,
    });
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new EngineError(
      {
        code: "ERR_SCHEMA_INVALID",
        category: "validation",
        stage: "handoff_ingest",
        retryable: false,
        message: `Invalid JSON in '${manifestPath}'.`,
      },
      { cause: err }
    );
  }

  const parsed = CreatorHandoffV1Schema.safeParse(parsedRaw);
  if (!parsed.success) {
    throw new EngineError({
      code: "ERR_SCHEMA_INVALID",
      category: "validation",
      stage: "handoff_ingest",
      retryable: false,
      message: `CreatorHandoffV1 validation failed: ${parsed.error.message}`,
    });
  }
  const handoff = parsed.data;
  const { sha256: manifestSha256 } = sha256Canonical(handoff);

  // Check duplicate vs conflicting manifest BEFORE creating/mutating anything
  const existingImport = options.projectRepo.getHandoffImportByHandoffId(handoff.handoffId);
  if (existingImport) {
    if (existingImport.manifestSha256 !== manifestSha256) {
      throw new EngineError({
        code: "ERR_DB_CONSTRAINT_VIOLATION",
        category: "database",
        stage: "handoff_ingest",
        retryable: false,
        message: `Conflicting re-submission for handoffId '${handoff.handoffId}': manifest SHA-256 '${manifestSha256}' differs from previously imported '${existingImport.manifestSha256}'. Export a new handoffId instead.`,
        details: {
          handoffId: handoff.handoffId,
          existingManifestSha256: existingImport.manifestSha256,
          incomingManifestSha256: manifestSha256,
        },
      });
    }

    const existingProject = options.projectRepo.getProjectById(existingImport.projectId);
    if (!existingProject || !existingProject.activeSpecId) {
      throw new EngineError({
        code: "ERR_DB_NOT_FOUND",
        category: "database",
        stage: "handoff_ingest",
        retryable: false,
        message: `Existing handoff '${handoff.handoffId}' project '${existingImport.projectId}' is missing or incomplete.`,
      });
    }
    const existingSpec = options.projectRepo.getSpecSnapshotById(existingProject.activeSpecId);
    if (!existingSpec) {
      throw new EngineError({
        code: "ERR_DB_NOT_FOUND",
        category: "database",
        stage: "handoff_ingest",
        retryable: false,
        message: `Existing active spec '${existingProject.activeSpecId}' was not found.`,
      });
    }

    return {
      duplicate: true,
      manifestSha256,
      attestationStatus: existingImport.attestationStatus,
      handoff,
      project: existingProject,
      handoffImport: existingImport,
      specSnapshot: existingSpec,
      ingestedAssetsBySourceId: hydrateIngestedAssetsForDuplicate(
        options.assetRepo,
        existingProject.id,
        handoff,
        dataDir
      ),
    };
  }

  // Enforce approval & cryptographic attestation boundary before ingesting
  const verification = verifyHandoffApprovalAttestation(handoff, options.attestationOptions);

  // Pre-validate every renderable asset path & SHA-256 on disk before touching SQLite
  const renderableSources: Array<{
    asset: CreatorHandoffV1["assets"][number];
    sourcePath: string;
    mediaKind: MediaKind;
  }> = [];

  for (const hAsset of handoff.assets) {
    if (hAsset.renderEligibility !== "renderable") {
      continue;
    }
    if (hAsset.storageKind !== "local_file" || !hAsset.bundleRelativePath || !hAsset.sha256) {
      throw new EngineError({
        code: "ERR_UNMATERIALIZED_RENDER_URL",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: `Renderable asset '${hAsset.assetId}' must be materialized locally with bundleRelativePath and sha256.`,
      });
    }

    const sourcePath = resolveSafeBundleChildPath(bundleDir, hAsset.bundleRelativePath);
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      throw new EngineError({
        code: "ERR_ASSET_MISSING",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: `Handoff asset file missing at '${sourcePath}' for assetId '${hAsset.assetId}'.`,
      });
    }

    const { sha256: actualSha } = await computeFileSha256(sourcePath);
    if (actualSha !== hAsset.sha256) {
      throw new EngineError({
        code: "ERR_ASSET_SHA256_MISMATCH",
        category: "asset_integrity",
        stage: "handoff_ingest",
        retryable: false,
        message: `Handoff asset '${hAsset.assetId}' SHA-256 mismatch: expected '${hAsset.sha256}', actual '${actualSha}'.`,
      });
    }

    renderableSources.push({
      asset: hAsset,
      sourcePath,
      mediaKind: inferEngineMediaKind(hAsset, sourcePath),
    });
  }

  // Ingest content-addressed assets (outside project transaction cleanly)
  const ingestedAssetsBySourceId = new Map<string, IngestedHandoffAsset>();
  for (const entry of renderableSources) {
    const res = await ingestLocalAsset(options.assetRepo, {
      sourcePath: entry.sourcePath,
      expectedMediaKind: entry.mediaKind,
      expectedSha256: entry.asset.sha256 ?? undefined,
      dataDir,
      ffprobeOptions: options.ffprobeOptions,
    });
    ingestedAssetsBySourceId.set(entry.asset.assetId, {
      sourceAssetId: entry.asset.assetId,
      asset: res.asset,
      storageAbsPath: res.storageAbsPath,
    });
  }

  // Determine deterministic role for project_assets binding
  const segAssetRoleMap = new Map<string, string>();
  for (const seg of handoff.productionPlan.segments) {
    for (const link of seg.assetLinks) {
      if (!segAssetRoleMap.has(link.assetId)) {
        segAssetRoleMap.set(link.assetId, link.roleKind);
      }
    }
  }
  if (handoff.narrationInput.audioAssetId) {
    segAssetRoleMap.set(handoff.narrationInput.audioAssetId, "narration_audio");
  }
  if (handoff.narrationInput.externalTimingAssetId) {
    segAssetRoleMap.set(handoff.narrationInput.externalTimingAssetId, "external_timing");
  }
  if (handoff.audioPreferences.bgmAssetId) {
    segAssetRoleMap.set(handoff.audioPreferences.bgmAssetId, "bgm");
  }
  for (const sfx of handoff.audioPreferences.sfxAssets) {
    if (!segAssetRoleMap.has(sfx.assetId)) {
      segAssetRoleMap.set(sfx.assetId, "sfx");
    }
  }

  const projectId = `proj_${handoff.handoffId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const spec: EngineProjectSpecV1 = normalizeCreatorHandoffToProjectSpec({
    handoff,
    projectId,
    attestationStatus: verification.attestationStatus,
    ingestedAssetsBySourceId,
    allowTtsPendingAsNoNarration: options.allowTtsPendingAsNoNarration,
  });

  // Commit project, handoff_import, project_assets bindings, and active spec_snapshot atomically
  return withTransaction(options.db, () => {
    const project = options.projectRepo.createProject({
      id: projectId,
      title: handoff.contentItem.title,
      originKind: "creator_os_handoff",
      runMode: handoff.approvalGate.mode,
      creatorContentItemId: handoff.contentItem.id,
      status: "created",
    });

    const handoffImport = options.projectRepo.recordHandoffImport({
      projectId: project.id,
      handoff,
      attestationStatus: verification.attestationStatus,
    });

    for (const [sourceAssetId, ingested] of ingestedAssetsBySourceId.entries()) {
      options.assetRepo.bindAssetToProject({
        projectId: project.id,
        assetId: ingested.asset.id,
        sourceAssetKey: sourceAssetId,
        roleKind: segAssetRoleMap.get(sourceAssetId) ?? "reference",
      });
    }

    const specSnapshot = options.projectRepo.createSpecSnapshot({
      projectId: project.id,
      spec,
      activate: true,
    });

    return {
      duplicate: false,
      manifestSha256,
      attestationStatus: verification.attestationStatus,
      handoff,
      project: options.projectRepo.getProjectById(project.id)!,
      handoffImport,
      specSnapshot,
      ingestedAssetsBySourceId,
    };
  });
}
