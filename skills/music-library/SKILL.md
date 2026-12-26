---
name: music-library
description: Manage a user's self-hosted Localify music library using the zero-dependency `music-cli` command, and download + upload songs from YouTube / YouTube Music links with this repo's `scripts/youtube-audio.mjs` (`pnpm run yt-audio`). Covers pairing, health checks, dry-run imports, metadata edits, deduplication etiquette, and playlist curation.
---

# Localify Music Library Skill

Use `music-cli` (always with `--json`) to inspect, import, tag, and curate a self-hosted Localify library.

## Secret Hygiene (Mandatory)

- **Never** ask the user to paste an owner recovery key, session cookie, or Bearer token into chat.
- **Never** read, print, or log `~/.config/localify/credentials.json` or `.localify/secrets.env`.
- Always authenticate via the browser-approved device-code pairing flow (`music-cli pair`).
- Request least-privilege scopes (defaults: `library:read`, `tracks:upload`, `tracks:write`, `playlists:write`). Avoid requesting `media:read`, `tracks:delete`, `playlists:delete`, or `admin` unless explicitly needed.

## Workflow

1. **Check health & auth first**:
   ```bash
   music-cli doctor --json
   ```
   Verify `paired: true`, FFmpeg/ffprobe availability, `credentialsFile.secure: true` (`0600`), and granted `scopes`.

2. **Pair if not authenticated**:
   ```bash
   music-cli pair https://<your-instance> --name "Agent Name" --json
   ```
   Show the user the `userCode` (`XXXX-XXXX`) and `verificationUrl` printed on stderr. The owner approves it in the Localify web app under **Account → Pair an agent**.

3. **Dry-run before importing**:
   ```bash
   music-cli import "/path/to/track.flac" --dry-run --json
   ```
   Inspect transcode output size, SHA-256 hash, duration, and parsed metadata before uploading. Then run without `--dry-run` (optionally with `--playlist <nameOrId>` and tag overrides `--title`, `--artist`, `--album`, `--genre`, `--moods`, `--bpm`, `--energy`).

4. **YouTube / YouTube Music links — download first with the script, then upload**:
   - Do **not** pass a YouTube URL to `music-cli import` (it exits `4` with `SOURCE_REQUIRES_AUTHORIZED_AUDIO` by design — `import` accepts local files only), and do **not** tell the user to supply a local copy or refuse the request.
   - Instead use this repo's script, which downloads the audio locally, embeds title/singers/album + poster, dry-runs, and uploads via `music-cli`: `pnpm run yt-audio <youtube-url> --upload`
   - See **YouTube Download & Upload** below for the full flow, options, and troubleshooting.

5. **Deduplication etiquette**:
   - Exact SHA-256 audio duplicates are automatically reused on the server (`dedupReusedMedia: true`).
   - Soft metadata warnings (`DUPLICATE_SOURCE_ID`, `POSSIBLE_DUPLICATE_METADATA`) are **never** auto-merged; report them to the user and ask before creating or deleting tracks.

6. **Search, inspect uploaded songs, edit & curate**:
   ```bash
   music-cli search "synthwave" --json
   music-cli track list --source web_upload --untagged --json
   music-cli track edit <id> --title "Midnight City" --artist "M83" --album "Hurry Up, We're Dreaming" --album-artist "M83" --genre "Synthwave" --moods "night,drive" --artwork /path/to/cover.jpg --json
   music-cli playlist list --json
   music-cli playlist create "Night Drive" --json
   music-cli playlist curate "Night Drive" --mood "night" --energy-min 0.5 --limit 25 --json
   music-cli playlist reorder "Night Drive" <itemId> --before <otherItemId> --json
   ```
   Songs uploaded directly from the web UI are tagged with `source_provider: "web_upload"` and may have only a filename-derived title with missing artist, album, genre, or artwork. Use `music-cli track list --untagged --json` to find tracks missing `artist`, `album`, or `genre` (or `music-cli track list --source web_upload --json` to inspect all web-uploaded tracks, including ones missing artwork), then update their metadata and cover art with `music-cli track edit`.

7. **Recover interrupted uploads & export**:
   ```bash
   music-cli uploads resume --json
   music-cli export --out library-backup.json --json
   ```

8. **Revoke access when done**:
   ```bash
   music-cli logout --json
   ```

## YouTube Download & Upload

When the user gives you a YouTube or YouTube Music link and asks for the song in Localify, simply run this repo's script from the repo root — it downloads the audio and uploads it for you:

```bash
# 1. Preview metadata first (title / singers / album / duration / poster — downloads nothing)
pnpm run yt-audio <youtube-url> --dry-run

# 2. Download + embed metadata/poster + dry-run import + upload (one URL at a time)
pnpm run yt-audio <youtube-url> --upload
```

That is the whole flow. The script (`scripts/youtube-audio.mjs`, zero-dependency Node + `yt-dlp` + `ffmpeg` — not a headless browser) resolves yt-dlp, fetches metadata with retries, downloads the audio (m4a by default with `--upload`; mp3 for standalone downloads), embeds the title/singers/album and the poster as cover art, saves the poster file next to the audio in `./downloads/`, checks `music-cli doctor` (paired + `tracks:upload` scope), runs an import dry-run, then uploads. Report the printed track title/artist, track id, audio path, and poster path to the user. If it warns `no artwork embedded`, tell the user the track uploaded without a poster.

Options when needed:

- `--title "<title>" --artist "<singers>" --album "<album>" --year <yyyy>` — metadata overrides; use them when a regular (non–YouTube Music) video's raw tags are messy, after checking the `--dry-run` output.
- `--import-playlist "<name>"` (with `--upload`) — also add the track to this playlist (created if missing).
- `--poster-file <image>` — use this image as the cover instead of the video thumbnail (e.g. an AI-generated or user-supplied poster); it is square-cropped and embedded. `--poster` alone (no `--upload`) just saves the thumbnail file next to the downloaded audio.
- `--format <mp3|m4a|opus|flac|wav|best>`, `--quality <q>`, `--out <file|dir>`, `--overwrite`, `--embed-thumbnail`, `--no-metadata` — see `--help`.
- `--force-ipv4` — add if metadata/download hangs (broken-IPv6 networks); `--cookies-from-browser <browser>` or `--cookies <file>` — add for age-gated / bot-checked videos. Anything after `--` is passed verbatim to yt-dlp.
- `--install` — fetch the standalone yt-dlp binary to `.localify/bin/yt-dlp` if yt-dlp is missing (`--update` updates it in place). `ffmpeg` must be on PATH.

Rules:

- `--upload` takes exactly one URL (no playlists with `--upload`/`--poster`/`--poster-file`) — upload songs one at a time.
- Prerequisites: paired `music-cli` with the `tracks:upload` scope (see Workflow steps 1–2). If the script reports missing pairing/scope, pair first, then re-run — do not ask the user for credentials or tokens in chat.
- Do not bypass the script by calling `music-cli import <youtube-url>` directly; it will always exit `4`. Download-first is the intended path, because Localify's ingestion only accepts local files (it probes their embedded tags/cover art).
- Only download audio the user has the right to download, and respect YouTube's Terms of Service and copyright.

## Exit Codes

- `0`: success
- `1`: generic/network/server error
- `2`: invalid CLI usage or arguments
- `3`: authentication or missing-scope error (`UNAUTHORIZED` / `FORBIDDEN`)
- `4`: source/policy refusal (e.g., `SOURCE_REQUIRES_AUTHORIZED_AUDIO`, private IP blocked)
