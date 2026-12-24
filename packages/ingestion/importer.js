/**
 * @localify/ingestion — End-to-End Importer Client
 * Orchestrates source resolution -> FFmpeg pipeline -> reserve/dedup -> upload -> commit -> cleanup.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { processAudioFile } from './media.js';
import {
  collectLocalAudioFiles,
  downloadAuthorizedHttpsAudio,
  resolveSourceInput,
} from './sources.js';

/**
 * Imports one local file or authorized direct HTTPS audio source to a Localify instance.
 * Supports either Bearer token auth (`token`) or cookie + CSRF (`cookie`, `csrfToken`).
 */
export async function importSingleTrack({
  source,
  baseUrl,
  auth = {},
  playlistId = null,
  overrides = {},
  dryRun = false,
  normalizeLoudness = true,
  fetchFn = fetch,
}) {
  const resolved = resolveSourceInput(source);
  if (resolved.kind === 'provider_reference') {
    return {
      ok: false,
      code: resolved.code,
      message: resolved.message,
      canonical: resolved.canonical,
    };
  }
  if (resolved.kind === 'invalid') {
    return { ok: false, code: resolved.code, message: resolved.message };
  }

  let inputPath = resolved.path;
  let sourceUrl = null;
  let dlTmpDir = null;

  try {
    if (resolved.kind === 'https_url') {
      dlTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localify-dl-'));
      const dl = await downloadAuthorizedHttpsAudio(resolved.url, path.join(dlTmpDir, 'source.audio'), {
        fetchFn,
      });
      inputPath = dl.destPath;
      sourceUrl = dl.finalUrl;
    }

    const processed = processAudioFile(inputPath, { normalizeLoudness });
    try {
      const metadata = {
        ...processed.metadata,
        ...overrides,
        sourceUrl: overrides.sourceUrl ?? sourceUrl,
        playlistId,
      };

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          audioBytes: processed.audio.bytes,
          audioSha256: processed.audio.sha256,
          normalized: processed.audio.normalized,
          hasArtwork: Boolean(processed.artwork),
          artworkBytes: processed.artwork?.bytes || 0,
          metadata,
        };
      }

      const base = baseUrl.replace(/\/+$/, '');
      const baseHeaders = {};
      if (auth.token) baseHeaders.authorization = `Bearer ${auth.token}`;
      if (auth.cookie) baseHeaders.cookie = auth.cookie;
      if (auth.csrfToken) baseHeaders['x-csrf-token'] = auth.csrfToken;
      if (auth.origin) baseHeaders.origin = auth.origin;

      // 1. Reserve upload / check dedup & quota
      const createRes = await fetchFn(`${base}/api/v1/uploads`, {
        method: 'POST',
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          sha256: processed.audio.sha256,
          bytes: processed.audio.bytes,
          mime: processed.audio.mime,
          codec: processed.audio.codec,
          title: metadata.title,
          artist: metadata.artist,
          durationMs: metadata.durationMs,
          sourceProvider: metadata.sourceProvider || null,
          sourceId: metadata.sourceId || null,
        }),
      });
      const createData = await createRes.json();
      if (!createRes.ok) {
        return { ok: false, status: createRes.status, error: createData.error || createData };
      }

      const uploadId = createData.upload.id;

      // 2. Upload audio only if not deduplicated by exact SHA-256
      if (!createData.dedupReusedMedia && createData.upload.state === 'reserved') {
        const audioBuf = fs.readFileSync(processed.audio.outputPath);
        const putAudioRes = await fetchFn(`${base}/api/v1/uploads/${uploadId}/audio`, {
          method: 'PUT',
          headers: { ...baseHeaders, 'content-type': processed.audio.mime },
          body: audioBuf,
        });
        if (!putAudioRes.ok) {
          const errData = await putAudioRes.json().catch(() => ({}));
          return { ok: false, status: putAudioRes.status, error: errData.error || errData };
        }
      }

      // 3. Upload optional 512x512 WebP cover art
      if (processed.artwork) {
        const artBuf = fs.readFileSync(processed.artwork.outputPath);
        const putArtRes = await fetchFn(`${base}/api/v1/uploads/${uploadId}/artwork`, {
          method: 'PUT',
          headers: { ...baseHeaders, 'content-type': 'image/webp' },
          body: artBuf,
        });
        if (!putArtRes.ok) {
          const errData = await putArtRes.json().catch(() => ({}));
          return { ok: false, status: putArtRes.status, error: errData.error || errData };
        }
      }

      // 4. Atomic commit
      const commitRes = await fetchFn(`${base}/api/v1/uploads/${uploadId}/commit`, {
        method: 'POST',
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(metadata),
      });
      const commitData = await commitRes.json();
      if (!commitRes.ok) {
        return { ok: false, status: commitRes.status, error: commitData.error || commitData };
      }

      return {
        ok: true,
        ...commitData,
        warnings: createData.warnings || [],
        quotaWarning: Boolean(createData.quotaWarning),
      };
    } finally {
      processed.cleanup();
    }
  } finally {
    if (dlTmpDir) fs.rmSync(dlTmpDir, { recursive: true, force: true });
  }
}

export { collectLocalAudioFiles, resolveSourceInput };
