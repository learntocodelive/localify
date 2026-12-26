# CLAUDE.md

Instructions for AI coding agents working in the Localify repository.

## Making Code Changes — Use Test-Driven Development

Before implementing any feature, bugfix, refactoring, or behavior change, **read and follow** [skills/test-driven-development/SKILL.md](skills/test-driven-development/SKILL.md) (and [skills/test-driven-development/writing-good-tests.md](skills/test-driven-development/writing-good-tests.md)).

- Write the failing test first, verify it fails for the right reason, then write the minimal production code to pass.
- Do not skip TDD for "small" fixes unless the user explicitly asks to.

## Repository Conventions

- **Zero external npm dependencies** — pure ESM (`.js`/`.mjs`) using Web Standards and Node.js built-ins.
- **No build step** — when changing shared browser modules in `packages/media-cache/`, `packages/player/`, or `packages/sync/`, run `pnpm run web:sync` to sync `apps/web/public/vendor/`.
- **Service Worker cache hygiene** — when adding or modifying static assets in `apps/web/public/`, update `SHELL_ASSETS` and bump `SHELL_CACHE_NAME` in `apps/web/public/sw.js`. Never precache `/index.html` (Cloudflare Static Assets 307-redirects `/index.html` → `/`).
- **Verification** — run `pnpm test` after changes (`node:test` + `node:sqlite`).
- **Secret hygiene** — never read, print, or commit `.localify/`, `backups/`, `downloads/`, `credentials.json`, `cookies.txt`, API tokens, or real D1/bucket IDs in `wrangler.jsonc`. For managing a live Localify music library, follow [skills/music-library/SKILL.md](skills/music-library/SKILL.md).
