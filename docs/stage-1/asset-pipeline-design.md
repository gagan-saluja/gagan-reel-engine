# Gagan Reel Engine — Stage 1.4 Asset Storage, FFprobe & Consistency Policy

**Stage:** Reel Engine Stage 1.4 — Asset Pipeline  
**Modules:** `src/assets/*` + `AssetRepository` (`src/db/repositories/asset-repo.ts`)

---

## 1. Content-Addressed Storage Layout

All managed assets reside under `<ENGINE_DATA_DIR>` (configurable via `ENGINE_DATA_DIR`, defaulting to `./data`):

```text
<ENGINE_DATA_DIR>/
├── db/
│   └── reel-engine.sqlite
└── assets/
    ├── blobs/
    │   └── <sha256[0..1]>/<sha256>    # Immutable deduplicated bytes (forward-slash storage_relpath)
    ├── probes/
    │   └── <sha256>.json              # Cached ProbedMediaMetadata JSON for media assets
    ├── locks/
    │   └── <sha256>.lock              # Atomic 'wx' cross-process hash-placement lease files
    └── tmp/
        └── ingest-<uuid>.tmp          # Ephemeral staging files (+ .lease sidecars while active)
```

- **Path safety & symlink boundary:** User-supplied filenames (`originalFilename`) are never used in storage paths; they are sanitized (`path.basename`) and returned only as metadata. Content paths validate 64-char lowercase hex SHA-256 digests and resolve strictly inside `<ENGINE_DATA_DIR>` via path-containment and `lstatSync`/`realpathSync` checks blocking traversal (`..`), drive letters, UNC paths, null bytes, and symlinks inside managed storage.
- **Original filename provenance assessment:** Because content-addressed blobs can be shared across multiple ingests and projects under different source names, `assets` intentionally does **not** hold a single `original_filename` column. Per-ingest sanitized filenames are returned on `AssetIngestResult` and callers bind per-project keys on `project_assets.source_asset_key`. If audit requirements later call for multi-filename history across standalone runs, add a separate `asset_ingest_events` (or `project_assets.original_filename`) table/column in a future migration rather than altering `assets`.

---

## 2. FFprobe Metadata Model (Required vs. Optional Fields)

FFprobe is invoked directly (`["-v", "error", "-show_format", "-show_streams", "-of", "json", filePath]`, `shell: false`).

| Media Kind | Required Metadata | Optional Metadata |
| :--- | :--- | :--- |
| `video` | Video stream (`width > 0`, `height > 0`, `codec`), `byteSize > 0` | `durationMs`, `avgFrameRate` / `rFrameRate` (`RationalFrameRate`), `pixelFormat`, `isVariableFrameRate`, audio stream (`audioCodec`, `sampleRateHz`, `channels`) |
| `audio` | Audio stream (`codec`, `sampleRateHz > 0`, `channels > 0`), `byteSize > 0` | `durationMs`, `channelLayout`, `bitRateBps` |
| `image` | Image/video frame stream (`width > 0`, `height > 0`, `codec`), `byteSize > 0` | `pixelFormat`, `durationMs` (present for animated containers such as GIF/WebP) |
| `subtitle` / `timing_json` / `document` | Non-empty UTF-8 readable file (`byteSize > 0`), valid `JSON.parse` for `.json` | FFprobe stream inspection skipped (not A/V media) |

- Variable-frame-rate (VFR) videos (`rFrameRate !== avgFrameRate`) and audio-only media are accepted natively without forcing CFR assumptions during ingestion.
- Tool failures (`ENOENT` -> `ERR_FFPROBE_UNAVAILABLE`, timeout -> `ERR_FFPROBE_TIMEOUT`, bad JSON -> `ERR_FFPROBE_FAILED`) are distinguished from corrupt media (`ERR_MEDIA_CORRUPT_FFPROBE`) and unsupported media/streams (`ERR_UNSUPPORTED_MEDIA_TYPE` / `ERR_UNSUPPORTED_MEDIA_CODEC`).

---

## 3. Filesystem & SQLite Failure Windows & Recovery Policy

Because local filesystem operations and SQLite commits cannot form one distributed transaction, ingestion orders steps so uncommitted writes remain cleanable:

1. **Process interruption & active ingestion tracking (`assets/tmp/ingest-*.tmp` + `.lease`):**
   - Active ingestions register staging paths in-process AND write an exclusive `.lease` sidecar. `reconcileAssetStorage()` skips active temp files whenever tracked in-process or owned by a live local PID (`isPidAlive(pid)`), even if execution duration exceeds `staleTempMinAgeMs`, pruning only abandoned temp files whose process is dead or unleased.
   - Cross-process limitation: across separate OS processes, lock/lease recovery relies on PID liveness (`process.kill(pid, 0)`). Distributed locks across multi-machine network mounts are out of scope.
2. **Concurrent identical ingestion & per-hash locking (`assets/locks/<sha256>.lock`):**
   - Placement, probe cache creation, orphan adoption, and `AssetRepository.registerAsset` execute under a two-tier lock (in-process async FIFO mutex + cross-process atomic `O_CREAT | O_EXCL` lockfile).
   - An active live process's lock (`isPidAlive(pid) === true`) is **never** stolen merely because `staleLockAgeMs` elapsed. Only dead-PID locks (`!isPidAlive(pid)`) or corrupt lockfiles past grace are reaped, serialized via an exclusive `.reap.lock` so concurrent waiters cannot unlink a winner's newly acquired lock.
   - Inside the lock, re-checking `getAssetBySha256` deduplicates concurrent identical runs safely without duplicate DB records.
   - If both DB row and blob exist, deduplicate after verifying existing blob SHA-256 matches DB metadata (never overwrite an existing corrupted blob; raise `ERR_ASSET_CORRUPT`).
   - If blob exists on disk without a DB row (prior post-placement interruption), re-hash the existing file: if it matches `sha256`, discard the temp copy and register DB metadata; if corrupted, fail loudly with `ERR_ASSET_CORRUPT`.
3. **File placed atomically, DB registration fails:**
   - If the current ingestion call placed a *new* blob (not pre-existing), `AssetRepository.registerAsset` fails, AND `!assetRepo.getAssetBySha256(sha256)` holds inside the per-hash lock, a compensating unlink removes only the newly placed blob/probe file immediately—guaranteeing a failed operation never deletes a blob registered by another worker.
4. **DB record exists, stored file missing:**
   - `verifyStoredAsset()` and `getAssetFilePath()` report `missing_file` / throw `ERR_ASSET_MISSING` without silently recreating or erasing metadata. `reconcileAssetStorage()` surfaces `missingStoredFiles` for operator remediation.
5. **Orphaned stored files & shared asset protection:**
   - Files in `assets/blobs/` without matching `assets` rows are reported as `orphanedStoredFiles` (only removed when explicitly requested and outside the active-ingestion grace window).
   - Shared `assets` rows referenced by `project_assets` or `speech_alignments` are protected by SQLite `ON DELETE RESTRICT` and reference counts; removing one project association never deletes shared blobs or `assets` rows.
