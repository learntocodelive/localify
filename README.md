<img src="assets/icon.svg" width="64" height="64" alt="Localify logo">

# Localify

Self-hosted, **$0 free-tier** personal music PWA with one-time device caching, offline seeking, multi-device library sync, and browser-approved AI agent ingestion.

- **Zero external npm dependencies** — pure ESM (`.js`/`.mjs`), Web Crypto, Service Worker Cache Storage, IndexedDB, and Node.js built-ins.
- **No credit card required** using Cloudflare Workers Free + D1 + Backblaze B2 (Profile B). Optional Cloudflare R2 support (Profile A).
- **One-time download per device** — audio streams through 1 MiB immutable Cache Storage slices with tee streaming and synthetic HTTP `206` Range responses; subsequent plays and seeks make `0` cloud requests.
- **Offline-first library sync** — IndexedDB replica, monotonic `/api/v1/sync` change feed, fractional `sort_key` playlists, optimistic concurrency, and remote-delete-wins conflict handling.
- **Safe agent pairing** — OAuth-style device-code flow (`music-cli pair`) with SHA-256 hashed, scoped Bearer tokens (`library:read`, `tracks:upload`, `tracks:write`, `playlists:write`) and a portable skill at [skills/music-library/SKILL.md](skills/music-library/SKILL.md).
- **Portable backups & housekeeping** — versioned JSON export/restore (`version: 1`) with secret-free snapshots, idempotent D1 restore, and automated GC pruning for uploads, orphaned blobs, expired pairings, and >90-day tombstones.

## Architecture ($0 Free Tier)

| Layer | Component | Notes |
| --- | --- | --- |
| Frontend PWA | `apps/web/public` | Single-origin static assets, ES-module Service Worker (`sw.js`), persistent `<audio>`, Media Session API, IndexedDB replica |
| Edge API | `apps/worker/src` | Cloudflare Workers Free (pure Web Crypto, AWS SigV4 for B2, CSRF + `HttpOnly` `__Host-session` cookies, scoped agent tokens) |
| Metadata DB | Cloudflare D1 (SQLite) | Tracks, playlists, fractional ordering, sync `changes` log, upload reservations, quota usage, credentials, pairings |
| Object Storage | **Profile B:** Backblaze B2 (no card) / **Profile A:** Cloudflare R2 | Private immutable audio (`media/<id>.m4a`, AAC-LC 128 kbps `+faststart`) & 512×512 WebP cover art (`artwork/<id>.webp`) |
| CLI & Ingestion | `apps/cli` (`music-cli`) + `packages/ingestion` | FFmpeg/ffprobe normalization & transcoding, SHA-256 dedup, resumable upload journal, playlist curation |

See [docs/COST_AND_LIMITS.md](docs/COST_AND_LIMITS.md) for capacity math, quota guards, and honest non-guarantees.

## Quickstart

Requires **Node.js 20+** (Node 24 recommended for built-in `node:sqlite` tests) and **pnpm**. Install **ffmpeg/ffprobe** for local audio importing via `music-cli`.

```bash
# 1. Interactive setup wizard (Cloudflare + B2/R2 + owner recovery key)
#    Use "pnpm run setup" (with "run") — bare "pnpm setup" is a pnpm built-in.
pnpm run setup

# 2. Apply SQLite D1 migrations via Cloudflare REST API
pnpm run db:migrate

# 3. Sync browser ES modules and deploy Worker + Static Assets
pnpm run deploy

# 4. Verify local config health (read-only, never prints secrets)
pnpm run setup:check
```

All local setup state lives inside `.localify/` (gitignored, `chmod 0600`):
- `.localify/config.json` — non-secret instance metadata (storage profile, bucket, endpoint, D1 ID)
- `.localify/secrets.env` — credentials and generated `OWNER_RECOVERY_KEY` (**never** commit or paste into chat)

Other setup commands:

```bash
pnpm run setup --from 3   # Re-run starting at step 3
pnpm run setup:reset      # Clear local .localify/ state (does not delete cloud resources)
```

## Using the player

Select a song to play it or use **Play all** or **Shuffle** for the current playlist or search results. Select the artwork in the bottom bar to open the queue, autoplay settings and sleep timer. The **Downloads** tab controls offline playback and storage.

Press `/` to search. When a control or dialog doesn't have focus, press `Space` to play or pause and `←` or `→` to seek five seconds. Press `Escape` to dismiss a dialog.

The [UI kit](apps/web/public/ui/kit/) contains the views, controls, icons and styles. Add new runtime assets to `SHELL_ASSETS` in [the service worker](apps/web/public/sw.js) and bump the shell version when changing the offline bundle.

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

## Importing Songs

```bash
# Preview transcode size, SHA-256, duration, and parsed tags without uploading
pnpm run cli import "/path/to/song.flac" --dry-run --json

# Transcode (AAC-LC 128 kbps +faststart), normalize loudness, upload & add to playlist
pnpm run cli import "/path/to/song.flac" --playlist "Night Drive" --moods "night,drive" --json

# Search, edit metadata, curate playlists, resume interrupted uploads
pnpm run cli search "synthwave" --json
pnpm run cli track edit <trackId> --genre "Synthwave" --json
pnpm run cli playlist curate "Night Drive" --mood "night" --energy-min 0.5 --limit 25 --json
pnpm run cli uploads resume --json
```

> Localify accepts authorized local audio files and direct public HTTPS audio URLs. YouTube / YouTube Music URLs are rejected with exit code `4` (`SOURCE_REQUIRES_AUTHORIZED_AUDIO`).

## Backup & Restore

```bash
# Export portable JSON backup (version: 1; excludes credentials, pairings, mutations, uploads, gc_jobs)
pnpm run backup --url https://<your-instance>.workers.dev

# Include audio/artwork blobs (requires media:read scope or owner recovery key)
pnpm run backup --url https://<your-instance>.workers.dev --out ./backups/my-lib --with-media

# Dry-run validate before restoring
pnpm run restore --from ./backups/my-lib --dry-run

# Idempotently restore metadata into a fresh or existing instance (emits sync changes for active rows)
pnpm run restore --from ./backups/my-lib --url https://<your-instance>.workers.dev --with-media
```

Both scripts authenticate via a saved `admin`-scoped `music-cli` credential, `OWNER_RECOVERY_KEY` piped on stdin, or `.localify/secrets.env` without ever printing secrets.

## Testing

```bash
pnpm test          # Run full M0–M6 suite (node:test + node:sqlite, zero deps)
pnpm run m0:test   # Range parser & 1 MiB slice cache unit tests
pnpm run m1:test   # Auth, CSRF, D1 schema, R2/B2 storage, quota guards
pnpm run m2:test   # Upload lifecycle, FFmpeg pipeline, dedup, track CRUD, GC
pnpm run m3:test   # Playback engine, tee streaming slice cache, PWA
pnpm run m4:test   # Sync engine, IndexedDB replica, playlists, conflict resolution
pnpm run m5:test   # Pairing API, music-cli commands, secret hygiene
pnpm run m6:test   # Export/restore API, cross-DB restore, GC pruning & 410 floor
```

## Documentation

- [Cost, Free-Tier Limits & Non-Guarantees](docs/COST_AND_LIMITS.md)
- [Device Compatibility & Verification Matrix](docs/DEVICE_MATRIX.md)
- [Agent Music Library Skill](skills/music-library/SKILL.md)
- [Milestone 0 Prototype Notes](prototypes/m0/README.md)

## License

[MIT](LICENSE)
