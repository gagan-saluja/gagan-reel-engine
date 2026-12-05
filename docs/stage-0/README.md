# Stage 0 Feasibility Baseline & Verification Report

This document records the Stage 0.1–0.3 environment baseline, locked dependency versions, Spike A (Remotion), Spike B (FFmpeg/FFprobe), and the integrated vertical infographic demonstration inside `gagan-reel-engine`.

---

## 1. Environment Baseline

Verified on host workstation:

| Component | Verified Value | Notes |
|---|---|---|
| **Operating System** | Windows 11 Home (`win32`, `10.0.26200`, `x64`) | Target local runtime |
| **CPU** | AMD Ryzen 9 5900HX with Radeon Graphics (16 logical cores) | Verified via Node `os.cpus()` |
| **Memory** | 15.41 GB total physical RAM (4.68 GB free during baseline check) | Keep render concurrency bounded (`<= 2`) |
| **Node.js** | `v24.18.0` | Built-in `node:sqlite` (`DatabaseSync`) verified |
| **npm** | `11.16.0` (`corepack 0.35.0`; `pnpm` not installed) | |
| **Git** | `2.43.0.windows.1` | Initialized locally in this repository |
| **Python** | `3.14.6` (`C:\Python314\python.exe`, `pip 26.1.2`), `3.12.1`, `uv 0.11.7` | `3.14.6` has `whisper 20250625`, `torch 2.14.1+cpu` (`cuda: False`), `PIL 12.3.0`; `faster_whisper` not installed |
| **FFmpeg / FFprobe** | `9.0.2-full_build-www.gyan.dev` (WinGet) | Includes `loudnorm`, `ebur128`, `libx264`, `aac`, and `--enable-whisper` |
| **Browser Binary** | Remotion Chrome Headless Shell (`149.0.7790.0` `win64`) | Downloaded to `node_modules/.remotion/` |

---

## 2. Exact Installed Package Versions

Locked in `package.json` and verified via `npx remotion versions`:

| Package | Installed Version | Role |
|---|---|---|
| `remotion` | `4.0.501` | Core declarative video composition runtime |
| `@remotion/cli` | `4.0.501` | Remotion Studio & CLI composition inspection |
| `@remotion/renderer` | `4.0.501` | Programmatic `renderMedia()` and `renderStill()` |
| `@remotion/bundler` | `4.0.501` | Programmatic `bundle()` |
| `@remotion/fonts` | `4.0.501` | Deterministic local font loading (`loadFont`) |
| `@remotion/transitions` | `4.0.501` | `TransitionSeries`, `slide`, `fade` |
| `@remotion/player` | `4.0.501` | Browser preview player compatibility |
| `react` | `18.3.1` | Locked React baseline |
| `react-dom` | `18.3.1` | Matching React DOM |
| `@fontsource/plus-jakarta-sans` | `5.3.0` | Bundled Latin WOFF2 font weights (`400`, `600`, `700`, `800`) |
| `typescript` | `5.8.2` | Type checking (`devDependency`) |
| `tsx` | `4.19.3` | TypeScript runner for spike scripts (`devDependency`) |
| `@types/react` / `@types/react-dom` | `18.3.12` / `18.3.1` | Type definitions (`devDependency`) |
| `@types/node` | `^24.0.0` | Node 24 type definitions (`devDependency`) |

---

## 3. Installation & Reproduction Commands

```bash
# Install locked npm packages
npm install

# Ensure Remotion's Chrome Headless Shell is present
npx remotion browser ensure

# Verify Remotion package alignment and TypeScript compilation
npx remotion versions
npm run typecheck

# Start Remotion Studio interactively (opens browser preview)
npm run studio:spike

# Run automated Remotion Studio + composition visibility check
npm run spike:studio

# Run Spike A (Remotion programmatic render, FFprobe, and frame-150 parity check)
npm run spike:remotion

# Run Spike B (FFmpeg/FFprobe mixed media, 30fps normalization, muxing, loudnorm, ebur128)
npm run spike:ffmpeg

# Render and master the integrated 13s vertical infographic demo
npm run demo:integrated
```

---

## 4. Results & Verified Evidence

### 4.1 Spike A — Remotion (`InfographicSpike`, 1080×1920 @ 30fps, 360 frames / 12.0s)
- **Studio Startup & Visibility (`npm run spike:studio`)**:
  - `npx remotion compositions` discovered `InfographicSpike` (`30fps`, `1080x1920`, `360 frames / 12.00 sec`) and `IntegratedReelDemo` (`30fps`, `1080x1920`, `390 frames / 13.00 sec`).
  - Remotion Studio started on `http://127.0.0.1:3110/` in `4320 ms`, returned HTTP `200`, and served both composition IDs inside its Webpack bundle.
- **Programmatic Render (`npm run spike:remotion`)**:
  - `bundle()`: `1336 ms`
  - `renderMedia()` (`concurrency=2`, `codec="h264"`, `crf=18`, `pixelFormat="yuv420p"`, `imageFormat="jpeg"`): `17626 ms` -> `out/spike-remotion/infographic-spike.mp4` (`1,117,362` bytes)
  - `renderStill()` (frame `150`, PNG): `554 ms` -> `out/spike-remotion/frame-150-still.png`
  - Process memory (`process.memoryUsage()`): start `110.3 MB` RSS (`25.8 MB` heap) -> end `308.3 MB` RSS (`51.1 MB` heap) *(excluding Chromium child process RSS)*.
- **FFprobe Verification**:
  - Video stream: `h264 (High)`, `1080x1920`, SAR `1:1`, DAR `9:16`, `r_frame_rate=30/1`, `avg_frame_rate=30/1`, `nb_frames=360`, `duration=12.000000s`.
  - Audio stream: `aac (LC)`, `48000 Hz`, `stereo`, `duration=12.053333s` (Remotion default silent audio padding).
- **Preview vs. Final MP4 Parity (Frame `150`)**:
  - `byteExact`: `false` (expected).
  - `SSIM (All)`: `0.981168` (`R=0.970459`, `G=0.988866`, `B=0.984180`).
  - `PSNR (average)`: `36.927557 dB` (`r=36.20 dB`, `g=39.69 dB`, `b=35.83 dB`).
  - **Cause of difference**: `renderStill()` emits lossless full-range RGB PNG, whereas `renderMedia()` renders intermediate JPEG frames (`imageFormat: "jpeg"`), converts to 8-bit `yuv420p` chroma subsampling (`4:2:0`), and compresses with H.264 `crf=18`. Visually, bundled `PlusJakartaSansSpike` typography (`400`/`600`/`700`/`800`), layout, and gradients match cleanly.

### 4.2 Spike B — FFmpeg & FFprobe (`npm run spike:ffmpeg`)
- **All 16 required steps passed (`exitCode=0`)**:
  - Generated and `ffprobe`-inspected mixed inputs: 24fps `720x1280` MP4, `48kHz` `-22 dBFS` WAV, `44.1kHz` MP3, and `1080x1920` PNG.
  - Extracted 16kHz mono `pcm_s16le` WAV (`53 ms`, verified `16000 Hz`, `1 ch`, `3.0s`).
  - Normalized 24fps `720x1280` MP4 -> `30fps` `1080x1920` CFR `libx264` (`842 ms`, using `-fps_mode cfr`).
  - Muxed normalized 30fps video + mixed WAV/MP3 audio (`amix`, AAC `192k`, `-movflags +faststart`, `186 ms`).
  - Encoded PNG image + WAV to 2s 30fps MP4 (`573 ms`).
  - Mastered audio via `loudnorm=I=-14:TP=-1.2:LRA=7` + `-movflags +faststart` (`220 ms`).
  - Verified mastered output (`out/spike-ffmpeg/mastered-14lufs.mp4`): `1080x1920`, `30/1 fps`, `90 frames`, `ebur128` integrated loudness `-14.0 LUFS`, true peak `-7.9 dBFS`, `faststart=true` (`moov` at byte `32`, `mdat` at byte `4661`).
- **Optional Hardware Encoder Experiments (inside sandbox)**:
  - `h264_amf`: failed (`exit 3165764104`, `CreateComponent(AMFVideoEncoderVCE_AVC) failed with error 30`).
  - `h264_nvenc`: failed (`exit 4294967295`, `Cannot load nvcuda.dll`).
  - `h264_qsv`: failed (`exit 2981409195`, `Error creating a MFX session: -9`).
  - CPU `libx264` is confirmed reliable and remains the guaranteed baseline.

### 4.3 Integrated Vertical Infographic Demo (`npm run demo:integrated`)
- Composition `IntegratedReelDemo`: `1080×1920 @ 30fps`, `390 frames` (`13.00s`), featuring hook headline, 3 animated infographic cards with progress bars, `slide` + `fade` transitions via `@remotion/transitions`, synthetic 13s warm harmonic audio bed (`demo-bed.wav` with fades), and neutral closing frame.
- Timings: `bundleMs=1590 ms`, `renderMs=18850 ms` (`concurrency=2`), FFmpeg `-14 LUFS` master + faststart `815 ms`.
- Output (`out/integrated-demo/demo-final.mp4`, `1,430,127` bytes):
  - Video: `h264 (High)`, `1080x1920`, `30/1 fps`, `390 frames`, `13.000000s`.
  - Audio: `aac (LC)`, `48000 Hz`, stereo, `13.100000s`.
  - `ebur128`: integrated loudness `-14.0 LUFS`, LRA `0.3 LU`, true peak `-7.9 dBFS`.
  - `faststart`: `true` (`moov` at byte `32`, `mdat` at byte `16210`).

---

## 5. Known Limitations & Compatibility Notes

1. **FFmpeg 9.0.2 Removed `-vsync`**: Deprecated `-vsync cfr` fails in FFmpeg 9.0.2 (`Unrecognized option 'vsync'`). Use `-fps_mode cfr` instead.
2. **Windows `npm warn allow-scripts` for `esbuild`**: `npm install` warned that `esbuild` postinstall scripts were not auto-approved under npm 11's `allow-scripts` policy, though `tsx` and Remotion bundler executed without error in our environment. Monitor if clean machines fail on `esbuild` binary resolution.
3. **Remotion `4.0.501` Localhost Socket Requirement**: Remotion Studio and headless Chromium rendering communicate over `127.0.0.1` WebSockets, which fail with `EACCES` inside restricted sandboxes unless local loopback is permitted.
4. **CPU Encoding Only Verified**: Hardware encoders (`h264_amf`, `h264_nvenc`, `h264_qsv`) failed in the sandboxed FFmpeg probe; `libx264` is the verified baseline.
5. **Visual Editor / `@remotion/player` Runtime Mount Not Tested Yet**: `@remotion/player@4.0.501` is installed and version-aligned, but interactive browser embedding will be tested in later stages.
6. **Speech Alignment Not Tested Yet**: FFmpeg 9.0.2 includes `--enable-whisper`, and `openai-whisper 20250625` is installed on Python 3.14 (`+cpu`), but speech transcription/alignment benchmarks belong to Spike C.
