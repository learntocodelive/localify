/**
 * Browser-side direct audio upload helpers (zero external dependencies).
 * Uses the existing Localify 4-step upload lifecycle:
 *   POST /api/v1/uploads -> PUT /audio -> optional PUT /artwork -> POST /commit
 * Tracks uploaded directly from the UI are tagged with `sourceProvider: 'web_upload'`
 * and can be left with minimal metadata so an agent can organize them later.
 */

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB hard track limit
export const MAX_UPLOAD_ARTWORK_BYTES = 2 * 1024 * 1024; // 2 MiB hard cover limit

const EXT_TO_AUDIO = Object.freeze({
  '.m4a': { mime: 'audio/mp4', codec: 'aac', ext: 'm4a' },
  '.mp4': { mime: 'audio/mp4', codec: 'aac', ext: 'm4a' },
  '.aac': { mime: 'audio/aac', codec: 'aac', ext: 'aac' },
  '.mp3': { mime: 'audio/mpeg', codec: 'mp3', ext: 'mp3' },
  '.wav': { mime: 'audio/wav', codec: 'pcm', ext: 'wav' },
  '.flac': { mime: 'audio/flac', codec: 'flac', ext: 'flac' },
  '.ogg': { mime: 'audio/ogg', codec: 'vorbis', ext: 'ogg' },
  '.opus': { mime: 'audio/opus', codec: 'opus', ext: 'opus' },
  '.webm': { mime: 'audio/webm', codec: 'opus', ext: 'webm' },
});

const MIME_TO_AUDIO = Object.freeze({
  'audio/mp4': { mime: 'audio/mp4', codec: 'aac', ext: 'm4a' },
  'audio/x-m4a': { mime: 'audio/mp4', codec: 'aac', ext: 'm4a' },
  'audio/m4a': { mime: 'audio/mp4', codec: 'aac', ext: 'm4a' },
  'audio/aac': { mime: 'audio/aac', codec: 'aac', ext: 'aac' },
  'audio/x-aac': { mime: 'audio/aac', codec: 'aac', ext: 'aac' },
  'audio/mpeg': { mime: 'audio/mpeg', codec: 'mp3', ext: 'mp3' },
  'audio/mp3': { mime: 'audio/mpeg', codec: 'mp3', ext: 'mp3' },
  'audio/wav': { mime: 'audio/wav', codec: 'pcm', ext: 'wav' },
  'audio/x-wav': { mime: 'audio/wav', codec: 'pcm', ext: 'wav' },
  'audio/wave': { mime: 'audio/wav', codec: 'pcm', ext: 'wav' },
  'audio/flac': { mime: 'audio/flac', codec: 'flac', ext: 'flac' },
  'audio/x-flac': { mime: 'audio/flac', codec: 'flac', ext: 'flac' },
  'audio/ogg': { mime: 'audio/ogg', codec: 'vorbis', ext: 'ogg' },
  'audio/opus': { mime: 'audio/opus', codec: 'opus', ext: 'opus' },
  'audio/webm': { mime: 'audio/webm', codec: 'opus', ext: 'webm' },
});

function getExt(filename) {
  const name = String(filename || '').trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : '';
}

/**
 * Turns a filename like `my_great_song.mp3` into a clean default title `my great song`.
 */
export function titleFromFilename(filename) {
  const raw = String(filename || '').trim();
  if (!raw) return 'Untitled track';
  const dot = raw.lastIndexOf('.');
  const stem = dot > 0 ? raw.slice(0, dot) : raw;
  const cleaned = stem.replace(/[_\s]+/g, ' ').trim();
  return (cleaned || 'Untitled track').slice(0, 240);
}

/**
 * Maps a File-like `{ name, type, size }` object to upload MIME/codec/ext details.
 */
export function inferAudioUploadInfo(file) {
  if (!file) {
    return { ok: false, error: 'Choose an audio file to upload.' };
  }
  const size = Number(file.size) || 0;
  if (size <= 0) {
    return { ok: false, error: 'Selected file is empty.' };
  }
  if (size > MAX_UPLOAD_BYTES) {
    return { ok: false, tooLarge: true, error: 'File exceeds the 25 MiB upload limit. Import it via music-cli to transcode it first.' };
  }

  const ext = getExt(file.name);
  const rawMime = String(file.type || '').toLowerCase().split(';')[0].trim();
  const byExt = EXT_TO_AUDIO[ext];
  const byMime = MIME_TO_AUDIO[rawMime];
  const match = byMime || byExt;

  if (!match) {
    return {
      ok: false,
      error: `Unsupported audio format${ext ? ` (${ext})` : ''}. Try MP3, M4A, AAC, WAV, FLAC, OGG, Opus, or WebM.`,
    };
  }
  return { ok: true, ...match };
}

function isValidWebpBytes(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.byteLength < 12) return false;
  return (
    view[0] === 0x52 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x46 &&
    view[8] === 0x57 && view[9] === 0x45 && view[10] === 0x42 && view[11] === 0x50
  );
}

export async function sha256HexBrowser(arrayBuffer) {
  if (!globalThis.crypto?.subtle?.digest) {
    throw new Error('Uploading requires HTTPS (or localhost) so the browser can hash files securely.');
  }
  const digest = await crypto.subtle.digest('SHA-256', arrayBuffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Best-effort duration probe using an offscreen `<audio>` element.
 * Returns `0` cleanly if the browser cannot inspect duration quickly.
 */
export function probeAudioDurationMs(file, timeoutMs = 4000) {
  if (!file || typeof Audio === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    return Promise.resolve(0);
  }
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const audio = new Audio();
    let settled = false;
    const finish = (ms) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      audio.removeAttribute('src');
      try { audio.load(); } catch { /* ignore */ }
      URL.revokeObjectURL(objectUrl);
      resolve(Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0);
    };
    const timer = setTimeout(() => finish(0), timeoutMs);
    audio.preload = 'metadata';
    audio.addEventListener('loadedmetadata', () => {
      const sec = audio.duration;
      finish(Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0);
    }, { once: true });
    audio.addEventListener('error', () => finish(0), { once: true });
    audio.src = objectUrl;
  });
}

/**
 * Center-crops an image file to a 512x512 WebP Blob for cover art.
 * Returns `null` if the browser cannot decode the image or encode WebP.
 */
export async function convertCoverImageToWebp(file, { size = 512, quality = 0.84 } = {}) {
  if (!file || typeof document === 'undefined') return null;

  let bitmap = null;
  let fallbackImg = null;
  let objectUrl = null;
  try {
    let sourceWidth = 0;
    let sourceHeight = 0;
    let drawSource = null;

    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(file);
      sourceWidth = bitmap.width;
      sourceHeight = bitmap.height;
      drawSource = bitmap;
    } else {
      objectUrl = URL.createObjectURL(file);
      fallbackImg = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Could not decode cover image.'));
        img.src = objectUrl;
      });
      sourceWidth = fallbackImg.naturalWidth;
      sourceHeight = fallbackImg.naturalHeight;
      drawSource = fallbackImg;
    }

    if (!sourceWidth || !sourceHeight) return null;

    // Keep an already square, <=512x512, valid WebP as-is to avoid unnecessary re-encoding.
    if (
      String(file.type || '').toLowerCase() === 'image/webp' &&
      sourceWidth === sourceHeight &&
      sourceWidth <= size &&
      file.size > 0 &&
      file.size <= MAX_UPLOAD_ARTWORK_BYTES
    ) {
      const buf = await file.arrayBuffer();
      if (isValidWebpBytes(buf)) {
        return new Blob([buf], { type: 'image/webp' });
      }
    }
    const crop = Math.min(sourceWidth, sourceHeight);
    const sx = (sourceWidth - crop) / 2;
    const sy = (sourceHeight - crop) / 2;

    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(drawSource, sx, sy, crop, crop, 0, 0, size, size);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
    if (!blob || blob.size === 0 || blob.size > MAX_UPLOAD_ARTWORK_BYTES || blob.type !== 'image/webp') {
      return null;
    }
    const headerBuf = await blob.slice(0, 12).arrayBuffer();
    return isValidWebpBytes(headerBuf) ? blob : null;
  } catch {
    return null;
  } finally {
    bitmap?.close?.();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

async function readJsonSafe(res) {
  return res.json().catch(() => ({}));
}

/**
 * Uploads one audio file directly from the browser using session cookies + CSRF.
 */
export async function uploadTrackFromBrowser({
  file,
  title,
  artist = null,
  album = null,
  genre = null,
  year = null,
  playlistId = null,
  coverFile = null,
  durationMs = null,
  csrfToken,
  onStage = () => {},
  signal,
  fetchFn = fetch,
}) {
  const info = inferAudioUploadInfo(file);
  if (!info.ok) {
    return { ok: false, error: info.error };
  }

  const baseHeaders = {};
  if (csrfToken) baseHeaders['x-csrf-token'] = csrfToken;

  onStage('Reading audio file…');
  let sha256;
  let audioBuffer;
  try {
    audioBuffer = await file.arrayBuffer();
    sha256 = await sha256HexBrowser(audioBuffer);
  } catch (err) {
    return { ok: false, error: err?.message || 'Could not read audio file.' };
  }
  const resolvedDurationMs = Number.isFinite(durationMs) && durationMs >= 0
    ? Math.round(durationMs)
    : await probeAudioDurationMs(file);

  const cleanTitle = String(title || '').trim() || titleFromFilename(file.name);
  const cleanArtist = artist && String(artist).trim() ? String(artist).trim() : null;
  const cleanAlbum = album && String(album).trim() ? String(album).trim() : null;
  const cleanGenre = genre && String(genre).trim() ? String(genre).trim() : null;
  const cleanYear = year !== null && year !== undefined && String(year).trim() !== ''
    ? Number.parseInt(String(year), 10)
    : null;

  onStage('Preparing upload…');
  const createRes = await fetchFn('/api/v1/uploads', {
    method: 'POST',
    credentials: 'same-origin',
    signal,
    headers: { ...baseHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      sha256,
      bytes: audioBuffer.byteLength,
      mime: info.mime,
      codec: info.codec,
      title: cleanTitle,
      artist: cleanArtist,
      durationMs: resolvedDurationMs,
      sourceProvider: 'web_upload',
    }),
  });
  const createData = await readJsonSafe(createRes);
  if (!createRes.ok) {
    return {
      ok: false,
      status: createRes.status,
      error: createData?.error?.message || `Upload reservation failed (HTTP ${createRes.status}).`,
    };
  }

  const uploadId = createData.upload.id;
  const abortBestEffort = async () => {
    try {
      await fetchFn(`/api/v1/uploads/${encodeURIComponent(uploadId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: baseHeaders,
      });
    } catch {
      // Best-effort cleanup
    }
  };

  let commitStarted = false;
  try {
    if (!createData.dedupReusedMedia && createData.upload.state === 'reserved') {
      onStage('Uploading audio…');
      const putAudioRes = await fetchFn(`/api/v1/uploads/${encodeURIComponent(uploadId)}/audio`, {
        method: 'PUT',
        credentials: 'same-origin',
        signal,
        headers: { ...baseHeaders, 'content-type': info.mime },
        body: audioBuffer,
      });
      if (!putAudioRes.ok) {
        const errData = await readJsonSafe(putAudioRes);
        await abortBestEffort();
        return {
          ok: false,
          status: putAudioRes.status,
          error: errData?.error?.message || `Audio upload failed (HTTP ${putAudioRes.status}).`,
        };
      }
    }

    let skippedArtwork = false;
    let artworkWarning = null;
    if (coverFile) {
      onStage('Preparing cover art…');
      const webpBlob = await convertCoverImageToWebp(coverFile);
      if (webpBlob) {
        onStage('Uploading cover art…');
        const putArtRes = await fetchFn(`/api/v1/uploads/${encodeURIComponent(uploadId)}/artwork`, {
          method: 'PUT',
          credentials: 'same-origin',
          signal,
          headers: { ...baseHeaders, 'content-type': 'image/webp' },
          body: webpBlob,
        });
        if (!putArtRes.ok) {
          skippedArtwork = true;
          artworkWarning = `cover image skipped (HTTP ${putArtRes.status})`;
        }
      } else {
        skippedArtwork = true;
        artworkWarning = 'cover image skipped (unsupported format)';
      }
    }

    commitStarted = true;
    onStage('Saving track to library…');
    const commitRes = await fetchFn(`/api/v1/uploads/${encodeURIComponent(uploadId)}/commit`, {
      method: 'POST',
      credentials: 'same-origin',
      signal,
      headers: { ...baseHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: cleanTitle,
        artist: cleanArtist,
        album: cleanAlbum,
        genre: cleanGenre,
        year: Number.isInteger(cleanYear) ? cleanYear : null,
        durationMs: resolvedDurationMs,
        sourceProvider: 'web_upload',
        playlistId: playlistId || null,
      }),
    });
    const commitData = await readJsonSafe(commitRes);
    if (!commitRes.ok) {
      await abortBestEffort();
      return {
        ok: false,
        status: commitRes.status,
        error: commitData?.error?.message || `Could not save track (HTTP ${commitRes.status}).`,
      };
    }

    return {
      ok: true,
      track: commitData.track,
      dedupReusedMedia: Boolean(commitData.dedupReusedMedia),
      warnings: createData.warnings || [],
      skippedArtwork,
      artworkWarning,
    };
  } catch (err) {
    await abortBestEffort();
    if (err?.name === 'AbortError') {
      return { ok: false, aborted: true, mayHaveCommitted: commitStarted, error: 'Upload cancelled.' };
    }
    return { ok: false, mayHaveCommitted: commitStarted, error: err?.message || 'Upload failed.' };
  }
}
