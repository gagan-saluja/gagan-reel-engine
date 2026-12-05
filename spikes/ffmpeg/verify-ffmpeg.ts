import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { resolve } from "node:path";

interface CommandRecord {
  name: string;
  command: string;
  exitCode: number | null;
  durationMs: number;
  passed: boolean;
  optional?: boolean;
  notes?: string;
  stdoutTail?: string;
  stderrTail?: string;
}

const ROOT = process.cwd();
const FIXTURES_DIR = resolve(ROOT, "tmp/spike-ffmpeg/fixtures");
const OUT_DIR = resolve(ROOT, "out/spike-ffmpeg");

mkdirSync(FIXTURES_DIR, { recursive: true });
mkdirSync(OUT_DIR, { recursive: true });

const records: CommandRecord[] = [];

function runCmd(
  name: string,
  bin: string,
  args: string[],
  options: { optional?: boolean; notes?: string } = {}
): { exitCode: number | null; stdout: string; stderr: string; durationMs: number } {
  const start = performance.now();
  const res = spawnSync(bin, args, { encoding: "utf8" });
  const durationMs = Math.round(performance.now() - start);
  const exitCode = res.status;
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  const passed = exitCode === 0;

  records.push({
    name,
    command: `${bin} ${args.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")}`,
    exitCode,
    durationMs,
    passed,
    optional: options.optional,
    notes: options.notes,
    stdoutTail: stdout.trim().split(/\r?\n/).slice(-12).join("\n"),
    stderrTail: stderr.trim().split(/\r?\n/).slice(-12).join("\n"),
  });

  if (!passed && !options.optional) {
    throw new Error(`Step "${name}" failed (exit ${exitCode}):\n${stderr}`);
  }
  return { exitCode, stdout, stderr, durationMs };
}

function ffprobeJson(filePath: string, name: string): Record<string, unknown> {
  const res = runCmd(name, "ffprobe", [
    "-v",
    "error",
    "-show_format",
    "-show_streams",
    "-of",
    "json",
    filePath,
  ]);
  return JSON.parse(res.stdout) as Record<string, unknown>;
}

/** Checks whether the MP4 'moov' box appears before 'mdat' (faststart). */
function checkFaststartMoovBeforeMdat(filePath: string): { moovOffset: number | null; mdatOffset: number | null; faststart: boolean } {
  const size = statSync(filePath).size;
  const fd = openSync(filePath, "r");
  const buf = Buffer.alloc(8);
  let offset = 0;
  let moovOffset: number | null = null;
  let mdatOffset: number | null = null;

  try {
    while (offset + 8 <= size) {
      readSync(fd, buf, 0, 8, offset);
      const boxSize = buf.readUInt32BE(0);
      const boxType = buf.toString("ascii", 4, 8);
      if (boxType === "moov" && moovOffset === null) moovOffset = offset;
      if (boxType === "mdat" && mdatOffset === null) mdatOffset = offset;
      if (boxSize < 8) break;
      offset += boxSize;
    }
  } finally {
    closeSync(fd);
  }
  return {
    moovOffset,
    mdatOffset,
    faststart: moovOffset !== null && mdatOffset !== null && moovOffset < mdatOffset,
  };
}

function parseEbur128Summary(stderr: string): { integratedLufs: number | null; lra: number | null; truePeakDbtp: number | null } {
  const iMatch = stderr.match(/Integrated loudness:\s+I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/i);
  const lraMatch = stderr.match(/Loudness range:\s+LRA:\s+(-?\d+(?:\.\d+)?)\s+LU/i);
  const tpMatch = stderr.match(/True peak:\s+Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/i);
  return {
    integratedLufs: iMatch ? Number(iMatch[1]) : null,
    lra: lraMatch ? Number(lraMatch[1]) : null,
    truePeakDbtp: tpMatch ? Number(tpMatch[1]) : null,
  };
}

console.log("=== Stage 0 Spike B: FFmpeg & FFprobe Verification ===");

// 1. Generate small local test fixtures:
// - 24fps 720x1280 MP4 video with 440Hz tone (3s)
// - 48kHz stereo WAV (3s, quiet -22dB)
// - MP3 audio (3s)
// - 1080x1920 PNG image
const inputVideo24 = resolve(FIXTURES_DIR, "input-24fps.mp4");
const inputWav = resolve(FIXTURES_DIR, "input-tone.wav");
const inputMp3 = resolve(FIXTURES_DIR, "input-bed.mp3");
const inputPng = resolve(FIXTURES_DIR, "input-card.png");

runCmd("1a. Generate 24fps MP4 fixture", "ffmpeg", [
  "-y",
  "-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=24:duration=3",
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
  "-c:a", "aac", "-b:a", "128k",
  inputVideo24,
]);

runCmd("1b. Generate WAV fixture (-22 dBFS)", "ffmpeg", [
  "-y",
  "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=3,volume=-22dB",
  "-c:a", "pcm_s16le",
  inputWav,
]);

runCmd("1c. Generate MP3 fixture", "ffmpeg", [
  "-y",
  "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=44100:duration=3,volume=-20dB",
  "-c:a", "libmp3lame", "-b:a", "192k",
  inputMp3,
]);

runCmd("1d. Generate PNG image fixture", "ffmpeg", [
  "-y",
  "-f", "lavfi", "-i", "color=c=#111827:size=1080x1920:duration=1",
  "-frames:v", "1",
  inputPng,
]);

// 2. FFprobe inspection on all 4 mixed input types
const probeVideo24 = ffprobeJson(inputVideo24, "2a. FFprobe MP4 video input");
const probeWav = ffprobeJson(inputWav, "2b. FFprobe WAV audio input");
const probeMp3 = ffprobeJson(inputMp3, "2c. FFprobe MP3 audio input");
const probePng = ffprobeJson(inputPng, "2d. FFprobe PNG image input");

// 3. Audio extraction (16kHz mono PCM WAV from MP4)
const extractedWav = resolve(OUT_DIR, "extracted-16k.wav");
runCmd("3. Extract 16kHz mono WAV from MP4", "ffmpeg", [
  "-y", "-i", inputVideo24,
  "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
  extractedWav,
]);
const probeExtracted = ffprobeJson(extractedWav, "3b. FFprobe extracted 16kHz WAV");

// 4. 30 FPS CFR video normalization + vertical 1080x1920 scale/pad
const normalizedVideo30 = resolve(OUT_DIR, "normalized-30fps.mp4");
runCmd("4. Normalize 24fps MP4 to 30fps 1080x1920 CFR (libx264)", "ffmpeg", [
  "-y", "-i", inputVideo24,
  "-vf", "fps=30,scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2",
  "-fps_mode", "cfr",
  "-an",
  "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
  normalizedVideo30,
]);

// 5. Image-to-video + audio muxing (WAV + MP3 mix) with AAC + faststart
const muxedRaw = resolve(OUT_DIR, "muxed-raw.mp4");
runCmd("5. Mux normalized 30fps video + mixed WAV/MP3 audio (AAC + faststart)", "ffmpeg", [
  "-y",
  "-i", normalizedVideo30,
  "-i", inputWav,
  "-i", inputMp3,
  "-filter_complex", "[1:a]volume=1.0[a1];[2:a]volume=0.35[a2];[a1][a2]amix=inputs=2:duration=first:normalize=0[aout]",
  "-map", "0:v:0",
  "-map", "[aout]",
  "-c:v", "copy",
  "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
  "-movflags", "+faststart",
  muxedRaw,
]);

// 6. Also verify PNG image input encoded to 2s 30fps video + WAV muxed
const imageClip = resolve(OUT_DIR, "image-clip-30fps.mp4");
runCmd("6. Encode PNG image + WAV to 2s 30fps libx264/aac faststart MP4", "ffmpeg", [
  "-y",
  "-loop", "1", "-framerate", "30", "-t", "2", "-i", inputPng,
  "-i", inputWav,
  "-t", "2",
  "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
  "-c:a", "aac", "-b:a", "192k",
  "-movflags", "+faststart",
  imageClip,
]);

// 7. Loudness normalization (-14 LUFS) using loudnorm + faststart
const masteredOut = resolve(OUT_DIR, "mastered-14lufs.mp4");
runCmd("7. Loudness normalize to -14 LUFS (loudnorm + AAC + faststart)", "ffmpeg", [
  "-y", "-i", muxedRaw,
  "-c:v", "copy",
  "-af", "loudnorm=I=-14:TP=-1.2:LRA=7",
  "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
  "-movflags", "+faststart",
  masteredOut,
]);

// 8. Verify output metadata and loudness using ffprobe + ebur128
const probeMastered = ffprobeJson(masteredOut, "8a. FFprobe mastered output");
const eburRes = runCmd("8b. Measure loudness with ebur128", "ffmpeg", [
  "-hide_banner", "-i", masteredOut,
  "-af", "ebur128=peak=true",
  "-f", "null", "-",
]);
const eburMetrics = parseEbur128Summary(eburRes.stderr);
const faststartCheck = checkFaststartMoovBeforeMdat(masteredOut);

// 9. Optional hardware encoder experiments (must NOT fail spike if unavailable)
runCmd("9a. Optional HW encoder probe: h264_amf", "ffmpeg", [
  "-y", "-f", "lavfi", "-i", "color=c=black:s=1080x1920:rate=30:duration=1",
  "-c:v", "h264_amf", "-f", "null", "-",
], { optional: true, notes: "AMD AMF optional hardware encoder experiment" });

runCmd("9b. Optional HW encoder probe: h264_nvenc", "ffmpeg", [
  "-y", "-f", "lavfi", "-i", "color=c=black:s=1080x1920:rate=30:duration=1",
  "-c:v", "h264_nvenc", "-f", "null", "-",
], { optional: true, notes: "NVIDIA NVENC optional hardware encoder experiment" });

runCmd("9c. Optional HW encoder probe: h264_qsv", "ffmpeg", [
  "-y", "-f", "lavfi", "-i", "color=c=black:s=1080x1920:rate=30:duration=1",
  "-c:v", "h264_qsv", "-f", "null", "-",
], { optional: true, notes: "Intel QSV optional hardware encoder experiment" });

const report = {
  executedAt: new Date().toISOString(),
  commands: records,
  probes: {
    inputVideo24: probeVideo24,
    inputWav: probeWav,
    inputMp3: probeMp3,
    inputPng: probePng,
    extractedWav: probeExtracted,
    masteredOut: probeMastered,
  },
  masteredVerification: {
    ebur128: eburMetrics,
    faststart: faststartCheck,
  },
};

const reportPath = resolve(OUT_DIR, "report.json");
writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");

console.log(`Report saved: ${reportPath}`);
console.log("ebur128:", eburMetrics);
console.log("faststart:", faststartCheck);
for (const r of records) {
  console.log(`[${r.passed ? "PASS" : r.optional ? "OPT-FAIL" : "FAIL"}] ${r.name} (exit=${r.exitCode}, ${r.durationMs}ms)`);
}
