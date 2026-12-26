<img src="assets/icon.svg" width="64" height="64" alt="Localify logo">

# Localify

Your music, your cloud, your player. **Localify is a self-hosted personal music PWA** you deploy on your own free Cloudflare + storage account in minutes — then it just plays your songs, offline, on every device. No streaming subscription, no ads, no one else's algorithm.

> Every instance is private and bring-your-own-everything: your account, your credentials, your songs. This repo ships code only — no credentials, personal IDs, or copyrighted music.

## What you get

- **Download once per device, play forever offline** — tracks stream into 1 MiB cache slices; repeat plays and seeks make zero cloud requests.
- **Installable PWA** on desktop, Android, and iOS (Add to Home Screen), with lock-screen controls, queue, shuffle, autoplay, and a sleep timer.
- **Syncs across your devices** — playlists, edits, and downloads stay consistent via an offline-first IndexedDB replica.
- **Upload your own songs** from the web, or batch-import with `music-cli` (FFmpeg loudness normalization, cover-art extraction, duplicate detection).
- **$0/month to run** on free tiers (Cloudflare Workers + D1 + Backblaze B2; Cloudflare R2 optional). See [cost & limits](docs/COST_AND_LIMITS.md) — roughly 1,850 tracks fits the free storage cap.
- **Agent-friendly** — pair an AI agent or CLI with a scoped, least-privilege token (never your owner key) via [skills/music-library/SKILL.md](skills/music-library/SKILL.md).

## See it

<img src="assets/screenshots/library-desktop.png" alt="Localify library on desktop: playlists, search, and track list" width="100%">

<table>
<tr>
<td width="62%"><img src="assets/screenshots/player-desktop.png" alt="Now playing view with artwork, queue, and playback controls"></td>
<td width="38%"><img src="assets/screenshots/library-mobile.png" alt="Localify library on a phone"></td>
</tr>
</table>

_Screenshots show a demo library — your instance shows your music._

## Make it yours

Localify is a starting point, not a walled product:

- **Your library, your way** — your playlists, genres, moods, and artwork; tag tracks (e.g. `night, drive`) and let mood-based autoplay and playlist curation build the right queue.
- **Your instance** — your domain/subdomain, your storage profile (B2 with no card, or R2), your recovery key, your rules.
- **Your look** — retheme by editing the CSS variables (`--paper`, `--pine`, `--accent`, …) in [`apps/web/public/ui/kit/base.css`](apps/web/public/ui/kit/base.css), swap the PWA name/icons in [`manifest.webmanifest`](apps/web/public/manifest.webmanifest), or fork the UI kit entirely.
- **Your workflow** — web uploads for a few songs, `music-cli` (or an AI agent) for hundreds, portable JSON backups you can restore anywhere.

## Deploy your own (minutes)

You need: Node 20+ and pnpm, a free [Cloudflare](https://dash.cloudflare.com/sign-up) account, and private object storage — [Backblaze B2](https://www.backblaze.com/sign-up/cloud-storage) (recommended, 10 GB free, no card) or Cloudflare R2 (card on file). Optional: `ffmpeg` for CLI imports.

```bash
git clone https://github.com/learntocodelive/localify.git
cd localify
pnpm run setup   # wizard: Cloudflare auth, bucket, D1, recovery key, migrations, deploy
```

Then open the printed `workers.dev` URL, sign in with the generated `OWNER_RECOVERY_KEY` (save it in your password manager — it can't be recovered for you), and upload your first song. Config and secrets stay in gitignored `.localify/` on your machine, never in this repo.

Already set up? `pnpm run db:migrate` and `pnpm run deploy` update any instance, and `pnpm run setup:check` verifies local config health.

## Add music & keep it safe

- **Web:** sign in and upload audio (`.mp3`, `.m4a`, `.flac`, `.wav`, `.ogg`, `.opus`, `.webm`; ≤25 MiB/track) plus optional cover art.
- **CLI:** pair once (`pnpm run cli pair <your-instance-url>`), then `pnpm run cli import <file> --playlist "Night Drive" --json` — see the [agent skill](skills/music-library/SKILL.md) for the full command set.
- **Backup:** `pnpm run backup` / `pnpm run restore` export and restore portable, secret-free snapshots (add `--with-media` for audio + artwork).

Only upload audio you own or have permission to use. Localify has no DRM-ripping server feature; the optional `pnpm run yt-audio` helper is for audio you're authorized to save.

## Contribute — we'd love your help

Localify grows by people shaping it to their music and devices. **Issues, ideas, device reports, themes, and pull requests are all welcome** — especially:

- new player/library features, themes and UI polish, and accessibility fixes;
- import sources, metadata/tagging, and agent/CLI workflows;
- translations, docs, screenshots/demo polish, and testing on real phones.

Ground rules are light: zero external npm dependencies (pure ESM + Web Standards), no build step, test with `pnpm test`. Full details in [CONTRIBUTING.md](CONTRIBUTING.md) · [Security policy](SECURITY.md).

## Docs

- [Cost, free-tier limits & non-guarantees](docs/COST_AND_LIMITS.md)
- [Device compatibility matrix](docs/DEVICE_MATRIX.md)
- [Agent music-library skill](skills/music-library/SKILL.md)

## License

[MIT](LICENSE) — use it, fork it, make it yours.
