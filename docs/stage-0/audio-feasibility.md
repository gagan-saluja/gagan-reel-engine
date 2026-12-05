# Stage 0.5 — Multi-Track Audio Mixing & Frame-Exact A/V Synchronisation Report

> **Scope**: Isolated Stage 0.5 feasibility experiments under `spikes/audio/`, `fixtures/audio/`, and `out/spike-audio/`. Neither `gagan-creator-os` nor `ai-reel-engine` was modified.

---

## 1. Fixtures & Test Configurations

Generated deterministically via [generate-fixtures.ts](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/audio/generate-fixtures.ts) (`fixtures/audio/`):

| Fixture | Format & Rate | Channels | Duration | Role in Tests |
|---|---|---|---|---|
| `vo-1.wav` | PCM `s16le`, `48000 Hz` | Mono | `4.50s` | Trimmed (`trimStart=250ms`, `dur=3500ms`) at `start=500ms` |
| `vo-2.wav` | PCM `s16le`, `48000 Hz` | Mono | `3.00s` | Starts at `6000ms` (creates `2.0s` gap for ducking restoration + overlap variant) |
| `music-bed.mp3` | MP3 `192 kbps`, `44100 Hz` | Stereo | `15.00s` | Continuous bed testing `44.1kHz -> 48kHz` resampling, ducking, and fades |
| `sfx-1-pop.wav`, `sfx-2-riser.wav`, `sfx-3-impact.wav` | PCM `s16le`, `48000 Hz` | Mono | `0.25s–0.45s` | Boundary SFX cues at `500ms`, `5550ms`, and `6000ms` |
| `sync-beep-1khz.wav` | PCM `s16le`, `48000 Hz` | Mono | `0.04s` | `1 kHz` transient marker scheduled at frames `15, 135, 168, 198, 330` |
| `en-whatsapp-agent.wav` *(local real recording)* | PCM `s16le`, `48000/16000 Hz` | Mono | `35.46s` (`12s` slice) | Real human-narrated mix check (`mix-real-human-vo.m4a`) |

Visual marker composition ([SyncMarkerReel.tsx](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/audio/src/SyncMarkerReel.tsx)): `1080×1920 @ 30fps`, `360 frames` (`12.000s`), `@remotion/transitions` `slide` transition across frames `174..186`, and full-frame white flash (`YAVG ~252`) strictly on frames `15` (early), `135` (mid), `168` (pre-transition), `198` (post-transition), and `330` (late).

---

## 2. Multi-Track FFmpeg Mixing Results (`npm run spike:audio:mix`)

All assertions in [verify-mixing.ts](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/audio/verify-mixing.ts) passed using [ffmpeg-mixer.ts](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/audio/ffmpeg-mixer.ts) (`aresample=48000`, `aformat=stereo`, `atrim`, `afade`, `adelay`, `amix(normalize=0)`, `sidechaincompress` / piecewise `volume`, two-pass `loudnorm` `I=-14:TP=-1.2:LRA=7`):

| Test Case | Format | Integrated LUFS | LRA (LU) | True Peak (dBTP) | Max Volume (dB) | Render Time |
|---|---|---|---|---|---|---|
| Sidechain ducking + 2-pass `loudnorm` | WAV | `-14.0` | `5.1` | `-1.9` | `-1.9` | `546 ms` |
| Sidechain ducking + 2-pass `loudnorm` | M4A (AAC 192k) | `-14.0` | `5.1` | `-1.9` | `-1.9` | `668 ms` |
| Envelope ducking (`volume='if(between(...))'`) | WAV | `-14.0` | `4.0` | `-1.2` | `-1.2` | `831 ms` |
| Overlapping VO clips (`masterVolume=0.85`) | WAV | `-14.0` | `6.1` | `-2.7` | `-2.7` | `560 ms` |
| Real human VO + music + SFX | M4A (AAC 192k) | `-13.9` | `0.2` | `-3.3` | `-3.3` | `631 ms` |

- **Ducking & Fade Verification (Sidechain WAV)**: Active VO window (`1.0–3.5s`) measured `-15.4 dB` mean RMS; pause window (`4.3–5.3s`, music restored) measured `-21.6 dB`; fade-out tail (`11.7–12.0s`) measured `-91.0 dB` (clean fade to silence).
- **Mute Verification**: Muting VO dropped the `1.0–3.5s` window RMS from `-21.8 dB` to `-28.9 dB` (`7.1 dB` drop, music-only remaining).

---

## 3. Frame-Exact A/V Synchronisation Measurements (`npm run spike:audio:sync`)

- **Video flash measurement**: FFmpeg `signalstats` (`YAVG > 170`) detected exact white flash frames `15, 135, 168, 198, 330` (`YAVG 251.97–252.06`) in both Approach A and Approach C.
- **Audio transient measurement**: Decoded MP4 audio to `48000 Hz` mono `pcm_s16le` WAV and detected `1 kHz` Goertzel energy onset (`5 ms` / `240`-sample window, `1 ms` / `48`-sample hop, `30%` local peak threshold across `3` consecutive hops).

### Approach A (Remotion-Only Audio) vs. Approach C (Hybrid Remotion Video + FFmpeg Audio)

| Marker Frame | Scheduled (ms) | Visual Flash (ms) | Approach A Audio Onset (ms) | Approach A Delta | Approach C Audio Onset (ms) | Approach C Delta |
|---|---|---|---|---|---|---|
| `15` (Start) | `500.00` | `500.00` (f15) | `541.00` (`25,968` smp) | **`+41.00 ms` (`+1.23f`) FAIL** | `498.00` (`23,904` smp) | **`-2.00 ms` (`-0.06f`) PASS** |
| `135` (Mid) | `4500.00` | `4500.00` (f135) | `4541.00` (`217,968` smp) | **`+41.00 ms` (`+1.23f`) FAIL** | `4498.00` (`215,904` smp) | **`-2.00 ms` (`-0.06f`) PASS** |
| `168` (Pre-Trans) | `5600.00` | `5600.00` (f168) | `5641.00` (`270,768` smp) | **`+41.00 ms` (`+1.23f`) FAIL** | `5597.00` (`268,656` smp) | **`-3.00 ms` (`-0.09f`) PASS** |
| `198` (Post-Trans) | `6600.00` | `6600.00` (f198) | `6641.00` (`318,768` smp) | **`+41.00 ms` (`+1.23f`) FAIL** | `6597.00` (`316,656` smp) | **`-3.00 ms` (`-0.09f`) PASS** |
| `330` (End) | `11000.00` | `11000.00` (f330) | `11041.00` (`529,968` smp) | **`+41.00 ms` (`+1.23f`) FAIL** | `10998.00` (`527,904` smp) | **`-2.00 ms` (`-0.06f`) PASS** |

### Why Approach A Lagged by `+41 ms` (`+1.23 Frames`)
`ffprobe` revealed the exact root cause:
- **Approach A (Remotion internal audio)**: `audio.nbFrames = 565`, **`initialPadding = 0`**, `audio.durationSec = 12.053333` vs `video.durationSec = 12.000000`. Without MP4 edit-list priming metadata (`initialPadding`), the AAC encoder's priming samples (~`1024–2048` samples = `21.3–42.7 ms`) remain uncompensated at the start of the decoded audio stream, shifting every transient late by `+41 ms` (`> ±1 frame`).
- **Approach C (Hybrid FFmpeg audio + mux)**: `audio.nbFrames = 564`, **`initialPadding = 1024`**, `audio.durationSec = 12.000000`, `formatDurationSec = 12.000000`. Decoders strip the priming packet properly, yielding `-2 to -3 ms` (`< 0.1` frame) alignment across the entire timeline.
- *Important distinction*: These measurements establish **timeline scheduling accuracy** and **rendered A/V stream transient alignment** (`±0.09 frames`). Subjective **perceived audiovisual synchronisation** (and playback offset variation across mobile social players) was not human-evaluated in this automated test.

---

## 4. Clock & Duration Design Findings ([clock.ts](file:///C:/Users/gagan/Desktop/gagan-reel-engine/spikes/audio/clock.ts))

1. **Master Visual Clock = Integer Frames (`fps = 30`)**: Sequential scene spans use integer frame accumulation (`compileIntegerFrameSpans`), eliminating floating-point `durationSec` drift across arbitrary scene counts (`5/5` unit tests pass in `clock.test.ts`).
2. **Audio Events = Integer Samples / Milliseconds (`48000 Hz`)**: At `30 fps` and `48000 Hz`, `1 video frame = 1600 audio samples` exact. However, audio cues (Whisper word timestamps, SFX, speech trims) occur at sub-frame millisecond/sample precision (`msToSamples(ms, 48000)`). FFmpeg `adelay` and `atrim` accept millisecond/sample offsets without forcing audio cuts to snap `±16.67 ms` to frame boundaries.
3. **AAC Packet Framing & True-Peak Overshoot**:
   - **AAC framing**: AAC-LC encodes in `1024`-sample packets (`21.333 ms` at `48 kHz`). Properly muxed AAC sets `initialPadding = 1024` so container duration reports `12.000000s` (as in Approach C) rather than `12.053333s` (as in Approach A).
   - **AAC encoding true-peak overshoot**: In `approach-c-hybrid-final.mp4`, mastering an intermediate WAV to `-1.2 dBTP` and *then* encoding to lossy AAC `192 kbps` raised `truePeakDbtp` from `-1.2` to **`-0.5 dBTP`** on sharp `1 kHz` step transients (`integratedLufs = -14.3`). **Fix**: Encode directly to `.m4a` AAC inside the two-pass `loudnorm` step (which verified `-1.9 dBTP` in `verify-mixing.ts`), or target `TP=-2.0` on intermediate PCM stems before AAC encoding.

---

## 5. Architecture Comparison & MVP Recommendation

| Dimension | Remotion-Only Audio (Approach A) | FFmpeg-Only Audio Mix (Approach B) | Hybrid Remotion Video + FFmpeg Audio (Approach C) |
|---|---|---|---|
| **A/V Sync** | `+41 ms` (`+1.23f`) lag (`initialPadding=0`) | N/A (audio only) | **`-2 to -3 ms` (`< 0.1f`)** |
| **Mixing Capabilities** | Basic `volume()` callback; no `sidechaincompress` or `loudnorm` | Full (`amix`, `sidechaincompress`, `afade`, `adelay`, 2-pass `loudnorm`) | Full (`amix`, `sidechaincompress`, `afade`, `adelay`, 2-pass `loudnorm`) |
| **Performance** | `14,508 ms` total (no mastering) | `546–831 ms` for 12s 2-pass mix | `13,702 ms` visual + `811 ms` audio + `309 ms` mux = **`14,822 ms`** |
| **Memory** | Node RSS `~304 MB` (+ Chromium) | Minimal FFmpeg process | Node RSS `~304 MB` (+ Chromium, sequential audio/mux) |
| **Reproducibility** | Subject to Chromium WebAudio/AAC mux quirks | Deterministic FFmpeg filtergraph | Deterministic visuals + deterministic audio stem |
| **Preview / Render Parity** | Uses Remotion `<Audio>` in Studio/Player | No visual preview on its own | Studio/`@remotion/player` plays `<Audio>` approximations live; final render uses FFmpeg stem (or preview can stream the mixed FFmpeg stem!) |

### Recommended MVP Architecture: **Approach C — Hybrid (Remotion Visuals + FFmpeg Mastered Audio Stem)**
1. **Visuals**: Remotion renders silent (`muted: true`) `1080×1920 @ 30fps` video using integer-frame spans.
2. **Audio**: FFmpeg builds the multi-track mix (`48000 Hz` stereo) with sub-frame sample/millisecond placement, sidechain/envelope ducking, fades, and two-pass `-14 LUFS / -2.0 dBTP` (or direct AAC `-1.2 dBTP`) mastering.
3. **Mux**: FFmpeg muxes video + mastered audio with `-c:v copy -movflags +faststart`, preserving `initialPadding=1024` and `< 0.1 frame` A/V sync.
4. **Preview Parity Strategy**: For Remotion Studio and future `@remotion/player`, either bind a fast pre-rendered FFmpeg mixed preview WAV (`< 1s` to generate!) as a single `<Audio>` bed for 1:1 preview parity, or fall back to Remotion `<Audio>` components only during interactive scrubbing while final export always uses the FFmpeg stem.

---

## 6. Reproduction Commands

```powershell
npx tsx spikes/audio/generate-fixtures.ts
npm run typecheck
npm run test:audio
npm run spike:audio:mix
npm run spike:audio:sync
```
