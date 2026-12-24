/**
 * @localify/contracts
 * Shared constants, permission scopes, error codes, and strict request validators
 * used across the Worker API, CLI, and web client.
 */

export const API_VERSION = 'v1';
export const API_PREFIX = '/api/v1';

// Capacity & timing constants from the finalized v1 spec
export const MAX_TRACK_BYTES = 25 * 1024 * 1024; // 25 MiB hard track limit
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
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const PAIRING_TTL_MS = 5 * 60 * 1000; // 5 minutes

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
