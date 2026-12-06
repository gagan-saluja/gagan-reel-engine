#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EngineError } from "../core/errors.js";
import { computeFileSha256, ingestLocalAsset } from "../assets/index.js";
import { LocalEnergyBeatProvider, FfmpegLocalAudioEnhancer } from "../audio/index.js";
import { openEngineDatabase, runMigrations } from "../db/index.js";
import { AssetRepository } from "../db/repositories/asset-repo.js";
import { IntelligenceRepository } from "../db/repositories/intelligence-repo.js";
import { JobRepository } from "../db/repositories/job-repo.js";
import { ProjectRepository } from "../db/repositories/project-repo.js";
import {
  DeterministicReframingFocusProvider,
  FfmpegLocalMediaAnalyzer,
  TARGET_ASPECT_DIMENSIONS,
  analyzeAndCacheMediaAsset,
  buildProviderCapabilityReport,
  planAssetReframe,
} from "../intelligence/index.js";
import type { TargetAspectRatio } from "../contracts/index.js";
import { recoverInterruptedRenderJobs } from "../render/index.js";
import {
  cancelCreatorHandoffJob,
  getCreatorHandoffStatus,
  importCreatorHandoffBundle,
  resolveHandoffBundleDir,
  runCreatorHandoffPipeline,
} from "../handoff/index.js";

interface ParsedArgs {
  command: string | null;
  flags: Map<string, string | boolean>;
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : null;
  const startIdx = command ? 1 : 0;
  const flags = new Map<string, string | boolean>();

  for (let i = startIdx; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) continue;
    const eqIdx = token.indexOf("=");
    if (eqIdx > 2) {
      const k = token.slice(2, eqIdx);
      const v = token.slice(eqIdx + 1);
      flags.set(k, v);
    } else {
      const k = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(k, next);
        i++;
      } else {
        flags.set(k, true);
      }
    }
  }
  return { command, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === "string" ? val : undefined;
}

function getBoolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  return flags.get(key) === true || flags.get(key) === "true";
}

function writeJsonOutput(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

export async function runReelEngineCli(argv: readonly string[]): Promise<number> {
  const { command, flags } = parseCliArgs(argv);
  const handoffDir = resolve(
    getStringFlag(flags, "handoff-dir") ?? process.env.HANDOFF_DIR?.trim() ?? "./data/handoff"
  );
  const dataDir = resolve(
    getStringFlag(flags, "data-dir") ?? process.env.ENGINE_DATA_DIR?.trim() ?? "./data"
  );
  const dbPath = getStringFlag(flags, "db-path") ?? process.env.ENGINE_DB_PATH?.trim();

  if (!command || command === "--help" || command === "help") {
    writeJsonOutput({
      ok: true,
      commands: [
        "import",
        "render",
        "status",
        "cancel",
        "recover",
        "capabilities",
        "analyze",
        "reframe",
        "beats",
      ],
    });
    return 0;
  }

  const { db } = openEngineDatabase({ dataDir, ...(dbPath ? { dbPath } : {}) });
  try {
    runMigrations(db);
    const projectRepo = new ProjectRepository(db);
    const assetRepo = new AssetRepository(db);
    const jobRepo = new JobRepository(db);

    const resolveBundle = (): string => {
      const explicitBundle = getStringFlag(flags, "bundle");
      if (explicitBundle) return resolve(explicitBundle);
      const handoffId = getStringFlag(flags, "handoff-id");
      if (!handoffId) {
        throw new EngineError({
          code: "ERR_SCHEMA_INVALID",
          category: "validation",
          stage: "handoff_ingest",
          retryable: false,
          message: "Missing required --bundle <dir> or --handoff-id <id> option.",
        });
      }
      return resolveHandoffBundleDir(handoffDir, handoffId);
    };

    if (command === "import") {
      const bundleDir = resolveBundle();
      const res = await importCreatorHandoffBundle({
        db,
        projectRepo,
        assetRepo,
        bundleDir,
        dataDir,
        attestationOptions: {
          allowUnverifiedUnsignedApproved: getBoolFlag(flags, "allow-unverified-approved"),
        },
        allowTtsPendingAsNoNarration: !getBoolFlag(flags, "no-tts-pending"),
      });
      writeJsonOutput({
        ok: true,
        command: "import",
        duplicate: res.duplicate,
        handoffId: res.handoff.handoffId,
        projectId: res.project.id,
        specSnapshotId: res.specSnapshot.id,
        attestationStatus: res.attestationStatus,
        manifestSha256: res.manifestSha256,
      });
      return 0;
    }

    if (command === "render") {
      const bundleDir = resolveBundle();
      const remotionEntryPoint = resolve(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "remotion",
        "index.ts"
      );
      const res = await runCreatorHandoffPipeline({
        db,
        bundleDir,
        handoffDir,
        dataDir,
        remotionEntryPoint,
        attestationOptions: {
          allowUnverifiedUnsignedApproved: getBoolFlag(flags, "allow-unverified-approved"),
        },
        allowTtsPendingAsNoNarration: !getBoolFlag(flags, "no-tts-pending"),
        executeRender: !getBoolFlag(flags, "no-execute"),
        retryIfFailedOrCancelled: getBoolFlag(flags, "retry"),
      });
      writeJsonOutput({
        ok: res.job.status === "succeeded" || res.job.status === "queued",
        command: "render",
        handoffId: res.imported.handoff.handoffId,
        projectId: res.imported.project.id,
        jobId: res.job.id,
        attemptNumber: res.job.attemptNumber,
        status: res.job.status,
        inboxPath: res.inboxPath,
        result: res.engineResult,
      });
      return res.job.status === "failed" ? 1 : 0;
    }

    if (command === "status") {
      const handoffId = getStringFlag(flags, "handoff-id");
      if (!handoffId) {
        throw new EngineError({
          code: "ERR_SCHEMA_INVALID",
          category: "validation",
          stage: "handoff_ingest",
          retryable: false,
          message: "status command requires --handoff-id <id>.",
        });
      }
      const status = getCreatorHandoffStatus({
        db,
        handoffId,
        dataDir,
        handoffDir,
        writeInboxIfPresent: getBoolFlag(flags, "write-inbox"),
      });
      writeJsonOutput({
        ok: true,
        command: "status",
        handoffId,
        projectId: status.project.id,
        projectStatus: status.project.status,
        job: status.latestJob,
        result: status.engineResult,
        inboxPath: status.inboxPath,
      });
      return 0;
    }

    if (command === "cancel") {
      const handoffId = getStringFlag(flags, "handoff-id");
      if (!handoffId) {
        throw new EngineError({
          code: "ERR_SCHEMA_INVALID",
          category: "validation",
          stage: "job_runner",
          retryable: false,
          message: "cancel command requires --handoff-id <id>.",
        });
      }
      const cancelled = cancelCreatorHandoffJob({
        db,
        handoffId,
        reason: getStringFlag(flags, "reason"),
        dataDir,
        handoffDir,
      });
      writeJsonOutput({
        ok: true,
        command: "cancel",
        handoffId,
        job: cancelled.job,
        result: cancelled.engineResult,
        inboxPath: cancelled.inboxPath,
      });
      return 0;
    }

    if (command === "recover") {
      const recovered = recoverInterruptedRenderJobs({
        jobRepo,
        currentWorkerRunId: `cli_recover_${randomUUID()}`,
        dataDir,
      });
      writeJsonOutput({
        ok: true,
        command: "recover",
        recoveredJobsCount: recovered.recoveredJobs.length,
        recoveredJobIds: recovered.recoveredJobs.map((j) => j.id),
        reconciledJobIds: recovered.reconciled.reconciledJobIds,
      });
      return 0;
    }

    if (command === "capabilities") {
      const capabilities = buildProviderCapabilityReport({
        mediaAnalysis: new FfmpegLocalMediaAnalyzer(),
        reframingFocus: new DeterministicReframingFocusProvider(),
        assetSemanticMatcher: {
          providerId: "deterministic-rule-matcher",
          version: "5.1.0",
          implementationKind: "deterministic_local",
          getAvailability: () => ({
            status: "fully_available_local",
            notes:
              "Deterministic keyword/duration/aspect/reuse B-roll advisor; advisory-only unless explicitly accepted via adviseAssetMatchesForSpec().",
          }),
          scoreMatch: () => ({ semanticScore: 0, reason: "rule_only" }),
        },
        audioEnhancement: new FfmpegLocalAudioEnhancer(),
        beatTempo: new LocalEnergyBeatProvider(),
      });
      writeJsonOutput({
        ok: true,
        command: "capabilities",
        pipelineDefaults: {
          preRenderContentQc: "enabled_by_default",
          postRenderOutputQc: "enabled_by_default",
          silenceCompression: "opt_in (spec.stage5Processing.silenceCompression.enabled)",
          audioEnhancement: "opt_in (spec.stage5Processing.audioEnhancement.enabled)",
          reframing: "opt_in (spec.stage5Processing.reframing.enabled)",
          beatAlignment: "opt_in (spec.stage5Processing.beatAlignment.enabled)",
          assetMatching: "advisory_only (adviseAssetMatchesForSpec)",
        },
        capabilities,
      });
      return 0;
    }

    if (command === "analyze") {
      const intelligenceRepo = new IntelligenceRepository(db);
      let assetId = getStringFlag(flags, "asset-id");
      const sourcePath = getStringFlag(flags, "source");
      if (!assetId && sourcePath) {
        const ingested = await ingestLocalAsset(assetRepo, {
          sourcePath: resolve(sourcePath),
          dataDir,
        });
        assetId = ingested.asset.id;
      }
      if (!assetId) {
        throw new EngineError({
          code: "ERR_SCHEMA_INVALID",
          category: "validation",
          stage: "asset_ingest",
          retryable: false,
          message: "analyze command requires --asset-id <id> or --source <path>.",
        });
      }
      const res = await analyzeAndCacheMediaAsset({
        assetRepo,
        intelligenceRepo,
        assetId,
        dataDir,
        forceReanalyze: getBoolFlag(flags, "force"),
      });
      writeJsonOutput({
        ok: true,
        command: "analyze",
        assetId,
        cacheHit: res.cacheHit,
        analysis: res.analysis,
      });
      return 0;
    }

    if (command === "reframe") {
      const targetAspect = (getStringFlag(flags, "target-aspect") ?? "9:16") as TargetAspectRatio;
      const dims = TARGET_ASPECT_DIMENSIONS[targetAspect] ?? TARGET_ASPECT_DIMENSIONS["9:16"];
      const sourceW = Number(getStringFlag(flags, "width") ?? 1920);
      const sourceH = Number(getStringFlag(flags, "height") ?? 1080);
      const fx = getStringFlag(flags, "focal-x");
      const fy = getStringFlag(flags, "focal-y");
      const plan = await planAssetReframe({
        assetId: getStringFlag(flags, "asset-id") ?? "cli_preview",
        sourceWidth: sourceW,
        sourceHeight: sourceH,
        rotationDeg: Number(getStringFlag(flags, "rotation") ?? 0),
        targetAspectRatio: targetAspect,
        targetWidth: dims.width,
        targetHeight: dims.height,
        focalOverridePct:
          fx !== undefined && fy !== undefined
            ? { xPct: Number(fx), yPct: Number(fy) }
            : null,
      });
      writeJsonOutput({ ok: true, command: "reframe", plan });
      return 0;
    }

    if (command === "beats") {
      const sourcePath = getStringFlag(flags, "source");
      if (!sourcePath) {
        throw new EngineError({
          code: "ERR_SCHEMA_INVALID",
          category: "validation",
          stage: "audio_mix",
          retryable: false,
          message: "beats command requires --source <audioPath>.",
        });
      }
      const { sha256 } = await computeFileSha256(resolve(sourcePath));
      const beatProvider = new LocalEnergyBeatProvider();
      const beats = await beatProvider.detectBeats({
        audioPath: resolve(sourcePath),
        assetSha256: sha256,
      });
      writeJsonOutput({ ok: true, command: "beats", beats });
      return 0;
    }

    throw new EngineError({
      code: "ERR_SCHEMA_INVALID",
      category: "validation",
      stage: "handoff_ingest",
      retryable: false,
      message: `Unknown reel-engine CLI command '${command}'. Supported: import, render, status, cancel, recover, capabilities, analyze, reframe, beats.`,
    });
  } catch (err) {
    const code = err instanceof EngineError ? err.code : "ERR_INTERNAL";
    const message = err instanceof Error ? err.message : String(err);
    writeJsonOutput({
      ok: false,
      command,
      errorCode: code,
      errorMessage: message,
    });
    return 1;
  } finally {
    db.close();
  }
}

const isEntrypoint =
  process.argv[1] &&
  resolve(process.argv[1]).toLowerCase() ===
    resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isEntrypoint) {
  runReelEngineCli(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((err) => {
      writeJsonOutput({
        ok: false,
        errorCode: "ERR_INTERNAL",
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      process.exitCode = 1;
    });
}
