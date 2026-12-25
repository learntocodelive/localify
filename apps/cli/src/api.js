/**
 * Localify CLI HTTP API client & exit code taxonomy.
 * Tokens are only sent via `Authorization: Bearer <token>` — never in URLs or CLI args.
 */

export const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  POLICY: 4,
});

export const POLICY_ERROR_CODES = new Set([
  'SOURCE_REQUIRES_AUTHORIZED_AUDIO',
  'PRIVATE_NETWORK_BLOCKED',
  'HTTPS_REQUIRED',
  'SOURCE_TOO_LARGE',
]);

export class CliError extends Error {
  constructor(code, message, exitCode = EXIT_CODES.ERROR, details = undefined) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export function exitCodeForError(code, status = 0) {
  if (POLICY_ERROR_CODES.has(code)) return EXIT_CODES.POLICY;
  if (status === 401 || status === 403 || code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || code === 'NOT_PAIRED') {
    return EXIT_CODES.AUTH;
  }
  return EXIT_CODES.ERROR;
}

export async function apiRequest(
  baseUrl,
  pathname,
  { method = 'GET', token = null, body = undefined, rawBody = undefined, headers = {}, timeoutMs = 30_000, fetchFn = fetch } = {},
) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const reqHeaders = new Headers(headers);
  if (token) {
    reqHeaders.set('authorization', `Bearer ${token}`);
  }
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
  } else if (body !== undefined) {
    reqHeaders.set('content-type', 'application/json');
    payload = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetchFn(`${base}${pathname}`, {
      method: method.toUpperCase(),
      headers: reqHeaders,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new CliError(
      'NETWORK_ERROR',
      `Failed to reach ${base}${pathname}: ${err?.message || 'network error'}`,
      EXIT_CODES.ERROR,
    );
  }

  const text = await res.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text.slice(0, 500) };
    }
  }

  return { ok: res.ok, status: res.status, data, headers: res.headers };
}

export function unwrapApiResponse(res, fallbackMessage = 'Request failed.') {
  if (res.ok) return res.data;
  const errObj = res.data?.error || {};
  const code = errObj.code || (res.status === 401 ? 'UNAUTHORIZED' : res.status === 403 ? 'FORBIDDEN' : 'API_ERROR');
  const message = errObj.message || `${fallbackMessage} (HTTP ${res.status})`;
  throw new CliError(code, message, exitCodeForError(code, res.status), errObj.details);
}

/**
 * Fetches all pages of GET /api/v1/library and merges them into deduplicated arrays.
 */
export async function fetchAllLibrary(creds, { limit = 200, fetchFn = fetch } = {}) {
  const trackMap = new Map();
  const playlistMap = new Map();
  const itemMap = new Map();
  let libraryId = null;
  let cursor = 0;
  let offset = 0;

  for (let page = 0; page < 500; page += 1) {
    const res = await apiRequest(creds.url, `/api/v1/library?limit=${limit}&offset=${offset}`, {
      token: creds.token,
      fetchFn,
    });
    const data = unwrapApiResponse(res, 'Failed to fetch library');
    if (!libraryId && data.libraryId) libraryId = data.libraryId;
    if (Number.isFinite(Number(data.cursor))) cursor = Math.max(cursor, Number(data.cursor));

    for (const t of data.tracks || []) trackMap.set(t.id, t);
    for (const p of data.playlists || []) playlistMap.set(p.id, p);
    for (const i of data.playlistItems || []) itemMap.set(i.id, i);

    if (!data.hasMore) break;
    offset += limit;
  }

  return {
    libraryId,
    cursor,
    tracks: [...trackMap.values()],
    playlists: [...playlistMap.values()],
    playlistItems: [...itemMap.values()],
  };
}
