# Cost, Free-Tier Limits & Non-Guarantees

Localify is engineered to stay inside **$0/month free tiers** for a personal music library while failing closed before accidental overages.

## Capacity Math

Localify transcodes audio to **AAC-LC 128 kbps** (`.m4a`, `+faststart`):

| Metric | Calculation | Result |
| --- | --- | --- |
| Audio bitrate | 128 kbps (`16 KB/s`) | ~0.96 MB/min |
| 5-minute track (audio + container + cover art) | `300 s × 16 KB/s` (~4.80 MB) + ~50 KB WebP art | **≈ 4.85 MB / track** |
| 100 tracks | `100 × 4.85 MB` | **≈ 485 MB** |
| 500 tracks | `500 × 4.85 MB` | **≈ 2.43 GB** |
| 1,000 tracks | `1,000 × 4.85 MB` | **≈ 4.85 GB** |
| Max tracks under **9 GB** safety cap | `9,000 MB ÷ 4.85 MB` | **≈ 1,850 songs** |

Per-file hard caps enforced by `@localify/contracts`:
- **Max track audio upload:** `25 MiB` (`MAX_TRACK_BYTES`)
- **Max cover artwork upload:** `2 MiB` (`MAX_ARTWORK_BYTES`, WebP header validated)
- **Max pre-transcode source download:** `100 MiB` (`MAX_SOURCE_DOWNLOAD_BYTES`)
- **Cache Storage slice size:** `1 MiB` (`SLICE_SIZE_BYTES`)

## Storage Profiles

| Feature | Profile A — Cloudflare R2 | Profile B — Backblaze B2 |
| --- | --- | --- |
| Credit card required? | **Yes** (card on file at Cloudflare) | **No** (private buckets) |
| Free storage | 10 GB / month | 10 GB free forever |
| Free egress | $0 egress | **3× average monthly storage** free/month |
| Worker integration | Native `AUDIO_BUCKET` binding | Private S3-compatible API via Web Crypto AWS SigV4 |
| Deleted file hygiene | Immediate delete via GC | Set lifecycle rule: *"Keep only the last version of the file"* so hidden versions don't count against 10 GB |
| Read/write cost notes | Free tier includes generous Class A/B ops | B2 includes free daily Class B/C allowances; Localify caches slices on-device so repeat plays generate `0` B2 reads |

## Cloudflare Free-Tier Limits (Compute & Database)

- **Workers Free:** 100,000 requests/day, **10 ms CPU time per request**.
  - Measured on live Worker → Backblaze B2 (`4.80 MiB` payload): `PUT` + SHA-256 checksum completed in `756 ms` wall time (~`7.2 MiB/s` edge↔B2) with no `1102` CPU limit error.
  - Because audio slices are cached permanently in browser Cache Storage after first playback, steady-state listening consumes near-zero Worker invocations.
- **D1 (SQLite) Free:** 5 GB total storage, 5M rows read/day, 100k rows written/day.
  - Personal library metadata (1,850 tracks + playlists + 90-day sync log) typically fits in a few megabytes.
  - Periodic GC (`POST /api/v1/admin/gc`) prunes expired uploads, orphaned storage blobs, expired `pairings`, and >90-day `changes` & `mutations` receipts.
- **Static Assets:** Served from the same origin (`https://<instance>.workers.dev`). Note that Cloudflare redirects `/index.html` → `/` (`307`), so `sw.js` caches `/` directly instead of `/index.html`.

## Built-In Quota Safety Guards

Implemented in `apps/worker/src/usage.js` and enforced on every new upload reservation (`POST /api/v1/uploads`):

- **80% storage warning (`STORAGE_WARN_RATIO = 0.8`):** API returns `quotaWarning: true` and `GET /api/v1/usage` flags `storage.warning: true`.
- **90% storage hard stop (`STORAGE_STOP_RATIO = 0.9`):** Rejects new uploads with HTTP `507 QUOTA_EXCEEDED` (counts active `media` + `artwork` + active `reserved_bytes`).
- **Monthly write budget guard:** Stops uploads with HTTP `507 QUOTA_EXCEEDED` when `write_ops >= MONTHLY_WRITE_LIMIT` (default `100,000`).
- **Default monthly read / egress tracking:** Configured via `MONTHLY_READ_LIMIT` (default `2,000,000`) and `MONTHLY_EGRESS_LIMIT_MIB` (default `hardCapMiB * 3`, matching B2's 3× guideline).
- **Fail-closed on errors:** If D1 usage accounting cannot be queried, uploads are rejected with HTTP `503 USAGE_UNAVAILABLE` rather than allowing unbounded writes.
- **Reads remain non-blocking:** Playback/read accounting is best-effort so a D1 accounting hiccup never breaks already-uploaded music playback.

## Honest Non-Guarantees

- **No permanent browser eviction immunity:** Browsers (especially iOS Safari) may evict Cache Storage or IndexedDB under low disk pressure or extended inactivity, even for installed PWAs. Re-opening and playing a track re-fetches its slices cleanly from private cloud storage; Localify never treats device cache as the source of truth.
- **No built-in DRM / YouTube ripping in the server or `music-cli import`:** Neither the Worker nor `music-cli import` downloads or strips audio from YouTube, YouTube Music, Spotify, or DRM-protected streams. Passing a YouTube/YT Music URL directly to `music-cli import` intentionally exits with code `4` (`SOURCE_REQUIRES_AUTHORIZED_AUDIO`). An optional local helper (`scripts/youtube-audio.mjs` / `pnpm run yt-audio`) wraps user-installed `yt-dlp` + `ffmpeg` for downloading to a local file before uploading; only download or store audio you own or have permission to use, and respect YouTube's Terms of Service and copyright.
- **Free-tier terms can change:** Cloudflare and Backblaze may adjust pricing, CPU limits, or free allowances over time. Keep regular portable backups with `pnpm run backup --with-media`.
- **Single-user personal scope:** Localify is built for a single owner with optional least-privilege agent tokens — it is not a multi-tenant streaming platform.
