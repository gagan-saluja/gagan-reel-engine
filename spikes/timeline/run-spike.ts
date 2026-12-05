import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { compileTimeline } from "./compiler.js";
import type { MockProductionSpecV1Spike } from "./types.js";

const ROOT = process.cwd();
const FIXTURE_PATH = resolve(ROOT, "fixtures/timeline/mock-infographic-reel.v1.json");
const OUT_DIR = resolve(ROOT, "out/spike-timeline");
mkdirSync(OUT_DIR, { recursive: true });

const raw = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as MockProductionSpecV1Spike;

const run1 = compileTimeline(raw);
const run2 = compileTimeline(raw);

if (!run1.ok || !run1.ir || !run1.canonicalJson || !run1.irHash) {
  console.error("Compilation failed:", run1.diagnostics);
  process.exit(1);
}

const deterministicMatch = run1.canonicalJson === run2.canonicalJson && run1.irHash === run2.irHash;
if (!deterministicMatch) {
  console.error("Determinism check FAILED!");
  process.exit(1);
}

writeFileSync(resolve(OUT_DIR, "compiled-timeline-ir.json"), JSON.stringify(run1.ir, null, 2), "utf8");
writeFileSync(resolve(OUT_DIR, "compiled-timeline-ir.canonical.json"), run1.canonicalJson, "utf8");
writeFileSync(
  resolve(OUT_DIR, "determinism-report.json"),
  JSON.stringify(
    {
      schemaVersion: run1.ir.schemaVersion,
      compilerVersion: run1.ir.compilerVersion,
      inputContentHash: run1.ir.provenance.inputContentHash,
      run1Hash: run1.irHash,
      run2Hash: run2.irHash,
      identical: deterministicMatch,
      totalFrames: run1.ir.outputProfile.totalFrames,
      totalAudioSamples: run1.ir.outputProfile.totalAudioSamples,
      sceneCount: run1.ir.scenes.length,
      captionCount: run1.ir.captions.length,
      audioClipCount: run1.ir.audioClips.length,
      segmentToSceneMap: run1.ir.provenance.segmentToSceneMap,
      sceneToSegmentMap: run1.ir.provenance.sceneToSegmentMap,
      diagnostics: run1.diagnostics,
    },
    null,
    2
  ),
  "utf8"
);

console.log("=== Stage 0.6 Timeline Compiler Spike ===");
console.log("Determinism verified:", { run1Hash: run1.irHash, run2Hash: run2.irHash, identical: deterministicMatch });
console.log("Total frames:", run1.ir.outputProfile.totalFrames, "Total samples:", run1.ir.outputProfile.totalAudioSamples);
console.log("Segment -> Scene map:", run1.ir.provenance.segmentToSceneMap);
console.log("Scene -> Segment map:", run1.ir.provenance.sceneToSegmentMap);
console.log("Diagnostics:", run1.diagnostics);
