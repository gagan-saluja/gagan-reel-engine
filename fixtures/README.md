# Stage 0 Test Fixtures

Lightweight fixture metadata and generator notes for Stage 0 feasibility spikes.

- Generated media files (`*.wav`, `*.mp3`, `*.mp4`, `*.png`) are ignored by `.gitignore` and produced on demand by the spike scripts.
- `spikes/ffmpeg/verify-ffmpeg.ts` generates temporary mixed-media fixtures in `tmp/spike-ffmpeg/fixtures/`.
- `spikes/remotion/render-integrated-demo.ts` generates the synthetic 13s warm harmonic audio bed in `spikes/remotion/public/audio/demo-bed.wav` (gitignored).
