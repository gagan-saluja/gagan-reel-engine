# Speech Fixtures (`fixtures/speech/`)

Each speech fixture lives in its own folder under `fixtures/speech/<fixture-id>/` and contains:

1. `fixture.json` — Metadata (`id`, `language`, `targetDurationSec`, `audioStatus`, `audioCandidates[]`, `glossary[]`, `notes`).
2. `script.txt` — Exact reference narration script (UTF-8).
3. Optional local audio (`audio.wav` and/or `audio.mp3`, gitignored) — Drop a 20–30s recording into the fixture folder (or configure `audioCandidates`) and re-run the Stage 0.4 benchmark runner.

## Current Fixture Availability

| Fixture ID | Language | Reference Script | Audio Status |
|---|---|---|---|
| `en-whatsapp-agent` | English (`en`) | Included | Available in `tmp/speech/en-whatsapp-agent.{wav,mp3}` (`35.46s`, extracted read-only from `ai-reel-engine` reference asset) |
| `hi-ai-workflow` | Hindi (`hi`) | Included | **Missing user recording** — place `audio.wav` or `audio.mp3` in `fixtures/speech/hi-ai-workflow/` |
| `hinglish-local-pipeline` | Hinglish (`hi`/`en` code-switched) | Included | **Missing user recording** — place `audio.wav` or `audio.mp3` in `fixtures/speech/hinglish-local-pipeline/` |

No synthetic tones or silent audio are used as speech substitutes.
