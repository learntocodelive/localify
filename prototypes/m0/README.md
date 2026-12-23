# Milestone 0 — Risky-Assumptions Prototype

Minimal, zero-dependency prototype validating Localify's core technical risks before building the Milestone 1 monorepo & UI:

1. **Service Worker synthetic HTTP `206` Range slicing** over immutable **1 MiB Cache Storage slices** (`range-core.js` + `sw.js`).
2. **Offline seeking & zero-cloud-request verification** (all playback/seeking hits Cache Storage with `0` upstream requests once cached).
3. **Persistent `<audio>` + Media Session API + lock-screen auto-advance** (with foreground/background telemetry logging).
4. **Cloudflare Worker 10 ms CPU upload checksum & B2/R2 Range proxy** (`worker/index.js` + `scripts/bench-b2.mjs`).

## Commands

Run from the repo root with `pnpm`:

```bash
pnpm run m0:fixtures   # Generate 3 AAC-LC 128 kbps .m4a (+faststart) & .webp fixtures via ffmpeg
pnpm run m0:test       # Run Node.js unit tests for Range parser & 1 MiB slice engine
pnpm run m0:dev        # Start local Range-capable server at http://127.0.0.1:4173
pnpm run m0:bench:b2   # Run live 4.8 MiB Backblaze B2 PUT/checksum/Range/DELETE benchmark
```

## Optional: Deploy to Cloudflare Workers (`*.workers.dev`) for Physical Phone Testing

Service Workers and PWA Home Screen install require HTTPS on real phones:

```bash
pnpm dlx wrangler deploy --config prototypes/m0/wrangler.jsonc
# Push secrets once (via stdin, never CLI args):
# B2_KEY_ID, B2_APPLICATION_KEY, OWNER_KEY_HASH from .localify/secrets.env
```

## Exit-Gate Checklist (Physical Devices)

- **Desktop Chrome**
  - [x] Unit tests pass (`pnpm run m0:test` — 7/7 pass)
  - [x] Automated SW Range probes pass (`bytes=0-1`, full `206` SHA-256 match, cross-slice `206`, `HEAD`, `416`, `0` upstream requests while cached, offline seek, `0.0%` redundant bytes, Track 1 → Track 2 auto-advance, `0` console errors)
  - [x] Live B2 4.80 MiB PUT / SHA-256 / 1 MiB Range `206` / DELETE verified (`localify-media`, `eu-central-003`)
- **Chrome Android (Physical Phone)**
  - [ ] Install PWA from HTTPS URL & confirm SW active
  - [ ] Play Track 3 (150s, 3 slices), seek across 1 MiB boundaries while offline
  - [ ] Lock screen: confirm metadata, artwork, prev/next/pause, and auto-advance from Track 1 → Track 2
- **iOS Safari (Physical iPhone — browser verified)**
  - [x] All 4 SW probes passed (`bytes=0-1`, full progressive `206` SHA-256 match, cross-slice/`HEAD`/`416` with `0` upstream requests while cached, offline-only seek)
  - [x] Playback & cached runs worked cleanly in Safari
  - [ ] Home Screen PWA install: record lock-screen controls & background auto-advance behavior (optional before M1 or during M3)

## Measured Prototype Findings (2026-12-23)

- **Live Deployed URL:** `https://localify-m0.learntocode-live.workers.dev` (deployed via [deploy-api.mjs](scripts/deploy-api.mjs) using Cloudflare Direct Upload API; fixtures stored privately at `localify-media/m0/*.m4a` on Backblaze B2 `eu-central-003`).
- **Live Cloudflare Worker → Backblaze B2 upload & checksum benchmarks (4.80 MiB):**
  - `mode=sha256`: HTTP `200`, `hashMatch: true`, `upload=668 ms`, `delete=59 ms`, **`total=756 ms`** (`~7.2 MiB/s` edge↔B2, no Workers Free `1102` CPU error).
  - `mode=sha1`: HTTP `200`, `upload=539 ms`, `delete=72 ms`, **`total=655 ms`**.
  - `mode=unsigned`: HTTP `200`, `upload=531 ms`, `delete=44 ms`, **`total=609 ms`**.
  - Unauthenticated `PUT /api/v0/bench/upload`: HTTP `401`.
- **Live Cloudflare Worker → Backblaze B2 Range proxy + T3 Preview Browser SW probes:**
  - `GET /api/v0/media/m0-track-3` (`Range: bytes=0-1`): HTTP `206`, `bytes 0-1/2415710` in **871 ms**.
  - `HEAD /api/v0/media/m0-track-3`: briefly returned `404` right after deploy, then HTTP `200` (`content-length: 2415710`, `accept-ranges: bytes`, **1,148 ms**) once propagated.
  - Full live browser probe suite (T3 preview browser → ES-module SW → Cloudflare Worker → private B2): **ALL PASSED** (`bytes=0-1`, full progressive `206` SHA-256 `4189c1517e45…`, cross-slice `206`, `HEAD`, `416`, **`0` upstream requests while cached**, offline-only seek, **`3` upstream slice requests / `2.30 MiB` total / `0.0%` redundant bytes**).
- **Local link vs edge throughput note:**
  - Our earlier direct B2 benchmark (`~114 KiB/s`) and slow `pnpm dlx wrangler` download (`37 KiB/s`) were limited by this machine's internet link — inside Cloudflare's edge, Worker ↔ B2 transfers at `~7.2 MiB/s`.
  - Still keep **stream-teeing slice 0** (or a smaller 256 KiB startup chunk) on the Roadmap for Milestone 3 so users on slow mobile links don't wait for a full 1 MiB slice before first audio byte.
- **Local Web Crypto digest timing (4.80 MiB payload, Node v24):**
  - `SHA-256`: median **9.92 ms** (min 9.26 ms, max 10.72 ms).
  - `SHA-1`: median **5.92 ms** (min 5.00 ms, max 8.38 ms).
  - **Implication:** For R2, use native `put(..., { sha256 })`. For B2, still validate 20–25 MiB payloads against Workers Free's 10 ms CPU limit (or prefer native B2 digest verification) during Milestone 1.
- **Edge routing detail discovered:** Cloudflare Static Assets redirects `/index.html` → `/` (`307`), so `SHELL_ASSETS` in `sw.js` omits `/index.html` to avoid caching redirected responses.

