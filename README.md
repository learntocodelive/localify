<img src="assets/icon.svg" width="64" height="64" alt="Localify logo">

# Localify

Self-hosted, **$0 free-tier** personal music player (PWA) you can deploy on your own Cloudflare account in minutes — complete with one-time device caching, offline seeking, multi-device library sync, direct web uploads, and optional CLI/AI-agent ingestion.

Host your own private instance with your own cloud credentials and songs. **No credentials, personal IDs, or copyrighted music are included in this repository.**

## Features

- **Zero external npm dependencies** — pure ESM (`.js`/`.mjs`), Web Crypto, Service Worker Cache Storage, IndexedDB, and Node.js built-ins.
- **$0/month, no credit card required** using Cloudflare Workers Free + D1 + Backblaze B2 (Profile B). Optional Cloudflare R2 support (Profile A).
- **One-time download per device** — audio streams through 1 MiB immutable Cache Storage slices with tee streaming and synthetic HTTP `206` Range responses; repeat plays and seeks make `0` cloud requests.
- **Installable PWA** — works on desktop browsers, Android Chrome, and iOS Safari (Add to Home Screen) with lock-screen Media Session controls, queue, autoplay, and sleep timer.
- **Offline-first library sync** — IndexedDB replica, monotonic `/api/v1/sync` change feed, fractional `sort_key` playlists, optimistic concurrency, and remote-delete-wins conflict handling.
- **Upload your own songs** — upload directly from the web UI (up to 25 MiB per track) or batch-import with `music-cli` using FFmpeg loudness normalization, cover art extraction, and SHA-256 deduplication.
- **Safe agent pairing** — OAuth-style device-code flow (`music-cli pair`) with SHA-256 hashed, scoped Bearer tokens (`library:read`, `tracks:upload`, `tracks:write`, `playlists:write`) and a portable skill at [skills/music-library/SKILL.md](skills/music-library/SKILL.md).
- **Portable backups & housekeeping** — versioned JSON export/restore (`version: 1`) with secret-free snapshots, idempotent D1 restore, and automated GC pruning for uploads, orphaned blobs, expired pairings, and >90-day tombstones.

## Prerequisites

1. **Node.js 20+** (Node 24 recommended for built-in `node:sqlite` tests) and **pnpm** (`corepack enable`).
2. **A free [Cloudflare](https://dash.cloudflare.com/sign-up) account** (Workers Free + D1 SQLite — no credit card required).
3. **Private object storage** (pick one):
   - **Profile B — [Backblaze B2](https://www.backblaze.com/sign-up/cloud-storage) (recommended, no card):** 10 GB free storage, private bucket, S3-compatible API.
   - **Profile A — Cloudflare R2 (requires card on file):** 10 GB free storage, $0 egress.
4. **Optional: `ffmpeg` & `ffprobe`** on `PATH` if you want to import and transcode local audio files via `music-cli`.

## Host Your Own Instance

```bash
# 1. Clone your fork or this repository
git clone https://github.com/learntocodelive/localify.git
cd localify

# 2. Run the interactive setup wizard
#    Use "pnpm run setup" (with "run") — bare "pnpm setup" is a pnpm built-in.
#    Walks you through: Cloudflare auth, B2/R2 private bucket, D1 database,
#    owner recovery key generation, D1 migrations, and Worker deployment.
pnpm run setup
```

If you skip migrations or deployment during the wizard, run them anytime:

```bash
pnpm run db:migrate     # Apply SQLite D1 migrations via Cloudflare REST API
pnpm run deploy         # Sync browser ES modules and deploy Worker + Static Assets
pnpm run setup:check    # Verify local config health (read-only, never prints secrets)
```

> **Note:** `pnpm run db:migrate` and `pnpm run deploy` read your local `.localify/` folder directly via Cloudflare's REST API, so you do **not** need to install `wrangler` or edit `wrangler.jsonc` (it stays as a safe placeholder template).

### Sign In & Save Your Recovery Key

1. Open the live `https://<your-instance>.<your-subdomain>.workers.dev` URL printed at the end of `pnpm run deploy`.
2. Sign in with the generated `OWNER_RECOVERY_KEY` saved in `.localify/secrets.env` (and printed once during setup).
3. Save that key in your password manager — the Worker only stores its SHA-256 hash (`OWNER_KEY_HASH`), so it cannot be recovered if lost.

### Where Your Credentials Live

All instance config and secrets stay inside `.localify/` (gitignored, mode `0600`):

- `.localify/config.json` — non-secret instance metadata (instance name, storage profile, bucket, endpoint, D1 ID)
- `.localify/secrets.env` — credentials and generated `OWNER_RECOVERY_KEY` (**never** commit or share)

Other setup commands:

```bash
pnpm run setup --from 3   # Re-run starting at step 3
pnpm run setup:reset      # Clear local .localify/ state (does not delete cloud resources)
```

## Adding Your Songs

### Option 1: Upload directly in the web app

Open your deployed Localify app, sign in, and use the upload control to add audio files (`.m4a`, `.mp3`, `.wav`, `.flac`, `.ogg`, `.opus`, `.webm`, up to `25 MiB` per track) plus optional cover art (up to `2 MiB`). Tracks uploaded via the browser are tagged with `source_provider: "web_upload"` so you can edit or tag them later from the UI or `music-cli`.

### Option 2: Import with `music-cli` (FFmpeg normalization & tagging)

Install `ffmpeg`/`ffprobe`, pair the CLI (see [Pairing an AI Agent or CLI](#pairing-an-ai-agent-or-cli)), and import local audio files or authorized direct public HTTPS audio URLs:

```bash
# Preview transcode size, SHA-256, duration, and parsed tags without uploading
pnpm run cli import "/path/to/song.flac" --dry-run --json

# Transcode (AAC-LC 128 kbps +faststart), normalize loudness, upload & add to playlist
pnpm run cli import "/path/to/song.flac" --playlist "Night Drive" --moods "night,drive" --json

# Search, inspect untagged uploads, edit metadata, curate playlists, resume interrupted uploads
pnpm run cli search "synthwave" --json
pnpm run cli track list --source web_upload --untagged --json
pnpm run cli track edit <trackId> --genre "Synthwave" --artwork /path/to/cover.jpg --json
pnpm run cli playlist curate "Night Drive" --mood "night" --energy-min 0.5 --limit 25 --json
pnpm run cli uploads resume --json
```

> `music-cli import` accepts authorized local audio files and direct public HTTPS audio URLs only — passing a YouTube / YouTube Music URL directly to it exits with code `4` (`SOURCE_REQUIRES_AUTHORIZED_AUDIO`).

### Option 3: Optional YouTube helper script (`pnpm run yt-audio`)

This repository also includes an optional standalone script ([scripts/youtube-audio.mjs](scripts/youtube-audio.mjs)) that uses `yt-dlp` + `ffmpeg` to download an audio track to a local file (default `./downloads/`) and optionally embed metadata/poster and upload it through `music-cli`:

```bash
# Optional: install standalone yt-dlp binary into .localify/bin/yt-dlp (gitignored)
pnpm run yt-audio --install

# Preview metadata without downloading
pnpm run yt-audio <youtube-url> --dry-run

# Download, embed metadata & cover art, dry-run import, and upload (single URL)
pnpm run yt-audio <youtube-url> --upload
```

See `pnpm run yt-audio --help` for options (`--format`, `--title`/`--artist`/`--album`, `--import-playlist`, `--poster-file`, `--force-ipv4`, etc.). Only upload or download audio you own or have permission to use, and respect YouTube's Terms of Service and applicable copyright law.

## Using the Player

Select a song to play it or use **Play all** or **Shuffle** for the current playlist or search results. Select the artwork in the bottom bar to open the queue, autoplay settings, and sleep timer. The **Downloads** tab controls offline playback and storage.

Press `/` to search. When a control or dialog doesn't have focus, press `Space` to play or pause and `←` or `→` to seek five seconds. Press `Escape` to dismiss a dialog.

## Pairing an AI Agent or CLI

Never paste your owner recovery key into chat or give it to an agent. Pair a least-privilege agent token instead:

```bash
# Check environment & credential file permissions
pnpm run cli doctor --json

# Start device-code pairing (prints XXXX-XXXX code & verification URL on stderr)
pnpm run cli pair https://<your-instance>.workers.dev --name "My Agent" --json
```

Open the printed URL (or **Account → Pair an agent** in the Localify web app), review the requested scopes, and approve. The token is saved locally to `~/.config/localify/credentials.json` (`0600`).

For AI coding agents, point them at [skills/music-library/SKILL.md](skills/music-library/SKILL.md).

## Backup & Restore

```bash
# Export portable JSON backup (version: 1; excludes credentials, pairings, mutations, uploads, gc_jobs)
pnpm run backup --url https://<your-instance>.workers.dev

# Include audio/artwork blobs (requires media:read/admin scope or owner recovery key)
pnpm run backup --url https://<your-instance>.workers.dev --out ./backups/my-lib --with-media

# Dry-run validate before restoring
pnpm run restore --from ./backups/my-lib --dry-run

# Idempotently restore metadata into a fresh or existing instance (emits sync changes for active rows)
pnpm run restore --from ./backups/my-lib --url https://<your-instance>.workers.dev --with-media
```

Both scripts authenticate via a saved `admin`-scoped `music-cli` credential, `OWNER_RECOVERY_KEY` piped on stdin, or `.localify/secrets.env` without ever printing secrets.

## Architecture ($0 Free Tier)

| Layer | Component | Notes |
| --- | --- | --- |
| Frontend PWA | `apps/web/public` | Single-origin static assets, ES-module Service Worker (`sw.js`), persistent `<audio>`, Media Session API, IndexedDB replica |
| Edge API | `apps/worker/src` | Cloudflare Workers Free (pure Web Crypto, AWS SigV4 for B2, CSRF + `HttpOnly` `__Host-session` cookies, scoped agent tokens) |
| Metadata DB | Cloudflare D1 (SQLite) | Tracks, playlists, fractional ordering, sync `changes` log, upload reservations, quota usage, credentials, pairings |
| Object Storage | **Profile B:** Backblaze B2 (no card) / **Profile A:** Cloudflare R2 | Private immutable audio (`media/<id>.m4a`, AAC-LC 128 kbps `+faststart`) & 512×512 WebP cover art (`artwork/<id>.webp`) |
| CLI & Ingestion | `apps/cli` (`music-cli`) + `packages/ingestion` | FFmpeg/ffprobe normalization & transcoding, SHA-256 dedup, resumable upload journal, playlist curation |

### Repository Layout

```text
apps/
  web/public/     # PWA frontend, Service Worker, UI kit, vendored browser modules
  worker/src/     # Cloudflare Worker API (auth, library, uploads, sync, pairing, export, GC)
  cli/src/        # Zero-dependency music-cli
packages/         # Shared ESM modules (auth, contracts, ingestion, media-cache, player, storage, sync)
migrations/       # D1 SQLite schema migrations
scripts/          # Setup wizard, REST deploy/migrate, backup/restore, vendor sync, benchmarks
skills/           # Portable agent skill (skills/music-library/SKILL.md)
tests/            # Automated M1–M6, UI, and E2E test suites
docs/             # Cost/limits math and device verification matrix
prototypes/m0/    # Initial Range/slice-cache prototype & benchmarks
```

See [docs/COST_AND_LIMITS.md](docs/COST_AND_LIMITS.md) for capacity math, quota guards, and honest non-guarantees.

## Testing

```bash
pnpm test          # Run full M0–M6, UI & E2E suite (node:test + node:sqlite, zero deps)
pnpm run m0:test   # Range parser & 1 MiB slice cache unit tests
pnpm run m1:test   # Auth, CSRF, D1 schema, R2/B2 storage, quota guards
pnpm run m2:test   # Upload lifecycle, FFmpeg pipeline, dedup, track CRUD, GC
pnpm run m3:test   # Playback engine, tee streaming slice cache, PWA
pnpm run m4:test   # Sync engine, IndexedDB replica, playlists, conflict resolution
pnpm run m5:test   # Pairing API, music-cli commands, secret hygiene
pnpm run m6:test   # Export/restore API, cross-DB restore, GC pruning & 410 floor
pnpm run e2e:test  # End-to-end integration tests
```

### PWA response times

With Playwright and its Chromium browser installed, run `node scripts/bench-web.mjs`. Set `CPU=4` to simulate a slower CPU or `TRACKS=10000` to change library size. The benchmark uses an isolated browser profile, a local fixture server and synthetic audio. It does not contact your instance.

The target is under 100 ms from input to visible feedback. The script measures the first frame after a scripted action, cached audio's `playing` event and navigation to the first library frame across five warm reloads. It simulates a 350 ms session check and 25 ms asset latency. It also checks offline playback, edits, cache invalidation and session rejection. Physical home-screen launch, audio hardware latency and first-time downloads need separate device testing.

## Updating Your Instance

```bash
git pull
pnpm run db:migrate   # Safe & idempotent — applies only new migrations
pnpm run deploy       # Syncs vendor modules and updates Worker + static assets
```

The [UI kit](apps/web/public/ui/kit/) contains the views, controls, icons, and styles. Add new runtime assets to `SHELL_ASSETS` in [the service worker](apps/web/public/sw.js) and bump `SHELL_CACHE_NAME` when changing the offline bundle.

## Documentation

- [Cost, Free-Tier Limits & Non-Guarantees](docs/COST_AND_LIMITS.md)
- [Device Compatibility & Verification Matrix](docs/DEVICE_MATRIX.md)
- [Security Policy](SECURITY.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Agent Music Library Skill](skills/music-library/SKILL.md)
- [Milestone 0 Prototype Notes](prototypes/m0/README.md)

## License

[MIT](LICENSE)
