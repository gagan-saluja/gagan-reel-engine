# Stage 0.6 Mock Timeline Fixture (`fixtures/timeline/`)

- [mock-infographic-reel.v1.json](file:///C:/Users/gagan/Desktop/gagan-reel-engine/fixtures/timeline/mock-infographic-reel.v1.json) is a **Stage 0.6 spike fixture** (`specVersion: "0.1.0-spike"`), NOT a final Creator OS integration contract.
- Demonstrates a realistic ~18.5-second voiceover-led vertical infographic reel (`1080×1920 @ 30/1 FPS`, `48000 Hz` audio) with:
  - **5 production segments** (`seg-01`..`seg-05`) and **5 script sections** (`sec-01`..`sec-05`).
  - **Case A (1 -> N expansion)**: `seg-02` (`explanation`) expands into **3 engine scenes** (`bp-02a-context`, `bp-02b-stat`, `bp-02c-detail`).
  - **Case B (N -> 1 merge)**: `seg-03` (`comparison_a`) + `seg-04` (`comparison_b`) combine into **1 engine scene** (`bp-03-comparison`).
  - **Synthetic word timings** (`timingOrigin: "synthetic_mock_fixture"`), clearly labeled as synthetic rather than real ASR.
  - **Multi-track audio**: trimmed `vo-part1`, `700 ms` silence gap, `vo-part2`, continuous `music-bed`, sub-frame `120 ms` `sfx-pop`, overlapping `sfx-riser`, and a muted `sfx-muted` clip.
