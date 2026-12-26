# Contributing to Localify

Thank you for helping improve Localify!

## Principles

- **Zero external npm dependencies** — keep runtime code in pure ESM (`.js`/`.mjs`) using Web Standards (Web Crypto, Cache Storage, IndexedDB, Service Worker) and Node.js built-ins.
- **No build step required** — when modifying shared browser modules in `packages/media-cache/`, `packages/player/`, or `packages/sync/`, run:
  ```bash
  pnpm run web:sync
  ```
  to copy them into `apps/web/public/vendor/`.
- **Offline cache discipline** — when adding or updating static app assets in `apps/web/public/`, add new paths to `SHELL_ASSETS` and bump `SHELL_CACHE_NAME` in [apps/web/public/sw.js](apps/web/public/sw.js). Never precache `/index.html` (Cloudflare Static Assets 307-redirects `/index.html` → `/`).
- **Keep it secret-free** — never commit `.localify/`, `backups/`, `downloads/`, real D1 database IDs, bucket names, API tokens, cookies, or copyrighted audio files. Keep placeholder values in `wrangler.jsonc`.

## Development & Verification

Requires Node.js 20+ (Node 24 recommended for built-in `node:sqlite` tests) and `pnpm`.

```bash
# Run the full test suite (M0–M6, UI, and E2E)
pnpm test

# Run individual suites
pnpm run m1:test   # Auth, CSRF, D1 schema, R2/B2 storage, quota guards
pnpm run m2:test   # Upload lifecycle, FFmpeg pipeline, dedup, track CRUD, GC
pnpm run m3:test   # Playback engine, tee streaming slice cache, PWA
pnpm run m4:test   # Sync engine, IndexedDB replica, playlists, conflicts
pnpm run m5:test   # Pairing API, music-cli, secret hygiene
pnpm run m6:test   # Export/restore API, GC pruning
pnpm run e2e:test  # End-to-end integration tests
```

## Pull Requests

1. Fork the repository and create a branch from `main`.
2. Make focused changes with tests covering the behavior you added or fixed.
3. Run `pnpm test` and confirm all tests pass.
4. Open a pull request describing what changed, why, and how you tested it.
