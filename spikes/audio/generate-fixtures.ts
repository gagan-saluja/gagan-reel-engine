import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = process.cwd();
const FIXTURES_DIR = resolve(ROOT, "fixtures/audio");
mkdirSync(FIXTURES_DIR, { recursive: true });

function runFfmpeg(args: string[]) {
  const res = spawnSync("ffmpeg", args, { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg ${args.join(" ")} failed:\n${res.stderr}`);
  }
}

function ffprobeSummary(path: string) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", path],
    { encoding: "utf8" }
  );
  if (res.status !== 0) throw new Error(`ffprobe failed on ${path}`);
  const data = JSON.parse(res.stdout);
  const s = data.streams?.[0] ?? {};
  return {
    file: path,
    codec: s.codec_name,
    sampleRate: Number(s.sample_rate),
    channels: Number(s.channels),
    durationSec: Number(data.format?.duration ?? s.duration),
    sizeBytes: Number(data.format?.size ?? 0),
  };
}

console.log("=== Generating Stage 0.5 Audio Fixtures ===");

// 1. vo-1.wav (4.5s @ 48kHz mono — speech-band amplitude-modulated signal for trimming & ducking tests)
const vo1 = resolve(FIXTURES_DIR, "vo-1.wav");
runFfmpeg([
  "-y",
  "-f", "lavfi",
  "-i",
  "aevalsrc='0.35*(0.55*sin(2*PI*180*t)+0.30*sin(2*PI*360*t)+0.15*sin(2*PI*720*t))*(0.55+0.45*sin(2*PI*4.2*t))':s=48000:d=4.5",
  "-af", "afade=t=in:st=0:d=0.02,afade=t=out:st=4.45:d=0.05",
  "-c:a", "pcm_s16le",
  vo1,
]);

// 2. vo-2.wav (3.0s @ 48kHz mono — distinct higher-formant synthetic VO)
const vo2 = resolve(FIXTURES_DIR, "vo-2.wav");
runFfmpeg([
  "-y",
  "-f", "lavfi",
  "-i",
  "aevalsrc='0.35*(0.55*sin(2*PI*240*t)+0.30*sin(2*PI*480*t)+0.15*sin(2*PI*960*t))*(0.55+0.45*sin(2*PI*5.0*t))':s=48000:d=3.0",
  "-af", "afade=t=in:st=0:d=0.02,afade=t=out:st=2.95:d=0.05",
  "-c:a", "pcm_s16le",
  vo2,
]);

// 3. music-bed.mp3 (15.0s @ 44.1kHz stereo MP3 — deliberately different sample rate)
const musicBed = resolve(FIXTURES_DIR, "music-bed.mp3");
runFfmpeg([
  "-y",
  "-f", "lavfi",
  "-i",
  "aevalsrc='0.22*sin(2*PI*110*t)+0.15*sin(2*PI*164.81*t)+0.12*sin(2*PI*220*t)|0.22*sin(2*PI*110*t)+0.15*sin(2*PI*196*t)+0.12*sin(2*PI*261.63*t)':s=44100:d=15",
  "-c:a", "libmp3lame",
  "-b:a", "192k",
  musicBed,
]);

// 4. Three short SFX (48kHz mono)
const sfx1 = resolve(FIXTURES_DIR, "sfx-1-pop.wav");
runFfmpeg([
  "-y",
  "-f", "lavfi",
  "-i",
  "aevalsrc='0.6*sin(2*PI*(600-1800*t)*t)*exp(-18*t)':s=48000:d=0.25",
  "-c:a", "pcm_s16le",
  sfx1,
]);

const sfx2 = resolve(FIXTURES_DIR, "sfx-2-riser.wav");
runFfmpeg([
  "-y",
  "-f", "lavfi",
  "-i",
  "aevalsrc='0.45*sin(2*PI*(220+1200*t)*t)*(t/0.45)':s=48000:d=0.45",
  "-af", "afade=t=out:st=0.40:d=0.05",
  "-c:a", "pcm_s16le",
  sfx2,
]);

const sfx3 = resolve(FIXTURES_DIR, "sfx-3-impact.wav");
runFfmpeg([
  "-y",
  "-f", "lavfi",
  "-i",
  "aevalsrc='0.75*sin(2*PI*95*t)*exp(-9*t)':s=48000:d=0.40",
  "-c:a", "pcm_s16le",
  sfx3,
]);

// 5. Precision 40ms 1kHz transient marker beep (starts cleanly at sample 0)
const syncBeep = resolve(FIXTURES_DIR, "sync-beep-1khz.wav");
runFfmpeg([
  "-y",
  "-f", "lavfi",
  "-i",
  "aevalsrc='0.85*sin(2*PI*1000*t)':s=48000:d=0.04",
  "-af", "afade=t=in:st=0:d=0.002,afade=t=out:st=0.035:d=0.005",
  "-c:a", "pcm_s16le",
  syncBeep,
]);

const manifest = {
  generatedAt: new Date().toISOString(),
  fixtures: [vo1, vo2, musicBed, sfx1, sfx2, sfx3, syncBeep].map(ffprobeSummary),
};

writeFileSync(resolve(FIXTURES_DIR, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
console.log("Generated fixtures:", manifest.fixtures.map((f) => `${f.file.split(/[/\\]/).pop()} (${f.sampleRate}Hz, ${f.channels}ch, ${f.durationSec}s)`));
