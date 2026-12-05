import assert from "node:assert/strict";
import test from "node:test";
import type { EngineProjectSpecV1, RenderReceiptV1, TimelineIRV1 } from "../../src/contracts/index.js";
import { EngineError } from "../../src/core/errors.js";
import {
  createEngineRepositories,
  openEngineDatabase,
  runMigrations,
} from "../../src/db/index.js";

const SHA_1 = "a".repeat(64);
const SHA_2 = "b".repeat(64);
const SHA_3 = "c".repeat(64);

function setupProjectWithTimeline() {
  const { db } = openEngineDatabase({ dbPath: ":memory:" });
  runMigrations(db);
  const repos = createEngineRepositories(db);

  const project = repos.projects.createProject({
    id: "proj-job-test",
    title: "Job Lifecycle Fixture",
    originKind: "standalone_spec",
    runMode: "draft_preview",
  });

  const specPayload: EngineProjectSpecV1 = {
    schemaVersion: "engine-project-spec.v1",
    projectId: project.id,
    runMode: "draft_preview",
    origin: { kind: "standalone_spec", attestationStatus: "standalone_local" },
    output: {
      productionProfileId: "reel-vertical-1080x1920-30fps",
      stylePackId: "clean-tech-dark",
      language: "en",
    },
    resolvedAssets: {},
    narration: {
      mode: "no_narration",
      audioAssetId: null,
      externalTimingAssetId: null,
      trimStartMs: 0,
      trimEndMs: null,
      scriptSections: [{ sectionKey: "hook", sectionType: "hook", text: "Hi" }],
    },
    segments: [],
    sceneDirectives: [
      {
        directiveId: "dir-1",
        sourceSegmentIds: ["seg-1"],
        sceneType: "hook-kinetic-title",
        timingAnchor: { kind: "explicit_ms", durationMs: 3000 },
        transitionAfter: null,
        props: { headline: "Hi" },
      },
    ],
    audioMix: { bgm: null, sfx: [] },
    captions: { enabled: true, mode: "word_highlight", maxWordsPerLine: 4, maxLinesPerCue: 2 },
  };

  const spec = repos.projects.createSpecSnapshot({
    id: "spec-job-1",
    projectId: project.id,
    spec: specPayload,
  });

  const irPayload: TimelineIRV1 = {
    irVersion: "timeline-ir.v1",
    compilerVersion: "1.0.0",
    determinism: {
      inputContentHash: SHA_1,
      irHash: SHA_2,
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
        sceneId: "scene-1",
        sceneType: "hook-kinetic-title",
        sourceSegmentIds: ["seg-1"],
        startFrame: 0,
        endFrame: 90,
        durationFrames: 90,
        props: { headline: "Hi" },
        transitionIn: null,
        transitionOut: null,
      },
    ],
    captions: [],
    audioClips: [],
    provenance: {
      projectId: project.id,
      runMode: "draft_preview",
      contentItemId: null,
      scriptVersionId: null,
      productionPlanId: null,
      segmentToSceneMap: { "seg-1": ["scene-1"] },
      sceneToSegmentMap: { "scene-1": ["seg-1"] },
    },
    diagnostics: [],
  };

  const timeline = repos.timelines.saveTimeline({
    id: "tl-job-1",
    projectId: project.id,
    specSnapshotId: spec.id,
    ir: irPayload,
  });

  return { db, repos, project, timeline };
}

test("1. Happy-path state machine transitions, receipt + QC checks persistence, and terminal state lock", () => {
  const { db, repos, project, timeline } = setupProjectWithTimeline();
  try {
    const job = repos.jobs.enqueueJob({
      id: "job-happy-1",
      timelineId: timeline.id,
      outputDir: "jobs/job-happy-1",
      nowIso: "2026-12-06T00:00:00.000Z",
    });
    assert.equal(job.status, "queued");
    assert.equal(job.attemptNumber, 1);

    // Skipping steps (queued -> rendering_video) must fail
    assert.throws(
      () =>
        repos.jobs.transitionJobStatus({
          jobId: job.id,
          workerRunId: "worker-1",
          toStatus: "rendering_video",
        }),
      (err: unknown) => err instanceof EngineError
    );

    repos.jobs.claimQueuedJob({
      jobId: job.id,
      workerRunId: "worker-1",
      workerPid: 12345,
      nowIso: "2026-12-06T00:00:01.000Z",
    });

    const steps = [
      "aligning_speech",
      "compiling_timeline",
      "mixing_audio",
      "rendering_video",
      "muxing_av",
      "verifying_qc",
      "succeeded",
    ] as const;

    let sec = 2;
    for (const nextStatus of steps) {
      repos.jobs.transitionJobStatus({
        jobId: job.id,
        workerRunId: "worker-1",
        toStatus: nextStatus,
        nowIso: `2026-12-06T00:00:0${sec}.000Z`,
      });
      sec += 1;
    }

    const done = repos.jobs.getJobById(job.id)!;
    assert.equal(done.status, "succeeded");
    assert.equal(done.progressPct, 100);
    assert.ok(done.finishedAt);

    // Terminal job cannot be cancelled, retried, or advanced
    assert.throws(
      () => repos.jobs.requestCancellation({ jobId: job.id }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_INVALID_STATE_TRANSITION"
    );
    assert.throws(
      () => repos.jobs.createRetryAttempt({ parentJobId: job.id, outputDir: "jobs/job-happy-2" }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_INVALID_STATE_TRANSITION"
    );

    const receiptPayload: RenderReceiptV1 = {
      receiptVersion: "render-receipt.v1",
      jobId: job.id,
      projectId: project.id,
      runMode: "draft_preview",
      creatorOsOrigin: {
        handoffId: null,
        contentItemId: null,
        approvalRecordId: null,
        materialFingerprint: null,
        attestationStatus: "not_applicable_draft",
      },
      determinism: {
        inputContentHash: SHA_1,
        irHash: SHA_2,
        outputVideoSha256: SHA_3,
        outputAudioStemSha256: null,
      },
      environment: {
        nodeVersion: "24.18.0",
        remotionVersion: "4.0.501",
        ffmpegVersion: "9.0.2",
        chromiumVersion: "130.0.0.0",
        speechBackend: null,
        videoEncoder: "libx264",
        audioEncoder: "aac",
        actualAudioInitialPaddingSamples: 1024,
      },
      artifacts: {
        finalMp4Path: "jobs/job-happy-1/final-reel.mp4",
        silentVideoPath: "jobs/job-happy-1/video-silent.mp4",
        mixedAudioPath: "jobs/job-happy-1/audio-master.m4a",
        timelineIrPath: "projects/proj-job-test/timelines/ir.json",
        captionsSrtPath: null,
      },
      metrics: {
        totalFrames: 90,
        expectedDurationMs: 3000,
        fileSizeBytes: 245000,
        stageTimingsMs: { videoRender: 1500 },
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
          { checkType: "frame_count", passed: true, severity: "error", expected: "90", actual: "90" },
          { checkType: "true_peak", passed: true, severity: "error", expected: "<= -1.0 dBTP", actual: "-1.9 dBTP" },
        ],
      },
      completedAt: "2026-12-06T00:00:10.000Z",
    };

    const receipt = repos.jobs.recordReceipt({ receipt: receiptPayload });
    assert.equal(receipt.qcPassed, true);
    assert.equal(repos.jobs.listQcChecksByReceiptId(receipt.id).length, 2);

    // Receipt restricts deletion of parent project/job
    assert.throws(
      () => repos.projects.deleteProject(project.id),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_CONSTRAINT_VIOLATION"
    );

    const events = repos.jobs.listJobEvents(job.id);
    assert.equal(events[0]!.eventType, "job_queued");
    assert.equal(events[events.length - 1]!.eventType, "job_succeeded");
  } finally {
    db.close();
  }
});

test("2. Retry attempts preserve history, stale worker leases are blocked, and PID reuse cannot hijack recovery", () => {
  const { db, repos, project, timeline } = setupProjectWithTimeline();
  try {
    const attempt1 = repos.jobs.enqueueJob({
      id: "job-att-1",
      timelineId: timeline.id,
      outputDir: "jobs/job-att-1",
      nowIso: "2026-12-06T01:00:00.000Z",
    });

    repos.jobs.claimQueuedJob({
      jobId: attempt1.id,
      workerRunId: "worker-run-A",
      workerPid: 4444,
      leaseDurationMs: 10_000,
      nowIso: "2026-12-06T01:00:01.000Z",
    });

    // Stale/wrong worker_run_id (even if workerPid happens to collide after OS PID reuse) is rejected
    assert.throws(
      () =>
        repos.jobs.heartbeatJob({
          jobId: attempt1.id,
          workerRunId: "worker-run-OLD",
          nowIso: "2026-12-06T01:00:05.000Z",
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_STALE_WORKER_LEASE"
    );

    // Simulate worker-run-A crashing; new worker-run-B boots after lease expired (01:00:20) and recovers
    const recovered = repos.jobs.recoverStaleActiveJobs({
      currentWorkerRunId: "worker-run-B",
      nowIso: "2026-12-06T01:00:20.000Z",
    });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]!.status, "failed");
    assert.equal(recovered[0]!.errorCode, "ERR_PROCESS_INTERRUPTED");

    // Late message from zombie worker-run-A cannot mutate recovered terminal job
    assert.throws(
      () =>
        repos.jobs.failJob({
          jobId: attempt1.id,
          workerRunId: "worker-run-A",
          errorCode: "ERR_LATE",
          errorMessage: "Should not overwrite",
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_INVALID_STATE_TRANSITION"
    );

    // Retry creates a new queued attempt referencing attempt 1
    const attempt2 = repos.jobs.createRetryAttempt({
      id: "job-att-2",
      parentJobId: attempt1.id,
      outputDir: "jobs/job-att-2",
      nowIso: "2026-12-06T01:00:21.000Z",
    });
    assert.equal(attempt2.attemptNumber, 2);
    assert.equal(attempt2.parentJobId, attempt1.id);
    assert.equal(attempt2.status, "queued");

    const allProjectJobs = repos.jobs.listJobsByProject(project.id);
    assert.equal(allProjectJobs.length, 2);
    assert.deepEqual(
      repos.jobs.listJobEvents(attempt1.id).map((e) => e.eventType),
      ["job_queued", "worker_claimed", "recovery_interrupted"]
    );
    assert.deepEqual(
      repos.jobs.listJobEvents(attempt2.id).map((e) => e.eventType),
      ["retry_created"]
    );
  } finally {
    db.close();
  }
});

test("3. Cancellation handles both immediate queued cancellation and cooperative active cancellation", () => {
  const { db, repos, timeline } = setupProjectWithTimeline();
  try {
    // Case A: Queued job cancels immediately
    const qJob = repos.jobs.enqueueJob({
      id: "job-cancel-q",
      timelineId: timeline.id,
      outputDir: "jobs/job-cancel-q",
      nowIso: "2026-12-06T02:00:00.000Z",
    });
    const cancelledQ = repos.jobs.requestCancellation({
      jobId: qJob.id,
      reason: "User aborted before start",
      nowIso: "2026-12-06T02:00:01.000Z",
    });
    assert.equal(cancelledQ.status, "cancelled");
    assert.equal(cancelledQ.cancelRequested, true);

    // Case B: Retry from cancelled queued job -> claim -> request active cancel -> cooperative ack
    const activeJob = repos.jobs.createRetryAttempt({
      id: "job-cancel-active",
      parentJobId: qJob.id,
      outputDir: "jobs/job-cancel-active",
      nowIso: "2026-12-06T02:00:02.000Z",
    });
    repos.jobs.claimQueuedJob({
      jobId: activeJob.id,
      workerRunId: "worker-c",
      workerPid: 7777,
      nowIso: "2026-12-06T02:00:03.000Z",
    });

    const cancelPending = repos.jobs.requestCancellation({
      jobId: activeJob.id,
      reason: "User requested cancel during active run",
      nowIso: "2026-12-06T02:00:04.000Z",
    });
    assert.equal(cancelPending.status, "ingesting_assets");
    assert.equal(cancelPending.cancelRequested, true);

    const finalizedCancel = repos.jobs.acknowledgeCancellation({
      jobId: activeJob.id,
      workerRunId: "worker-c",
      nowIso: "2026-12-06T02:00:05.000Z",
    });
    assert.equal(finalizedCancel.status, "cancelled");

    const evTypes = repos.jobs.listJobEvents(activeJob.id).map((e) => e.eventType);
    assert.deepEqual(evTypes, ["retry_created", "worker_claimed", "cancel_requested", "job_cancelled"]);
  } finally {
    db.close();
  }
});

test("4. Current worker heartbeat succeeds while stale workers are rejected on active transitions, cancel ack, and failJob", () => {
  const { db, repos, timeline } = setupProjectWithTimeline();
  try {
    const job = repos.jobs.enqueueJob({
      id: "job-lease-guard",
      timelineId: timeline.id,
      outputDir: "jobs/job-lease-guard",
      nowIso: "2026-12-06T03:00:00.000Z",
    });

    const claimed = repos.jobs.claimQueuedJob({
      jobId: job.id,
      workerRunId: "worker-live",
      workerPid: 9001,
      leaseDurationMs: 10_000,
      nowIso: "2026-12-06T03:00:01.000Z",
    });
    assert.equal(claimed.leaseExpiresAt, "2026-12-06T03:00:11.000Z");

    // Current worker heartbeat succeeds and extends lease
    const hb = repos.jobs.heartbeatJob({
      jobId: job.id,
      workerRunId: "worker-live",
      leaseDurationMs: 20_000,
      nowIso: "2026-12-06T03:00:05.000Z",
    });
    assert.equal(hb.leaseHeartbeatAt, "2026-12-06T03:00:05.000Z");
    assert.equal(hb.leaseExpiresAt, "2026-12-06T03:00:25.000Z");

    // Stale worker is rejected on heartbeat, status transition, cancel ack, and active failJob
    assert.throws(
      () =>
        repos.jobs.heartbeatJob({
          jobId: job.id,
          workerRunId: "worker-stale",
          nowIso: "2026-12-06T03:00:06.000Z",
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_STALE_WORKER_LEASE"
    );

    assert.throws(
      () =>
        repos.jobs.transitionJobStatus({
          jobId: job.id,
          workerRunId: "worker-stale",
          toStatus: "aligning_speech",
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_STALE_WORKER_LEASE"
    );

    assert.throws(
      () =>
        repos.jobs.acknowledgeCancellation({
          jobId: job.id,
          workerRunId: "worker-stale",
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_STALE_WORKER_LEASE"
    );

    assert.throws(
      () =>
        repos.jobs.failJob({
          jobId: job.id,
          workerRunId: "worker-stale",
          errorCode: "ERR_STALE",
          errorMessage: "Must not fail job owned by worker-live",
        }),
      (err: unknown) => err instanceof EngineError && err.code === "ERR_DB_STALE_WORKER_LEASE"
    );

    // Job remains healthy and owned by worker-live, and prior events are preserved
    const stillLive = repos.jobs.getJobById(job.id)!;
    assert.equal(stillLive.status, "ingesting_assets");
    assert.equal(stillLive.workerRunId, "worker-live");
    assert.deepEqual(
      repos.jobs.listJobEvents(job.id).map((e) => e.eventType),
      ["job_queued", "worker_claimed", "heartbeat"]
    );
  } finally {
    db.close();
  }
});
