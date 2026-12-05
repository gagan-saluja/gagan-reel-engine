import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type TrackRole = "vo" | "music" | "sfx" | "video_audio" | "marker";

export interface AudioClipSpec {
  id: string;
  path: string;
  role: TrackRole;
  /** Timeline start in milliseconds (preserved at sample precision, not forced to frames) */
  startMs: number;
  /** Optional trim start inside source file, ms */
  trimStartMs?: number;
  /** Optional trim duration, ms */
  durationMs?: number;
  /** Linear gain multiplier (default 1.0) */
  volume?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
  muted?: boolean;
}

export interface AudioMixOptions {
  totalDurationMs: number;
  sampleRate?: number;
  channels?: number;
  masterVolume?: number;
  ducking?: {
    enabled: boolean;
    mode: "sidechain" | "envelope";
    /** Linear music multiplier while VO is active (for envelope mode, e.g. 0.25) */
    duckVolume?: number;
    /** Base music multiplier when no VO is active */
    normalVolume?: number;
    attackMs?: number;
    releaseMs?: number;
  };
  loudnorm?: {
    enabled: boolean;
    twoPass?: boolean;
    targetI?: number;
    targetTp?: number;
    targetLra?: number;
  };
}

export interface LoudnessMetrics {
  integratedLufs: number | null;
  lra: number | null;
  truePeakDbtp: number | null;
  maxVolumeDb: number | null;
  meanVolumeDb: number | null;
}

function runFfmpeg(args: string[]): { stdout: string; stderr: string; durationMs: number } {
  const t0 = performance.now();
  const res = spawnSync("ffmpeg", args, { encoding: "utf8" });
  const durationMs = Math.round(performance.now() - t0);
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed (exit ${res.status}):\n${args.join(" ")}\n${res.stderr}`);
  }
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", durationMs };
}

export function measureAudioMetrics(audioOrVideoPath: string): LoudnessMetrics {
  const ebur = runFfmpeg([
    "-hide_banner",
    "-i", audioOrVideoPath,
    "-af", "ebur128=peak=true",
    "-f", "null", "-",
  ]);
  const vol = runFfmpeg([
    "-hide_banner",
    "-i", audioOrVideoPath,
    "-af", "volumedetect",
    "-f", "null", "-",
  ]);

  const iMatch = ebur.stderr.match(/Integrated loudness:\s+I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/i);
  const lraMatch = ebur.stderr.match(/Loudness range:\s+LRA:\s+(-?\d+(?:\.\d+)?)\s+LU/i);
  const tpMatch = ebur.stderr.match(/True peak:\s+Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/i);
  const maxMatch = vol.stderr.match(/max_volume:\s+(-?\d+(?:\.\d+)?)\s+dB/i);
  const meanMatch = vol.stderr.match(/mean_volume:\s+(-?\d+(?:\.\d+)?)\s+dB/i);

  return {
    integratedLufs: iMatch ? Number(iMatch[1]) : null,
    lra: lraMatch ? Number(lraMatch[1]) : null,
    truePeakDbtp: tpMatch ? Number(tpMatch[1]) : null,
    maxVolumeDb: maxMatch ? Number(maxMatch[1]) : null,
    meanVolumeDb: meanMatch ? Number(meanMatch[1]) : null,
  };
}

export function measureWindowRmsDb(audioPath: string, startSec: number, durationSec: number): number | null {
  const res = runFfmpeg([
    "-hide_banner",
    "-ss", startSec.toFixed(3),
    "-t", durationSec.toFixed(3),
    "-i", audioPath,
    "-af", "volumedetect",
    "-f", "null", "-",
  ]);
  const m = res.stderr.match(/mean_volume:\s+(-?\d+(?:\.\d+)?)\s+dB/i);
  return m ? Number(m[1]) : null;
}

export function renderMixedAudioStem(params: {
  clips: AudioClipSpec[];
  outputPath: string;
  options: AudioMixOptions;
}): {
  durationMs: number;
  filterGraph: string;
  metrics: LoudnessMetrics;
  loudnormPass1Json?: Record<string, string>;
} {
  const sampleRate = params.options.sampleRate ?? 48000;
  const totalSec = params.options.totalDurationMs / 1000;
  const masterVol = params.options.masterVolume ?? 1.0;

  const activeClips = params.clips.filter((c) => !c.muted && (c.volume ?? 1) > 0);
  mkdirSync(dirname(params.outputPath), { recursive: true });

  const inputs: string[] = [];
  // Input 0: exact-duration silent base canvas at target sampleRate & stereo
  inputs.push("-f", "lavfi", "-i", `anullsrc=channel_layout=stereo:sample_rate=${sampleRate}:d=${totalSec.toFixed(6)}`);

  const filterParts: string[] = [];
  filterParts.push(`[0:a]atrim=duration=${totalSec.toFixed(6)},asetpts=PTS-STARTPTS[base]`);

  const voLabels: string[] = [];
  const musicLabels: string[] = [];
  const otherLabels: string[] = [];

  activeClips.forEach((clip, idx) => {
    const inputIdx = idx + 1;
    inputs.push("-i", clip.path);

    const trimStartSec = (clip.trimStartMs ?? 0) / 1000;
    const trimEndPart =
      clip.durationMs !== undefined ? `:duration=${(clip.durationMs / 1000).toFixed(6)}` : "";
    const delayMs = Math.max(0, Math.round(clip.startMs));
    const vol = clip.volume ?? 1.0;

    const chain: string[] = [
      `aresample=${sampleRate}`,
      "aformat=channel_layouts=stereo",
      `atrim=start=${trimStartSec.toFixed(6)}${trimEndPart}`,
      "asetpts=PTS-STARTPTS",
    ];

    if ((clip.fadeInMs ?? 0) > 0) {
      chain.push(`afade=t=in:st=0:d=${((clip.fadeInMs ?? 0) / 1000).toFixed(6)}`);
    }
    if ((clip.fadeOutMs ?? 0) > 0 && clip.durationMs !== undefined) {
      const fadeDur = (clip.fadeOutMs ?? 0) / 1000;
      const fadeStart = Math.max(0, clip.durationMs / 1000 - fadeDur);
      chain.push(`afade=t=out:st=${fadeStart.toFixed(6)}:d=${fadeDur.toFixed(6)}`);
    }
    if (vol !== 1.0) {
      chain.push(`volume=${vol.toFixed(4)}`);
    }
    if (delayMs > 0) {
      chain.push(`adelay=${delayMs}|${delayMs}`);
    }

    const outLabel = `c${idx}`;
    filterParts.push(`[${inputIdx}:a]${chain.join(",")}[${outLabel}]`);

    if (clip.role === "vo") voLabels.push(`[${outLabel}]`);
    else if (clip.role === "music") musicLabels.push(`[${outLabel}]`);
    else otherLabels.push(`[${outLabel}]`);
  });

  // Mix VO stem first (needed both for final mix and as sidechain key for ducking)
  const mixInputs: string[] = ["[base]"];
  const duckEnabled = Boolean(params.options.ducking?.enabled && voLabels.length > 0 && musicLabels.length > 0);

  if (voLabels.length > 0) {
    if (duckEnabled && params.options.ducking?.mode === "sidechain") {
      // Split VO mix so one copy feeds sidechaincompress and one feeds final amix
      if (voLabels.length === 1) {
        filterParts.push(`${voLabels[0]}asplit=2[vo_mix][vo_sc]`);
      } else {
        filterParts.push(
          `${voLabels.join("")}amix=inputs=${voLabels.length}:duration=longest:normalize=0,asplit=2[vo_mix][vo_sc]`
        );
      }
      mixInputs.push("[vo_mix]");
    } else {
      mixInputs.push(...voLabels);
    }
  }

  if (musicLabels.length > 0) {
    const rawMusic = musicLabels.length === 1 ? musicLabels[0]! : "[music_raw]";
    if (musicLabels.length > 1) {
      filterParts.push(`${musicLabels.join("")}amix=inputs=${musicLabels.length}:duration=longest:normalize=0[music_raw]`);
    }

    if (duckEnabled && params.options.ducking?.mode === "sidechain") {
      const attack = params.options.ducking.attackMs ?? 40;
      const release = params.options.ducking.releaseMs ?? 280;
      filterParts.push(
        `${rawMusic}[vo_sc]sidechaincompress=threshold=0.03:ratio=5:attack=${attack}:release=${release}:makeup=1[music_ducked]`
      );
      mixInputs.push("[music_ducked]");
    } else if (duckEnabled && params.options.ducking?.mode === "envelope") {
      const voClips = activeClips.filter((c) => c.role === "vo");
      const duckVol = params.options.ducking.duckVolume ?? 0.28;
      const normVol = params.options.ducking.normalVolume ?? 1.0;
      const activeExprs = voClips.map((c) => {
        const s = (c.startMs / 1000).toFixed(3);
        const durSec = (c.durationMs ?? 3000) / 1000;
        const e = (c.startMs / 1000 + durSec).toFixed(3);
        return `between(t,${s},${e})`;
      });
      const expr = activeExprs.length > 0 ? `if(${activeExprs.join("+")},${duckVol},${normVol})` : `${normVol}`;
      filterParts.push(`${rawMusic}volume='${expr}':eval=frame[music_ducked]`);
      mixInputs.push("[music_ducked]");
    } else {
      mixInputs.push(rawMusic);
    }
  }

  mixInputs.push(...otherLabels);

  const postMixSteps: string[] = [
    `atrim=duration=${totalSec.toFixed(6)}`,
    "asetpts=PTS-STARTPTS",
  ];
  if (masterVol !== 1.0) {
    postMixSteps.push(`volume=${masterVol.toFixed(4)}`);
  }

  const filterBase = [
    ...filterParts,
    `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:normalize=0,${postMixSteps.join(",")}[pre_norm]`,
  ];

  const isWav = params.outputPath.toLowerCase().endsWith(".wav");
  const codecArgs = isWav
    ? ["-c:a", "pcm_s16le", "-ar", String(sampleRate)]
    : ["-c:a", "aac", "-b:a", "192k", "-ar", String(sampleRate), "-movflags", "+faststart"];

  let loudnormPass1Json: Record<string, string> | undefined;
  let totalDurationMs = 0;

  if (params.options.loudnorm?.enabled) {
    const I = params.options.loudnorm.targetI ?? -14;
    const TP = params.options.loudnorm.targetTp ?? -1.2;
    const LRA = params.options.loudnorm.targetLra ?? 7;

    if (params.options.loudnorm.twoPass) {
      const pass1Graph = `${filterBase.join(";")};[pre_norm]loudnorm=I=${I}:TP=${TP}:LRA=${LRA}:print_format=json[outa]`;
      const p1 = runFfmpeg([
        "-y",
        ...inputs,
        "-filter_complex", pass1Graph,
        "-map", "[outa]",
        "-f", "null", "-",
      ]);
      totalDurationMs += p1.durationMs;
      const jsonMatch = p1.stderr.match(/\{[\s\S]*"input_i"[\s\S]*?\}/);
      if (!jsonMatch) {
        throw new Error(`Failed to parse loudnorm pass-1 JSON:\n${p1.stderr}`);
      }
      loudnormPass1Json = JSON.parse(jsonMatch[0]) as Record<string, string>;
      const lnArgs = [
        `I=${I}`,
        `TP=${TP}`,
        `LRA=${LRA}`,
        `measured_I=${loudnormPass1Json.input_i}`,
        `measured_TP=${loudnormPass1Json.input_tp}`,
        `measured_LRA=${loudnormPass1Json.input_lra}`,
        `measured_thresh=${loudnormPass1Json.input_thresh}`,
        `offset=${loudnormPass1Json.target_offset}`,
        "linear=true",
      ].join(":");
      const pass2Graph = `${filterBase.join(";")};[pre_norm]loudnorm=${lnArgs}[outa]`;
      const p2 = runFfmpeg([
        "-y",
        ...inputs,
        "-filter_complex", pass2Graph,
        "-map", "[outa]",
        ...codecArgs,
        params.outputPath,
      ]);
      totalDurationMs += p2.durationMs;
      return {
        durationMs: totalDurationMs,
        filterGraph: pass2Graph,
        metrics: measureAudioMetrics(params.outputPath),
        loudnormPass1Json,
      };
    } else {
      const singleGraph = `${filterBase.join(";")};[pre_norm]loudnorm=I=${I}:TP=${TP}:LRA=${LRA}[outa]`;
      const p1 = runFfmpeg([
        "-y",
        ...inputs,
        "-filter_complex", singleGraph,
        "-map", "[outa]",
        ...codecArgs,
        params.outputPath,
      ]);
      totalDurationMs += p1.durationMs;
      return {
        durationMs: totalDurationMs,
        filterGraph: singleGraph,
        metrics: measureAudioMetrics(params.outputPath),
      };
    }
  } else {
    const rawGraph = filterBase.join(";").replace("[pre_norm]", "[outa]");
    const p1 = runFfmpeg([
      "-y",
      ...inputs,
      "-filter_complex", rawGraph,
      "-map", "[outa]",
      ...codecArgs,
      params.outputPath,
    ]);
    return {
      durationMs: p1.durationMs,
      filterGraph: rawGraph,
      metrics: measureAudioMetrics(params.outputPath),
    };
  }
}
