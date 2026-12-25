---
name: music-library
description: Manage a user's self-hosted Localify music library using the zero-dependency `music-cli` command. Covers pairing, health checks, dry-run imports, metadata edits, deduplication etiquette, and playlist curation.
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

4. **Handle policy errors cleanly (exit code `4`)**:
   - YouTube and YouTube Music URLs return `SOURCE_REQUIRES_AUTHORIZED_AUDIO` (exit `4`). Do **not** attempt to scrape or bypass DRM/streams. Explain that Localify only accepts authorized local audio files or direct public HTTPS audio URLs, and ask the user for a local/authorized copy.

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

## Exit Codes

- `0`: success
- `1`: generic/network/server error
- `2`: invalid CLI usage or arguments
- `3`: authentication or missing-scope error (`UNAUTHORIZED` / `FORBIDDEN`)
- `4`: source/policy refusal (e.g., `SOURCE_REQUIRES_AUTHORIZED_AUDIO`, private IP blocked)
