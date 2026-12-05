import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { alignScriptToWords } from "./align.js";

interface FixtureMeta {
  id: string;
  language: string;
  title: string;
  targetDurationSec: number;
  audioStatus: string;
  audioCandidates: string[];
  glossary?: string[];
  notes?: string;
}

interface WorkerOutput {
  engine: string;
  packageVersion: string;
  torchVersion?: string;
  ctranslate2Version?: string;
  modelName: string;
  computeType: string;
  modelCacheBytes: number | null;
  loadMs: number;
  transcribeMs: number;
  totalMs: number;
  audioDurationSec: number;
  rtf: number | null;
  peakRssMb: number;
  memoryMethod: string;
  detectedLanguage: string | null;
  languageProbability: number | null;
  text: string;
  segments: Array<{ startSec: number; endSec: number; text: string }>;
  words: Array<{ text: string; startSec: number; endSec: number; confidence: number | null }>;
}

const ROOT = process.cwd();
const FIXTURES_DIR = resolve(ROOT, "fixtures/speech");
const OUT_DIR = resolve(ROOT, "out/spike-speech");
const WORKERS_DIR = resolve(ROOT, "spikes/speech/workers");
const OPENAI_PYTHON = "C:\\Python314\\python.exe";
const FASTER_PYTHON = resolve(ROOT, "spikes/speech/.venv/Scripts/python.exe");

mkdirSync(OUT_DIR, { recursive: true });

function runWorker(pythonBin: string, args: string[], outJsonPath: string): WorkerOutput {
  const res = spawnSync(pythonBin, args, { cwd: ROOT, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`Worker failed (${pythonBin} ${args.join(" ")}):\n${res.stderr}\n${res.stdout}`);
  }
  return JSON.parse(readFileSync(outJsonPath, "utf8")) as WorkerOutput;
}

function inspectFfmpegWhisperFilter() {
  const res = spawnSync("ffmpeg", ["-hide_banner", "-h", "filter=whisper"], { encoding: "utf8" });
  const text = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  return {
    availableInBuild: res.status === 0 && text.includes("Filter whisper"),
    hasWordTimestampsOption: /word_timestamps/i.test(text),
    supportedFormats: (text.match(/format\s+<string>.*?\(([^)]+)\)/i)?.[1] ?? "text|srt|json"),
    requiresGgmlModelFile: text.includes("Path to the whisper.cpp model file"),
    notExecutedReason: "No ggml model file downloaded; filter lacks native word_timestamps option.",
  };
}

function main() {
  console.log("=== Stage 0 Spike C: Speech Recognition & Alignment Benchmark ===");
  const ffmpegWhisperInfo = inspectFfmpegWhisperFilter();
  console.log("FFmpeg whisper filter inspection:", ffmpegWhisperInfo);

  const fixtureDirs = readdirSync(FIXTURES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const fixtureReports: Array<Record<string, unknown>> = [];

  for (const dirName of fixtureDirs) {
    const fDir = resolve(FIXTURES_DIR, dirName);
    const meta = JSON.parse(readFileSync(resolve(fDir, "fixture.json"), "utf8")) as FixtureMeta;
    const scriptText = readFileSync(resolve(fDir, "script.txt"), "utf8").trim();

    const availableAudios = meta.audioCandidates
      .map((rel) => resolve(ROOT, rel))
      .filter((abs) => existsSync(abs));

    if (availableAudios.length === 0) {
      console.log(`[SKIP] Fixture "${meta.id}" (${meta.language}): no audio recording found.`);
      fixtureReports.push({
        id: meta.id,
        language: meta.language,
        status: "missing_audio_fixture",
        notes: meta.notes,
        expectedAudioPaths: meta.audioCandidates,
        runs: [],
      });
      continue;
    }

    // Primary benchmark on first available audio (prefer WAV), plus optional secondary container check (MP3)
    const primaryAudio = availableAudios.find((p) => extname(p).toLowerCase() === ".wav") ?? availableAudios[0]!;
    const secondaryMp3 = availableAudios.find((p) => extname(p).toLowerCase() === ".mp3" && p !== primaryAudio);

    const runs: Array<Record<string, unknown>> = [];
    const enginesToRun: Array<{ label: string; python: string; script: string; model: string; audio: string }> = [
      {
        label: "openai-whisper:base(auto-lang)",
        python: OPENAI_PYTHON,
        script: resolve(WORKERS_DIR, "run_openai_whisper.py"),
        model: "base",
        audio: primaryAudio,
      },
      {
        label: "faster-whisper:base-int8(auto-lang)",
        python: FASTER_PYTHON,
        script: resolve(WORKERS_DIR, "run_faster_whisper.py"),
        model: "base",
        audio: primaryAudio,
      },
      {
        label: "faster-whisper:small-int8(auto-lang)",
        python: FASTER_PYTHON,
        script: resolve(WORKERS_DIR, "run_faster_whisper.py"),
        model: "small",
        audio: primaryAudio,
      },
    ];

    if (secondaryMp3) {
      enginesToRun.push({
        label: "faster-whisper:base-int8(mp3-input)",
        python: FASTER_PYTHON,
        script: resolve(WORKERS_DIR, "run_faster_whisper.py"),
        model: "base",
        audio: secondaryMp3,
      });
    }

    for (const runSpec of enginesToRun) {
      const safeName = `${meta.id}_${runSpec.label.replace(/[^a-z0-9]+/gi, "-")}.json`;
      const outJson = resolve(OUT_DIR, safeName);
      console.log(`Running ${runSpec.label} on ${meta.id} (${runSpec.audio})...`);
      const workerOut = runWorker(
        runSpec.python,
        ["-u", runSpec.script, "--audio", runSpec.audio, "--model", runSpec.model, "--out", outJson],
        outJson
      );

      const alignment = alignScriptToWords({
        audioDurationSec: workerOut.audioDurationSec,
        referenceScript: scriptText,
        recognizedWords: workerOut.words,
        detectedLanguage: workerOut.detectedLanguage,
        suppliedLanguage: meta.language,
        glossary: meta.glossary,
      });

      const alignOutPath = resolve(OUT_DIR, `${meta.id}_${runSpec.label.replace(/[^a-z0-9]+/gi, "-")}_aligned.json`);
      writeFileSync(alignOutPath, JSON.stringify(alignment, null, 2), "utf8");

      runs.push({
        label: runSpec.label,
        audioFormat: extname(runSpec.audio).slice(1),
        engine: workerOut.engine,
        packageVersion: workerOut.packageVersion,
        modelName: workerOut.modelName,
        computeType: workerOut.computeType,
        modelCacheMb: workerOut.modelCacheBytes ? Number((workerOut.modelCacheBytes / (1024 * 1024)).toFixed(2)) : null,
        loadMs: workerOut.loadMs,
        transcribeMs: workerOut.transcribeMs,
        totalMs: workerOut.totalMs,
        audioDurationSec: workerOut.audioDurationSec,
        rtf: workerOut.rtf,
        peakRssMb: workerOut.peakRssMb,
        memoryMethod: workerOut.memoryMethod,
        detectedLanguage: workerOut.detectedLanguage,
        languageProbability: workerOut.languageProbability,
        segmentCount: workerOut.segments.length,
        wordCount: workerOut.words.length,
        recognizedText: workerOut.text,
        alignmentQuality: alignment.quality,
        pauseCount: alignment.pauses.length,
        warningCount: alignment.warnings.length,
        sampleWarnings: alignment.warnings.slice(0, 6),
      });
    }

    fixtureReports.push({
      id: meta.id,
      language: meta.language,
      status: "benchmarked",
      primaryAudio,
      secondaryAudio: secondaryMp3 ?? null,
      runs,
    });
  }

  const fullReport = {
    executedAt: new Date().toISOString(),
    ffmpegWhisperFilter: ffmpegWhisperInfo,
    fixtures: fixtureReports,
  };

  const reportPath = resolve(OUT_DIR, "benchmark-report.json");
  writeFileSync(reportPath, JSON.stringify(fullReport, null, 2), "utf8");
  console.log(`\nBenchmark report saved: ${reportPath}`);
}

main();
