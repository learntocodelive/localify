# Device Compatibility & Verification Matrix

Summary of verified results across automated tests, headless browser checks, physical devices, and live Cloudflare Workers + Backblaze B2 deployments.

## Verified Matrix

| Environment | Scope | Status | Verified Notes |
| --- | --- | --- | --- |
| **Node.js v24 (`node:test` + `node:sqlite`)** | M0–M6 unit & integration suites | Verified | Pure ESM, zero npm dependencies; covers Range slicing, auth/CSRF, R2/B2 adapter, FFmpeg ingestion, dedup, tee cache, sync & conflict resolution, device-code pairing, `music-cli`, export/restore, and GC pruning |
| **Desktop Chrome (headless E2E)** | M0 SW Range probes | Verified | `bytes=0-1`, full progressive `206` SHA-256 match, cross-slice `206`, `HEAD`, `416`, `0` upstream requests while cached, offline-only seek, `0.0%` redundant bytes, Track 1 → Track 2 auto-advance, `0` console errors |
| **Desktop Chrome (headless E2E)** | M3 / M4 / M5 PWA flows | Verified | Single-origin Worker + Static Assets, slice-cached playback with tee streaming, IndexedDB sync replica, playlist CRUD & reordering, owner session/CSRF, and agent pairing approval UI |
| **iOS Safari (physical iPhone, browser)** | M0 SW Range probes & playback | Verified | All 4 SW probes passed (`bytes=0-1`, full progressive `206` SHA-256 match, cross-slice/`HEAD`/`416` with `0` upstream requests while cached, offline-only seek); playback and cached runs worked cleanly |
| **Cloudflare Workers + Backblaze B2 (`eu-central-003`)** | Live edge upload/checksum benchmark (4.80 MiB) | Verified | `mode=sha256`: HTTP `200`, `hashMatch: true`, upload `668 ms`, delete `59 ms`, total `756 ms` (~`7.2 MiB/s` edge↔B2, no `1102` CPU error). `mode=sha1`: `655 ms`. `mode=unsigned`: `609 ms`. Unauth `PUT`: HTTP `401` |
| **Cloudflare Workers + Backblaze B2 (`eu-central-003`)** | Live edge Range proxy (`m0-track-3`) | Verified | `Range: bytes=0-1` → HTTP `206` (`bytes 0-1/2415710`, `871 ms`); `HEAD` → HTTP `200` (`accept-ranges: bytes`, `content-length: 2415710`, `1,148 ms`) |
| **Cloudflare Workers + D1 (`localify-db`)** | Live M6 health, export & pairing replay safety | Verified | See Milestone 6 verification log below (live `/api/v1/health`, `/api/v1/export`, and full `POST /pairings` → `lookup` → `approve` → `exchange` → replay `410` → revoke → GC cleanup) |

> Local Web Crypto digest baseline (4.80 MiB payload, Node v24): `SHA-256` median `9.92 ms` (9.26–10.72 ms), `SHA-1` median `5.92 ms` (5.00–8.38 ms).

## Remaining Physical Device Checklist

### Chrome Android (Physical Phone)
- [ ] Install Localify PWA from HTTPS URL (`https://<instance>.workers.dev`) and confirm Service Worker activates cleanly
- [ ] Play a multi-slice track (~150s, 3 slices), switch offline (airplane mode), and seek across 1 MiB boundaries with zero failed requests
- [ ] Lock screen: verify Media Session metadata, cover artwork, play/pause/previous/next controls, and background auto-advance (Track 1 → Track 2)
- [ ] Verify offline playlist reorder/edit syncs back cleanly when connectivity returns

### iOS Home Screen PWA (Physical iPhone)
- [ ] Add to Home Screen from Safari and sign in (confirm `__Host-session` cookie persists across app relaunches)
- [ ] Download a track for offline playback, enable airplane mode, reopen Home Screen PWA, and verify playback + seeking across slices
- [ ] Lock screen: test play/pause/next/prev controls, sleep timer, and background auto-advance from Track 1 → Track 2
- [ ] Confirm behavior under low-storage pressure (graceful re-download from cloud if iOS evicts Cache Storage)

## Known Platform Quirks

- Cloudflare Static Assets redirects `/index.html` → `/` (`307`), so `sw.js` precaches `/` directly rather than `/index.html`.
- Right after a fresh Worker/asset deployment, edge propagation may briefly return a transient `404` for a few seconds before serving `200`.
- Slow local upload links do not affect edge↔B2 transfer speed (`~7.2 MiB/s` inside Cloudflare's network); tee-streaming slice 0 avoids blocking first-byte playback on slow mobile links.
