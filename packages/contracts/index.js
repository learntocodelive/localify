/**
 * @localify/contracts
 * Shared constants, permission scopes, error codes, and strict request validators
 * used across the Worker API, CLI, and web client.
 */

export const API_VERSION = 'v1';
export const API_PREFIX = '/api/v1';

// Capacity & timing constants from the finalized v1 spec
export const MAX_TRACK_BYTES = 25 * 1024 * 1024; // 25 MiB hard track limit
export const MAX_ARTWORK_BYTES = 2 * 1024 * 1024; // 2 MiB hard cover art limit
export const MAX_SOURCE_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB pre-transcode cap
export const SLICE_SIZE_BYTES = 1024 * 1024; // 1 MiB audio cache slices
export const DEFAULT_STORAGE_HARD_CAP_MIB = 9000;
export const STORAGE_WARN_RATIO = 0.8;
export const STORAGE_STOP_RATIO = 0.9;
export const DEFAULT_MONTHLY_WRITE_LIMIT = 100_000;
export const DEFAULT_MONTHLY_READ_LIMIT = 2_000_000;
export const DEFAULT_MONTHLY_EGRESS_LIMIT_MIB = 15_000; // B2 3x free egress guideline on 5 GiB
export const SYNC_PAGE_MAX = 200;
export const SYNC_PAGE_DEFAULT = 100;
export const TOMBSTONE_RETENTION_DAYS = 90;
export const TOMBSTONE_RETENTION_MS = TOMBSTONE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
export const AGENT_TOKEN_TTL_DAYS = 90;
export const AGENT_TOKEN_TTL_MS = AGENT_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const PAIRING_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 unambiguous chars (no 0/1/I/O)

export const SESSION_COOKIE_NAME = '__Host-session';
export const DEV_SESSION_COOKIE_NAME = 'localify_session';
export const CSRF_HEADER_NAME = 'x-csrf-token';

export const SCOPES = Object.freeze({
  LIBRARY_READ: 'library:read',
  MEDIA_READ: 'media:read',
  TRACKS_UPLOAD: 'tracks:upload',
  TRACKS_WRITE: 'tracks:write',
  TRACKS_DELETE: 'tracks:delete',
  PLAYLISTS_WRITE: 'playlists:write',
  PLAYLISTS_DELETE: 'playlists:delete',
  ADMIN: 'admin',
});

export const OWNER_SCOPES = Object.freeze([
  SCOPES.LIBRARY_READ,
  SCOPES.MEDIA_READ,
  SCOPES.TRACKS_UPLOAD,
  SCOPES.TRACKS_WRITE,
  SCOPES.TRACKS_DELETE,
  SCOPES.PLAYLISTS_WRITE,
  SCOPES.PLAYLISTS_DELETE,
  SCOPES.ADMIN,
]);

export const DEFAULT_AGENT_SCOPES = Object.freeze([
  SCOPES.LIBRARY_READ,
  SCOPES.TRACKS_UPLOAD,
  SCOPES.TRACKS_WRITE,
  SCOPES.PLAYLISTS_WRITE,
]);

export const SENSITIVE_SCOPES = Object.freeze([
  SCOPES.MEDIA_READ,
  SCOPES.TRACKS_DELETE,
  SCOPES.PLAYLISTS_DELETE,
  SCOPES.ADMIN,
]);

export const ALL_VALID_SCOPES = new Set(Object.values(SCOPES));

export const ERROR_CODES = Object.freeze({
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  CSRF_INVALID: 'CSRF_INVALID',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  BAD_REQUEST: 'BAD_REQUEST',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  CONFLICT: 'CONFLICT',
  GONE: 'GONE',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNPROCESSABLE: 'UNPROCESSABLE',
  RATE_LIMITED: 'RATE_LIMITED',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  USAGE_UNAVAILABLE: 'USAGE_UNAVAILABLE',
  STORAGE_NOT_CONFIGURED: 'STORAGE_NOT_CONFIGURED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isSafeId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

export function isValidSha256Hex(value) {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

export function currentUsagePeriod(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function jsonError(code, message, status, extra = undefined) {
  const body = { error: { code, message, ...(extra ? { details: extra } : {}) } };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export function jsonOk(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });
}

/**
 * Validates POST /api/v1/auth/login payload.
 */
export function validateLoginPayload(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const recoveryKey = typeof data.recoveryKey === 'string' ? data.recoveryKey.trim() : '';
  if (recoveryKey.length < 24 || recoveryKey.length > 256) {
    return { ok: false, error: 'Invalid recovery key format.' };
  }
  const deviceName =
    typeof data.deviceName === 'string' && data.deviceName.trim()
      ? data.deviceName.trim().slice(0, 80)
      : 'Browser Session';
  return { ok: true, value: { recoveryKey, deviceName } };
}

/**
 * Validates query params for GET /api/v1/sync?after=&limit=
 */
export function parseSyncQuery(url) {
  const afterRaw = url.searchParams.get('after');
  const limitRaw = url.searchParams.get('limit');

  const after = afterRaw === null || afterRaw === '' ? 0 : Number.parseInt(afterRaw, 10);
  if (!Number.isInteger(after) || after < 0) {
    return { ok: false, error: '"after" must be a non-negative integer cursor.' };
  }

  let limit = SYNC_PAGE_DEFAULT;
  if (limitRaw !== null && limitRaw !== '') {
    limit = Number.parseInt(limitRaw, 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > SYNC_PAGE_MAX) {
      return { ok: false, error: `"limit" must be an integer between 1 and ${SYNC_PAGE_MAX}.` };
    }
  }
  return { ok: true, value: { after, limit } };
}

/**
 * Validates pagination query params for GET /api/v1/library?limit=&offset=
 */
export function parseLibraryQuery(url) {
  const limitRaw = url.searchParams.get('limit');
  const offsetRaw = url.searchParams.get('offset');
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : SYNC_PAGE_MAX;
  const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > SYNC_PAGE_MAX) {
    return { ok: false, error: `"limit" must be an integer between 1 and ${SYNC_PAGE_MAX}.` };
  }
  if (!Number.isInteger(offset) || offset < 0) {
    return { ok: false, error: '"offset" must be a non-negative integer.' };
  }
  return { ok: true, value: { limit, offset } };
}

/**
 * Parses a single HTTP byte-range header per RFC 9110 §14.2.
 */
export function parseRangeHeader(header, totalBytes) {
  if (!header || !header.trim()) return { kind: 'full' };
  const unitMatch = header.trim().match(/^bytes\s*=\s*(.+)$/i);
  if (!unitMatch) return { kind: 'full' };
  const spec = unitMatch[1].trim();
  if (spec.includes(',')) return { kind: 'full' };
  if (totalBytes === 0) return { kind: 'unsatisfiable' };
  const m = spec.match(/^(\d*)-(\d*)$/);
  if (!m || (m[1] === '' && m[2] === '')) return { kind: 'unsatisfiable' };
  if (m[1] === '') {
    const suffix = Number.parseInt(m[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    return { kind: 'partial', start: Math.max(0, totalBytes - suffix), end: totalBytes - 1 };
  }
  const start = Number.parseInt(m[1], 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalBytes) return { kind: 'unsatisfiable' };
  if (m[2] === '') return { kind: 'partial', start, end: totalBytes - 1 };
  const rawEnd = Number.parseInt(m[2], 10);
  if (!Number.isFinite(rawEnd) || rawEnd < start) return { kind: 'unsatisfiable' };
  return { kind: 'partial', start, end: Math.min(rawEnd, totalBytes - 1) };
}

// ── Milestone 2: Ingestion & CRUD validators ──────────────────────────────────

export const ALLOWED_AUDIO_MIMES = new Set([
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/x-aac',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/flac',
  'audio/x-flac',
  'audio/ogg',
  'audio/opus',
  'audio/webm',
]);

export function audioExtFromMime(mime) {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  if (m === 'audio/mpeg' || m === 'audio/mp3') return 'mp3';
  if (m === 'audio/aac' || m === 'audio/x-aac') return 'aac';
  if (m === 'audio/wav' || m === 'audio/x-wav' || m === 'audio/wave') return 'wav';
  if (m === 'audio/flac' || m === 'audio/x-flac') return 'flac';
  if (m === 'audio/ogg') return 'ogg';
  if (m === 'audio/opus') return 'opus';
  if (m === 'audio/webm') return 'webm';
  return 'm4a';
}

export const ALLOWED_ARTWORK_MIMES = new Set(['image/webp']);

export const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  '.m4a',
  '.mp3',
  '.wav',
  '.flac',
  '.ogg',
  '.opus',
  '.aac',
  '.webm',
  '.mp4',
]);

export function normalizeTextKey(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function cleanOptString(value, maxLen = 200) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function cleanOptNumber(value, min, max) {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  return n;
}

/**
 * Validates WebP container header (`RIFF` <size> `WEBP`).
 */
export function isValidWebpHeader(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.byteLength < 12) return false;
  return (
    view[0] === 0x52 && // R
    view[1] === 0x49 && // I
    view[2] === 0x46 && // F
    view[3] === 0x46 && // F
    view[8] === 0x57 && // W
    view[9] === 0x45 && // E
    view[10] === 0x42 && // B
    view[11] === 0x50 // P
  );
}

/**
 * Validates POST /api/v1/uploads payload.
 */
export function validateCreateUploadPayload(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const sha256 = typeof data.sha256 === 'string' ? data.sha256.trim().toLowerCase() : '';
  if (!isValidSha256Hex(sha256)) {
    return { ok: false, error: 'sha256 must be a 64-character hex digest.' };
  }
  const bytes = Number(data.bytes);
  if (!Number.isInteger(bytes) || bytes <= 0) {
    return { ok: false, error: 'bytes must be a positive integer.' };
  }
  if (bytes > MAX_TRACK_BYTES) {
    return {
      ok: false,
      tooLarge: true,
      error: `Track exceeds v1 limit of ${MAX_TRACK_BYTES} bytes (25 MiB).`,
    };
  }
  const idempotencyKey = cleanOptString(data.idempotencyKey, 128);
  const title = cleanOptString(data.title, 200);
  const artist = cleanOptString(data.artist, 200);
  const durationMs = cleanOptNumber(data.durationMs, 0, 24 * 60 * 60 * 1000);
  const sourceProvider = cleanOptString(data.sourceProvider, 64);
  const sourceId = cleanOptString(data.sourceId, 200);
  const mime = cleanOptString(data.mime, 64) || 'audio/mp4';
  const codec = cleanOptString(data.codec, 64) || 'aac';

  if (durationMs === undefined) {
    return { ok: false, error: 'durationMs must be a non-negative number.' };
  }
  if (!ALLOWED_AUDIO_MIMES.has(mime.toLowerCase())) {
    return { ok: false, error: `Unsupported audio MIME type: ${mime}` };
  }

  return {
    ok: true,
    value: {
      sha256,
      bytes,
      idempotencyKey,
      title,
      artist,
      durationMs: durationMs === null ? null : Math.round(durationMs),
      sourceProvider,
      sourceId,
      mime: mime.toLowerCase(),
      codec: codec.toLowerCase(),
    },
  };
}

/**
 * Validates POST /api/v1/uploads/:id/commit payload.
 */
export function validateCommitUploadPayload(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const title = cleanOptString(data.title, 240);
  if (!title) {
    return { ok: false, error: 'title is required.' };
  }
  const durationMs = cleanOptNumber(data.durationMs, 0, 24 * 60 * 60 * 1000);
  if (durationMs === undefined || durationMs === null) {
    return { ok: false, error: 'durationMs must be a non-negative integer.' };
  }
  const year = cleanOptNumber(data.year, 1850, 2200);
  const bpm = cleanOptNumber(data.bpm, 1, 400);
  const energy = cleanOptNumber(data.energy, 0, 1);
  const loudnessLufs = cleanOptNumber(data.loudnessLufs, -70, 5);
  const truePeakDb = cleanOptNumber(data.truePeakDb, -70, 10);
  if (year === undefined || bpm === undefined || energy === undefined || loudnessLufs === undefined || truePeakDb === undefined) {
    return { ok: false, error: 'One or more numeric metadata fields are out of range.' };
  }

  let moods = null;
  if (Array.isArray(data.moods)) {
    moods = data.moods
      .filter((m) => typeof m === 'string' && m.trim())
      .map((m) => m.trim().slice(0, 40))
      .slice(0, 12);
  }

  const playlistId = cleanOptString(data.playlistId, 64);
  if (playlistId && !isValidUuid(playlistId)) {
    return { ok: false, error: 'playlistId must be a valid UUID.' };
  }

  const sourceUrl = cleanOptString(data.sourceUrl, 1000);
  if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) {
    return { ok: false, error: 'sourceUrl must start with http:// or https://.' };
  }

  return {
    ok: true,
    value: {
      title,
      artist: cleanOptString(data.artist, 240),
      album: cleanOptString(data.album, 240),
      albumArtist: cleanOptString(data.albumArtist, 240),
      durationMs: Math.round(durationMs),
      genre: cleanOptString(data.genre, 100),
      year: year === null ? null : Math.round(year),
      bpm,
      energy,
      moods,
      loudnessLufs,
      truePeakDb,
      sourceProvider: cleanOptString(data.sourceProvider, 64),
      sourceId: cleanOptString(data.sourceId, 200),
      sourceUrl,
      playlistId,
    },
  };
}

/**
 * Validates PATCH /api/v1/tracks/:id payload (with optimistic concurrency `baseRevision`).
 */
export function validateTrackPatchPayload(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const baseRevision = Number(data.baseRevision);
  if (!Number.isInteger(baseRevision) || baseRevision < 1) {
    return { ok: false, error: 'baseRevision must be a positive integer.' };
  }
  const patch = {};
  for (const field of ['title', 'artist', 'album', 'albumArtist', 'genre']) {
    if (field in data) {
      const cleaned = cleanOptString(data[field], 240);
      if (cleaned === undefined) return { ok: false, error: `${field} must be a string or null.` };
      if (field === 'title' && !cleaned) return { ok: false, error: 'title cannot be empty.' };
      patch[field] = cleaned;
    }
  }
  if ('year' in data) {
    const y = cleanOptNumber(data.year, 1850, 2200);
    if (y === undefined) return { ok: false, error: 'year out of range.' };
    patch.year = y === null ? null : Math.round(y);
  }
  if ('bpm' in data) {
    const b = cleanOptNumber(data.bpm, 1, 400);
    if (b === undefined) return { ok: false, error: 'bpm out of range.' };
    patch.bpm = b;
  }
  if ('energy' in data) {
    const e = cleanOptNumber(data.energy, 0, 1);
    if (e === undefined) return { ok: false, error: 'energy out of range (0..1).' };
    patch.energy = e;
  }
  if ('moods' in data) {
    if (data.moods === null) patch.moods = null;
    else if (Array.isArray(data.moods)) {
      patch.moods = data.moods.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim().slice(0, 40)).slice(0, 12);
    } else return { ok: false, error: 'moods must be an array of strings or null.' };
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, error: 'No editable fields provided.' };
  }
  return { ok: true, value: { baseRevision, patch } };
}

export function validateCreatePlaylistPayload(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const name = cleanOptString(data.name, 120);
  if (!name) return { ok: false, error: 'Playlist name is required.' };
  const description = cleanOptString(data.description, 500);
  return { ok: true, value: { name, description } };
}

// ── Milestone 4: Playlists, fractional sort keys & batch mutations ────────────

export const MAX_MUTATION_BATCH = 50;

export const MUTATION_TYPES = Object.freeze({
  TRACK_PATCH: 'track.patch',
  TRACK_DELETE: 'track.delete',
  PLAYLIST_CREATE: 'playlist.create',
  PLAYLIST_PATCH: 'playlist.patch',
  PLAYLIST_DELETE: 'playlist.delete',
  PLAYLIST_ITEM_ADD: 'playlist_item.add',
  PLAYLIST_ITEM_MOVE: 'playlist_item.move',
  PLAYLIST_ITEM_REMOVE: 'playlist_item.remove',
});

export const ALL_MUTATION_TYPES = new Set(Object.values(MUTATION_TYPES));

export const MUTATION_SCOPES = Object.freeze({
  [MUTATION_TYPES.TRACK_PATCH]: SCOPES.TRACKS_WRITE,
  [MUTATION_TYPES.TRACK_DELETE]: SCOPES.TRACKS_DELETE,
  [MUTATION_TYPES.PLAYLIST_CREATE]: SCOPES.PLAYLISTS_WRITE,
  [MUTATION_TYPES.PLAYLIST_PATCH]: SCOPES.PLAYLISTS_WRITE,
  [MUTATION_TYPES.PLAYLIST_DELETE]: SCOPES.PLAYLISTS_DELETE,
  [MUTATION_TYPES.PLAYLIST_ITEM_ADD]: SCOPES.PLAYLISTS_WRITE,
  [MUTATION_TYPES.PLAYLIST_ITEM_MOVE]: SCOPES.PLAYLISTS_WRITE,
  [MUTATION_TYPES.PLAYLIST_ITEM_REMOVE]: SCOPES.PLAYLISTS_WRITE,
});

const SORT_KEY_STEP = 1000;

/**
 * Computes a fractional `sort_key` between `prevKey` and `nextKey` for conflict-free
 * playlist reordering. Handles head, middle, tail, empty, reversed, and identical keys.
 */
export function computeFractionalSortKey(prevKey, nextKey) {
  const hasPrev = prevKey !== null && prevKey !== undefined && Number.isFinite(Number(prevKey));
  const hasNext = nextKey !== null && nextKey !== undefined && Number.isFinite(Number(nextKey));

  if (!hasPrev && !hasNext) return SORT_KEY_STEP;
  if (hasPrev && !hasNext) return Number(prevKey) + SORT_KEY_STEP;
  if (!hasPrev && hasNext) return Number(nextKey) - SORT_KEY_STEP;

  const p = Number(prevKey);
  const n = Number(nextKey);
  if (p === n) {
    // Identical-key nudge so concurrent inserts remain stably distinct (id breaks any tie)
    const nudge = Math.max(1e-6, Math.abs(p) * 1e-9);
    return p + nudge;
  }

  const lo = Math.min(p, n);
  const hi = Math.max(p, n);
  const mid = lo + (hi - lo) / 2;
  if (mid > lo && mid < hi) return mid;

  // IEEE-754 precision floor reached; nudge cleanly off lo
  const fallback = Math.max(Number.EPSILON * Math.max(1, Math.abs(lo)), 1e-12);
  return lo + fallback;
}

/**
 * Validates PATCH /api/v1/playlists/:id payload.
 */
export function validatePatchPlaylistPayload(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const baseRevision = Number(data.baseRevision);
  if (!Number.isInteger(baseRevision) || baseRevision < 1) {
    return { ok: false, error: 'baseRevision must be a positive integer.' };
  }
  const patch = {};
  if ('name' in data) {
    const name = cleanOptString(data.name, 120);
    if (name === undefined || !name) {
      return { ok: false, error: 'Playlist name must be a non-empty string.' };
    }
    patch.name = name;
  }
  if ('description' in data) {
    const description = cleanOptString(data.description, 500);
    if (description === undefined) {
      return { ok: false, error: 'description must be a string or null.' };
    }
    patch.description = description;
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, error: 'No editable playlist fields provided.' };
  }
  return { ok: true, value: { baseRevision, patch } };
}

/**
 * Validates POST /api/v1/playlists/:id/items payload.
 */
export function validateAddPlaylistItemPayload(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const trackId = typeof data.trackId === 'string' ? data.trackId.trim() : '';
  if (!isValidUuid(trackId)) {
    return { ok: false, error: 'trackId must be a valid UUID.' };
  }

  let id = null;
  if (data.id !== undefined && data.id !== null && data.id !== '') {
    if (typeof data.id !== 'string' || !isValidUuid(data.id.trim())) {
      return { ok: false, error: 'id must be a valid UUID.' };
    }
    id = data.id.trim();
  }

  let sortKey = null;
  if (data.sortKey !== undefined && data.sortKey !== null && data.sortKey !== '') {
    const n = Number(data.sortKey);
    if (!Number.isFinite(n)) {
      return { ok: false, error: 'sortKey must be a finite number.' };
    }
    sortKey = n;
  }

  let afterItemId = null;
  if (data.afterItemId !== undefined && data.afterItemId !== null && data.afterItemId !== '') {
    if (typeof data.afterItemId !== 'string' || !isValidUuid(data.afterItemId.trim())) {
      return { ok: false, error: 'afterItemId must be a valid UUID.' };
    }
    afterItemId = data.afterItemId.trim();
  }

  let beforeItemId = null;
  if (data.beforeItemId !== undefined && data.beforeItemId !== null && data.beforeItemId !== '') {
    if (typeof data.beforeItemId !== 'string' || !isValidUuid(data.beforeItemId.trim())) {
      return { ok: false, error: 'beforeItemId must be a valid UUID.' };
    }
    beforeItemId = data.beforeItemId.trim();
  }

  return { ok: true, value: { id, trackId, sortKey, afterItemId, beforeItemId } };
}

/**
 * Validates PATCH /api/v1/playlists/:id/items/:itemId payload.
 */
export function validatePatchPlaylistItemPayload(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const baseRevision = Number(data.baseRevision);
  if (!Number.isInteger(baseRevision) || baseRevision < 1) {
    return { ok: false, error: 'baseRevision must be a positive integer.' };
  }
  const sortKey = Number(data.sortKey);
  if (!Number.isFinite(sortKey)) {
    return { ok: false, error: 'sortKey must be a finite number.' };
  }
  return { ok: true, value: { baseRevision, sortKey } };
}

/**
 * Validates POST /api/v1/mutations payload (array of <= 50 mutations).
 */
export function validateMutationsPayload(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  if (!Array.isArray(data.mutations) || data.mutations.length === 0) {
    return { ok: false, error: 'mutations must be a non-empty array.' };
  }
  if (data.mutations.length > MAX_MUTATION_BATCH) {
    return { ok: false, error: `mutations batch exceeds maximum of ${MAX_MUTATION_BATCH}.` };
  }

  const normalized = [];
  for (let i = 0; i < data.mutations.length; i += 1) {
    const m = data.mutations[i];
    if (!m || typeof m !== 'object') {
      return { ok: false, error: `mutations[${i}] must be an object.` };
    }
    const mutationId = typeof m.mutationId === 'string' ? m.mutationId.trim() : '';
    if (!isSafeId(mutationId)) {
      return { ok: false, error: `mutations[${i}].mutationId must be a safe non-empty ID.` };
    }
    const type = typeof m.type === 'string' ? m.type.trim() : '';
    if (!ALL_MUTATION_TYPES.has(type)) {
      return { ok: false, error: `mutations[${i}].type is unsupported: ${type}` };
    }

    const requiresExistingEntity =
      type !== MUTATION_TYPES.PLAYLIST_CREATE && type !== MUTATION_TYPES.PLAYLIST_ITEM_ADD;
    let entityId = null;
    if (m.entityId !== undefined && m.entityId !== null && m.entityId !== '') {
      if (typeof m.entityId !== 'string' || !isValidUuid(m.entityId.trim())) {
        return { ok: false, error: `mutations[${i}].entityId must be a valid UUID.` };
      }
      entityId = m.entityId.trim();
    } else if (requiresExistingEntity) {
      return { ok: false, error: `mutations[${i}].entityId is required for ${type}.` };
    }

    const requiresBaseRevision =
      type === MUTATION_TYPES.TRACK_PATCH ||
      type === MUTATION_TYPES.PLAYLIST_PATCH ||
      type === MUTATION_TYPES.PLAYLIST_ITEM_MOVE;
    let baseRevision = null;
    if (m.baseRevision !== undefined && m.baseRevision !== null && m.baseRevision !== '') {
      const br = Number(m.baseRevision);
      if (!Number.isInteger(br) || br < 1) {
        return { ok: false, error: `mutations[${i}].baseRevision must be a positive integer.` };
      }
      baseRevision = br;
    } else if (requiresBaseRevision) {
      return { ok: false, error: `mutations[${i}].baseRevision is required for ${type}.` };
    }

    const payload = m.payload === undefined || m.payload === null ? {} : m.payload;
    if (typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, error: `mutations[${i}].payload must be an object.` };
    }

    normalized.push({ mutationId, type, entityId, baseRevision, payload });
  }

  return { ok: true, value: { mutations: normalized } };
}

/**
 * Canonicalizes YouTube / YouTube Music URLs into `{ provider: 'youtube', sourceId, url }`.
 * Returns null if the URL is not a recognized YouTube / YT Music link.
 */
export function canonicalizeYouTubeUrl(input) {
  if (typeof input !== 'string') return null;
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let videoId = null;
  let provider = 'youtube';

  if (host === 'music.youtube.com') {
    provider = 'youtube_music';
    if (url.pathname === '/watch') videoId = url.searchParams.get('v');
  } else if (host === 'youtube.com' || host === 'm.youtube.com') {
    if (url.pathname === '/watch') videoId = url.searchParams.get('v');
    else {
      const m = url.pathname.match(/^\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{6,20})/);
      if (m) videoId = m[1];
    }
  } else if (host === 'youtu.be') {
    const m = url.pathname.match(/^\/([a-zA-Z0-9_-]{6,20})/);
    if (m) videoId = m[1];
  } else {
    return null;
  }

  if (!videoId || !/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) return null;
  return {
    provider,
    sourceId: videoId,
    url: provider === 'youtube_music'
      ? `https://music.youtube.com/watch?v=${videoId}`
      : `https://www.youtube.com/watch?v=${videoId}`,
  };
}

// ── Milestone 5: Agent Device Pairing contracts ───────────────────────────────

const USER_CODE_RE = new RegExp(`^[${USER_CODE_ALPHABET}]{8}$`);

/**
 * Normalizes a pairing user code by stripping spaces/hyphens and uppercasing.
 * Returns '' if the code is not exactly 8 characters from USER_CODE_ALPHABET.
 */
export function normalizeUserCode(input) {
  if (typeof input !== 'string') return '';
  const cleaned = input.trim().toUpperCase().replace(/[\s-]+/g, '');
  return USER_CODE_RE.test(cleaned) ? cleaned : '';
}

/**
 * Formats a valid 8-character pairing user code as `XXXX-XXXX`.
 * Returns '' if the input is not a valid pairing code.
 */
export function formatUserCode(input) {
  const norm = normalizeUserCode(input);
  return norm ? `${norm.slice(0, 4)}-${norm.slice(4)}` : '';
}

/**
 * Validates POST /api/v1/pairings payload.
 */
export function validateCreatePairingPayload(data) {
  if (data === undefined || data === null) {
    return {
      ok: true,
      value: { deviceName: 'Agent CLI', requestedScopes: [...DEFAULT_AGENT_SCOPES] },
    };
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const rawName = data.deviceName === undefined || data.deviceName === null ? 'Agent CLI' : data.deviceName;
  if (typeof rawName !== 'string') {
    return { ok: false, error: 'deviceName must be a string.' };
  }
  const deviceName = rawName.trim().slice(0, 80) || 'Agent CLI';

  let requestedScopes = [...DEFAULT_AGENT_SCOPES];
  if (data.requestedScopes !== undefined && data.requestedScopes !== null) {
    if (!Array.isArray(data.requestedScopes) || data.requestedScopes.length === 0) {
      return { ok: false, error: 'requestedScopes must be a non-empty array of valid scopes.' };
    }
    const dedup = new Set();
    for (const s of data.requestedScopes) {
      if (typeof s !== 'string' || !ALL_VALID_SCOPES.has(s.trim())) {
        return { ok: false, error: `Invalid scope requested: ${String(s)}` };
      }
      dedup.add(s.trim());
    }
    requestedScopes = [...dedup];
  }

  return { ok: true, value: { deviceName, requestedScopes } };
}

/**
 * Validates POST /api/v1/pairings/:id/approve payload.
 */
export function validateApprovePairingPayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  if (typeof data.approve !== 'boolean') {
    return { ok: false, error: '"approve" must be a boolean.' };
  }
  if (!data.approve) {
    return { ok: true, value: { approve: false, approvedScopes: [] } };
  }
  if (!Array.isArray(data.approvedScopes) || data.approvedScopes.length === 0) {
    return { ok: false, error: 'approvedScopes must be a non-empty array when approving.' };
  }
  const dedup = new Set();
  for (const s of data.approvedScopes) {
    if (typeof s !== 'string' || !ALL_VALID_SCOPES.has(s.trim())) {
      return { ok: false, error: `Invalid scope: ${String(s)}` };
    }
    dedup.add(s.trim());
  }
  return { ok: true, value: { approve: true, approvedScopes: [...dedup] } };
}

/**
 * Validates POST /api/v1/pairings/:id/exchange payload.
 */
export function validateExchangePairingPayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const deviceSecret = typeof data.deviceSecret === 'string' ? data.deviceSecret.trim() : '';
  if (deviceSecret.length < 24 || deviceSecret.length > 256) {
    return { ok: false, error: 'Invalid deviceSecret format.' };
  }
  return { ok: true, value: { deviceSecret } };
}
