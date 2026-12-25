/**
 * Localify Milestone 1 Cloudflare Worker (Single Origin: API + Static Assets + D1 + R2/B2).
 */
import {
  API_PREFIX,
  ERROR_CODES,
  OWNER_SCOPES,
  SCOPES,
  SESSION_TTL_MS,
  TOMBSTONE_RETENTION_MS,
  isSafeId,
  isValidUuid,
  jsonError,
  jsonOk,
  parseLibraryQuery,
  parseSyncQuery,
  validateLoginPayload,
} from '../../../packages/contracts/index.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  extractCredential,
  generateOpaqueToken,
  hasScope,
  sha256Hex,
  verifyBrowserCsrf,
  verifyOriginIfPresent,
  verifyRecoveryKey,
} from '../../../packages/auth/index.js';
import { createStorageAdapter } from '../../../packages/storage/index.js';
import { getQuotaConfig, getUsageSnapshot, recordUsage } from './usage.js';
import {
  handleAbortUpload,
  handleCommitUpload,
  handleCreatePlaylist,
  handleCreateUpload,
  handleDeleteTrack,
  handleGetTrack,
  handleListPlaylists,
  handlePatchTrack,
  handleUpdateTrackArtwork,
  handleUploadArtwork,
  handleUploadAudio,
  runGarbageCollection,
} from './ingestion.js';
import {
  handleAddPlaylistItem,
  handleBatchMutations,
  handleDeletePlaylist,
  handleDeletePlaylistItem,
  handleGetPlaylist,
  handlePatchPlaylist,
  handlePatchPlaylistItem,
  hydrateSyncEntities,
} from './sync.js';
import {
  handleApprovePairing,
  handleCreatePairing,
  handleExchangePairing,
  handleLookupPairing,
} from './pairing.js';
import { handleExport, handleRestore } from './export.js';

const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
});

// Lightweight per-isolate login rate limiter (5 failed attempts / 5 min per IP)
const loginFailures = new Map();
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function getClientKey(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'local';
}

function isLoginRateLimited(clientKey, nowMs) {
  const entry = loginFailures.get(clientKey);
  if (!entry) return false;
  if (nowMs - entry.windowStart > LOGIN_WINDOW_MS) {
    loginFailures.delete(clientKey);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(clientKey, nowMs) {
  const entry = loginFailures.get(clientKey);
  if (!entry || nowMs - entry.windowStart > LOGIN_WINDOW_MS) {
    loginFailures.set(clientKey, { windowStart: nowMs, count: 1 });
  } else {
    entry.count += 1;
  }
}

async function readJsonBody(request) {
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json')) {
    return { ok: false, response: jsonError(ERROR_CODES.UNSUPPORTED_MEDIA_TYPE, 'Content-Type must be application/json.', 415) };
  }
  try {
    return { ok: true, data: await request.json() };
  } catch {
    return { ok: false, response: jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid JSON body.', 400) };
  }
}

async function authenticate(request, env, nowMs = Date.now()) {
  const cred = extractCredential(request, env);
  if (!cred) return null;

  const tokenHash = await sha256Hex(cred.token);
  const row = await env.DB.prepare(
    `SELECT id, kind, csrf_token_hash, scopes_json, name, expires_at, revoked_at
     FROM credentials
     WHERE token_hash = ?`,
  )
    .bind(tokenHash)
    .first();

  if (!row) return null;
  if (row.revoked_at !== null) return null;
  if (Number(row.expires_at) <= nowMs) return null;

  let scopes = [];
  try {
    scopes = JSON.parse(row.scopes_json);
  } catch {
    return null;
  }

  // Enforce credential kind vs transport
  if (cred.kind === 'cookie' && row.kind !== 'session') return null;
  if (cred.kind === 'bearer' && row.kind !== 'agent') return null;

  return {
    id: row.id,
    kind: row.kind,
    authKind: cred.kind,
    name: row.name,
    scopes,
    csrfTokenHash: row.csrf_token_hash,
    expiresAt: Number(row.expires_at),
  };
}

function requireScope(actor, scope) {
  if (!actor) {
    return jsonError(ERROR_CODES.UNAUTHORIZED, 'Authentication required.', 401);
  }
  if (!hasScope(actor, scope)) {
    return jsonError(ERROR_CODES.FORBIDDEN, `Missing required scope: ${scope}`, 403);
  }
  return null;
}

async function requireSessionAndCsrf(request, env, scope = null) {
  const actor = await authenticate(request, env);
  if (!actor) return { error: jsonError(ERROR_CODES.UNAUTHORIZED, 'Authentication required.', 401) };
  if (scope && !hasScope(actor, scope)) {
    return { error: jsonError(ERROR_CODES.FORBIDDEN, `Missing required scope: ${scope}`, 403) };
  }
  const csrf = await verifyBrowserCsrf(request, actor);
  if (!csrf.ok) {
    return { error: jsonError(ERROR_CODES.CSRF_INVALID, csrf.reason, 403) };
  }
  return { actor };
}

async function getOrInitLibraryId(db) {
  const row = await db.prepare(`SELECT value_json FROM settings WHERE key = 'library_id'`).first();
  if (row?.value_json) {
    try {
      return JSON.parse(row.value_json);
    } catch {
      // fall through
    }
  }
  const id = crypto.randomUUID();
  await db
    .prepare(`INSERT OR IGNORE INTO settings (key, value_json) VALUES ('library_id', ?)`)
    .bind(JSON.stringify(id))
    .run();
  const reread = await db.prepare(`SELECT value_json FROM settings WHERE key = 'library_id'`).first();
  return reread?.value_json ? JSON.parse(reread.value_json) : id;
}

// ── Route Handlers ────────────────────────────────────────────────────────────

async function handleHealth(env) {
  const storage = createStorageAdapter(env);
  let dbOk = false;
  try {
    const res = await env.DB.prepare('SELECT 1 AS ok').first();
    dbOk = res?.ok === 1;
  } catch {
    dbOk = false;
  }
  const limits = getQuotaConfig(env);
  return jsonOk({
    ok: dbOk && storage.configured,
    version: 'v1',
    milestone: 6,
    instanceName: env.INSTANCE_NAME || 'localify',
    dbOk,
    storageProfile: storage.profile,
    storageConfigured: storage.configured,
    storageHardCapMiB: limits.storageCapMiB,
    authConfigured: Boolean(env.OWNER_KEY_HASH),
  });
}

async function handleLogin(request, env) {
  const originCheck = verifyOriginIfPresent(request);
  if (!originCheck.ok) {
    return jsonError(ERROR_CODES.CSRF_INVALID, originCheck.reason, 403);
  }
  const nowMs = Date.now();
  const clientKey = getClientKey(request);
  if (isLoginRateLimited(clientKey, nowMs)) {
    return jsonError(ERROR_CODES.RATE_LIMITED, 'Too many failed login attempts. Try again later.', 429);
  }

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;

  const validated = validateLoginPayload(parsedBody.data);
  if (!validated.ok) {
    return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  }

  const ok = await verifyRecoveryKey(validated.value.recoveryKey, env.OWNER_KEY_HASH);
  if (!ok) {
    recordLoginFailure(clientKey, nowMs);
    return jsonError(ERROR_CODES.UNAUTHORIZED, 'Invalid recovery key.', 401);
  }
  loginFailures.delete(clientKey);

  // Rotate any existing session cookie presented on login
  const prevCred = extractCredential(request, env);
  if (prevCred?.kind === 'cookie') {
    const prevHash = await sha256Hex(prevCred.token);
    await env.DB.prepare(`UPDATE credentials SET revoked_at = ? WHERE token_hash = ? AND kind = 'session'`)
      .bind(nowMs, prevHash)
      .run();
  }

  const sessionId = crypto.randomUUID();
  const sessionToken = generateOpaqueToken(32);
  const csrfToken = generateOpaqueToken(32);
  const [tokenHash, csrfTokenHash] = await Promise.all([sha256Hex(sessionToken), sha256Hex(csrfToken)]);
  const expiresAt = nowMs + SESSION_TTL_MS;

  await env.DB.prepare(
    `INSERT INTO credentials (id, kind, token_hash, csrf_token_hash, scopes_json, name, expires_at, created_at, last_used_at)
     VALUES (?, 'session', ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(sessionId, tokenHash, csrfTokenHash, JSON.stringify(OWNER_SCOPES), validated.value.deviceName, expiresAt, nowMs, nowMs)
    .run();

  return jsonOk(
    {
      session: {
        id: sessionId,
        kind: 'session',
        name: validated.value.deviceName,
        scopes: OWNER_SCOPES,
        expiresAt,
      },
      csrfToken,
    },
    200,
    { 'set-cookie': buildSessionCookie(sessionToken, env) },
  );
}

async function handleGetSession(request, env) {
  const actor = await authenticate(request, env);
  if (!actor) {
    return jsonError(ERROR_CODES.UNAUTHORIZED, 'No active session.', 401);
  }

  let csrfToken = null;
  if (actor.authKind === 'cookie') {
    // Rotate CSRF token cleanly so the client can always re-hydrate CSRF safely after reload
    csrfToken = generateOpaqueToken(32);
    const csrfHash = await sha256Hex(csrfToken);
    await env.DB.prepare(`UPDATE credentials SET csrf_token_hash = ?, last_used_at = ? WHERE id = ?`)
      .bind(csrfHash, Date.now(), actor.id)
      .run();
  }

  const libraryId = await getOrInitLibraryId(env.DB);
  return jsonOk({
    libraryId,
    session: {
      id: actor.id,
      kind: actor.kind,
      name: actor.name,
      scopes: actor.scopes,
      expiresAt: actor.expiresAt,
    },
    csrfToken,
  });
}

async function handleLogout(request, env) {
  const { actor, error } = await requireSessionAndCsrf(request, env);
  if (error) return error;

  await env.DB.prepare(`UPDATE credentials SET revoked_at = ? WHERE id = ?`)
    .bind(Date.now(), actor.id)
    .run();

  return jsonOk(
    { ok: true },
    200,
    actor.authKind === 'cookie' ? { 'set-cookie': buildClearSessionCookie(env) } : {},
  );
}

async function handleListDevices(request, env) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.ADMIN);
  if (denied) return denied;

  const res = await env.DB.prepare(
    `SELECT id, kind, name, scopes_json, expires_at, revoked_at, last_used_at, created_at
     FROM credentials
     ORDER BY created_at DESC
     LIMIT 100`,
  ).all();

  const devices = (res?.results || []).map((row) => ({
    id: row.id,
    kind: row.kind,
    name: row.name,
    scopes: JSON.parse(row.scopes_json),
    current: row.id === actor.id,
    expiresAt: Number(row.expires_at),
    revokedAt: row.revoked_at ? Number(row.revoked_at) : null,
    lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
    createdAt: Number(row.created_at),
  }));
  return jsonOk({ devices });
}

async function handleRevokeDevice(request, env, deviceId) {
  if (!isValidUuid(deviceId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid device ID.', 400);
  }
  const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.ADMIN);
  if (error) return error;

  const nowMs = Date.now();
  const res = await env.DB.prepare(
    `UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
  )
    .bind(nowMs, deviceId)
    .run();

  if (!res?.meta?.changes) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Device not found or already revoked.', 404);
  }
  return jsonOk(
    { ok: true, id: deviceId, revokedAt: nowMs },
    200,
    deviceId === actor.id && actor.authKind === 'cookie'
      ? { 'set-cookie': buildClearSessionCookie(env) }
      : {},
  );
}

async function handleUsage(request, env) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.ADMIN);
  if (denied) return denied;
  const snapshot = await getUsageSnapshot(env.DB, env);
  return jsonOk(snapshot);
}

async function handleLibrary(request, env, url) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.LIBRARY_READ);
  if (denied) return denied;

  const parsed = parseLibraryQuery(url);
  if (!parsed.ok) return jsonError(ERROR_CODES.BAD_REQUEST, parsed.error, 400);
  const { limit, offset } = parsed.value;

  const [libraryId, cursorRow, tracksRes, playlistsRes, itemsRes] = await Promise.all([
    getOrInitLibraryId(env.DB),
    env.DB.prepare(`SELECT COALESCE(MAX(seq), 0) AS cursor FROM changes`).first(),
    env.DB.prepare(
      `SELECT t.*, m.bytes AS media_bytes, m.mime AS media_mime, m.codec AS media_codec
       FROM tracks t
       JOIN media m ON m.id = t.media_id
       WHERE t.deleted_at IS NULL
       ORDER BY t.created_at DESC, t.id ASC
       LIMIT ? OFFSET ?`,
    )
      .bind(limit, offset)
      .all(),
    env.DB.prepare(
      `SELECT * FROM playlists WHERE deleted_at IS NULL ORDER BY name ASC, id ASC LIMIT ? OFFSET ?`,
    )
      .bind(limit, offset)
      .all(),
    env.DB.prepare(
      `SELECT * FROM playlist_items WHERE deleted_at IS NULL ORDER BY playlist_id ASC, sort_key ASC, id ASC LIMIT ? OFFSET ?`,
    )
      .bind(limit, offset)
      .all(),
  ]);

  return jsonOk({
    libraryId,
    cursor: Number(cursorRow?.cursor) || 0,
    limit,
    offset,
    tracks: tracksRes?.results || [],
    playlists: playlistsRes?.results || [],
    playlistItems: itemsRes?.results || [],
    hasMore:
      (tracksRes?.results?.length || 0) === limit ||
      (playlistsRes?.results?.length || 0) === limit ||
      (itemsRes?.results?.length || 0) === limit,
  });
}

async function handleSync(request, env, url) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.LIBRARY_READ);
  if (denied) return denied;

  const parsed = parseSyncQuery(url);
  if (!parsed.ok) return jsonError(ERROR_CODES.BAD_REQUEST, parsed.error, 400);
  const { after, limit } = parsed.value;

  // Reject cursors older than the 90-day tombstone retention floor
  const floorRow = await env.DB.prepare(`SELECT value_json FROM settings WHERE key = 'min_sync_cursor'`).first();
  const minCursor = floorRow?.value_json ? Number(JSON.parse(floorRow.value_json)) : 0;
  if (after > 0 && after < minCursor) {
    return jsonError(ERROR_CODES.GONE, 'Sync cursor expired. Fetch a fresh /api/v1/library snapshot.', 410, {
      minCursor,
    });
  }

  const cutoffMs = Date.now() - TOMBSTONE_RETENTION_MS;
  const expiredCheck = await env.DB.prepare(
    `SELECT changed_at FROM changes WHERE seq = ?`,
  )
    .bind(after)
    .first();
  if (expiredCheck && Number(expiredCheck.changed_at) < cutoffMs) {
    return jsonError(ERROR_CODES.GONE, 'Sync cursor expired (>90 days old).', 410);
  }

  const res = await env.DB.prepare(
    `SELECT seq, entity_type, entity_id, revision, operation, changed_at
     FROM changes
     WHERE seq > ?
     ORDER BY seq ASC
     LIMIT ?`,
  )
    .bind(after, limit)
    .all();

  const changes = res?.results || [];
  const nextCursor = changes.length > 0 ? Number(changes[changes.length - 1].seq) : after;
  const include = url.searchParams.get('include');
  const payload = {
    after,
    nextCursor,
    hasMore: changes.length === limit,
    changes,
  };
  if (include === 'entities') {
    payload.entities = await hydrateSyncEntities(env.DB, changes);
  }

  return jsonOk(payload);
}

async function handleGetMedia(request, env, mediaId) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.MEDIA_READ);
  if (denied) return denied;

  if (!isSafeId(mediaId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid media ID.', 400);
  }
  const storage = createStorageAdapter(env);
  if (!storage.configured) {
    return jsonError(ERROR_CODES.STORAGE_NOT_CONFIGURED, 'Storage backend is not configured.', 503);
  }

  const row = await env.DB.prepare(
    `SELECT id, object_key, mime, bytes, state FROM media WHERE id = ?`,
  )
    .bind(mediaId)
    .first();
  if (!row || row.state !== 'active') {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Media not found.', 404);
  }

  const head = request.method.toUpperCase() === 'HEAD';
  const rangeHeader = request.headers.get('range');
  const out = await storage.get(row.object_key, { rangeHeader, head });
  if (out.status === 404) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Media object missing from storage.', 404);
  }

  const headers = new Headers(out.headers);
  headers.set('cache-control', 'private, no-store');
  headers.set('content-type', row.mime || headers.get('content-type') || 'audio/mp4');

  // Best-effort read/egress accounting (never breaks offline/audio playback)
  try {
    await recordUsage(env.DB, 'read_ops', 1);
    if (!head && out.bytesServed > 0) {
      await recordUsage(env.DB, 'egress_bytes', out.bytesServed);
    }
  } catch {
    // Non-blocking on reads
  }

  return new Response(head ? null : out.body, { status: out.status, headers });
}

async function handleGetArtwork(request, env, artworkId) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.MEDIA_READ);
  if (denied) return denied;

  if (!isSafeId(artworkId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid artwork ID.', 400);
  }
  const storage = createStorageAdapter(env);
  if (!storage.configured) {
    return jsonError(ERROR_CODES.STORAGE_NOT_CONFIGURED, 'Storage backend is not configured.', 503);
  }

  const row = await env.DB.prepare(`SELECT id, object_key, mime FROM artwork WHERE id = ?`)
    .bind(artworkId)
    .first();
  if (!row) return jsonError(ERROR_CODES.NOT_FOUND, 'Artwork not found.', 404);

  const head = request.method.toUpperCase() === 'HEAD';
  const out = await storage.get(row.object_key, { head });
  if (out.status === 404) return jsonError(ERROR_CODES.NOT_FOUND, 'Artwork object missing.', 404);

  const headers = new Headers(out.headers);
  headers.set('content-type', row.mime || 'image/webp');
  headers.set('cache-control', 'private, max-age=86400');

  try {
    await recordUsage(env.DB, 'read_ops', 1);
    if (!head && out.bytesServed > 0) await recordUsage(env.DB, 'egress_bytes', out.bytesServed);
  } catch {
    // Non-blocking on reads
  }

  return new Response(head ? null : out.body, { status: out.status, headers });
}

// ── Router ────────────────────────────────────────────────────────────────────

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();

  try {
    if (pathname.startsWith(API_PREFIX)) {
      const sub = pathname.slice(API_PREFIX.length);

      if (sub === '/health' && method === 'GET') return await handleHealth(env);
      if (sub === '/auth/login' && method === 'POST') return await handleLogin(request, env);
      if (sub === '/auth/session' && method === 'GET') return await handleGetSession(request, env);
      if (sub === '/auth/logout' && method === 'POST') return await handleLogout(request, env);

      if (sub === '/devices' && method === 'GET') return await handleListDevices(request, env);
      const devMatch = sub.match(/^\/devices\/([^/]+)$/);
      if (devMatch && method === 'DELETE') return await handleRevokeDevice(request, env, devMatch[1]);

      // ── Milestone 5: Agent Device Pairing ────────────────────────────────
      if (sub === '/pairings' && method === 'POST') {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleCreatePairing(request, env, parsed.data);
      }

      if (sub === '/pairings/lookup' && method === 'GET') {
        const actor = await authenticate(request, env);
        const denied = requireScope(actor, SCOPES.ADMIN);
        if (denied) return denied;
        if (actor.kind !== 'session') {
          return jsonError(ERROR_CODES.FORBIDDEN, 'Owner browser session required.', 403);
        }
        return await handleLookupPairing(env, url);
      }

      const pairApproveMatch = sub.match(/^\/pairings\/([^/]+)\/approve$/);
      if (pairApproveMatch && method === 'POST') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.ADMIN);
        if (error) return error;
        if (actor.kind !== 'session') {
          return jsonError(ERROR_CODES.FORBIDDEN, 'Owner browser session required.', 403);
        }
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleApprovePairing(env, pairApproveMatch[1], parsed.data);
      }

      const pairExchangeMatch = sub.match(/^\/pairings\/([^/]+)\/exchange$/);
      if (pairExchangeMatch && method === 'POST') {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleExchangePairing(env, pairExchangeMatch[1], parsed.data);
      }

      if (sub === '/usage' && method === 'GET') return await handleUsage(request, env);
      if (sub === '/library' && method === 'GET') return await handleLibrary(request, env, url);
      if (sub === '/sync' && method === 'GET') return await handleSync(request, env, url);

      const mediaMatch = sub.match(/^\/media\/([^/]+)$/);
      if (mediaMatch && (method === 'GET' || method === 'HEAD')) {
        return await handleGetMedia(request, env, mediaMatch[1]);
      }

      const artMatch = sub.match(/^\/artwork\/([^/]+)$/);
      if (artMatch && (method === 'GET' || method === 'HEAD')) {
        return await handleGetArtwork(request, env, artMatch[1]);
      }

      // ── Milestone 2: Upload lifecycle, Track/Playlist CRUD, GC ───────────
      if (sub === '/uploads' && method === 'POST') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleCreateUpload(request, env, actor, parsed.data);
      }

      const upAudioMatch = sub.match(/^\/uploads\/([^/]+)\/audio$/);
      if (upAudioMatch && method === 'PUT') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        return await handleUploadAudio(request, env, actor, upAudioMatch[1]);
      }

      const upArtMatch = sub.match(/^\/uploads\/([^/]+)\/artwork$/);
      if (upArtMatch && method === 'PUT') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        return await handleUploadArtwork(request, env, actor, upArtMatch[1]);
      }

      const upCommitMatch = sub.match(/^\/uploads\/([^/]+)\/commit$/);
      if (upCommitMatch && method === 'POST') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleCommitUpload(request, env, actor, upCommitMatch[1], parsed.data);
      }

      const upDelMatch = sub.match(/^\/uploads\/([^/]+)$/);
      if (upDelMatch && method === 'DELETE') {
        const { actor, error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_UPLOAD);
        if (error) return error;
        return await handleAbortUpload(env, actor, upDelMatch[1]);
      }

      const trackArtMatch = sub.match(/^\/tracks\/([^/]+)\/artwork$/);
      if (trackArtMatch && method === 'PUT') {
        const { error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_WRITE);
        if (error) return error;
        return await handleUpdateTrackArtwork(request, env, trackArtMatch[1]);
      }

      const trackMatch = sub.match(/^\/tracks\/([^/]+)$/);
      if (trackMatch) {
        if (method === 'GET') {
          const actor = await authenticate(request, env);
          const denied = requireScope(actor, SCOPES.LIBRARY_READ);
          if (denied) return denied;
          return await handleGetTrack(env, trackMatch[1]);
        }
        if (method === 'PATCH') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_WRITE);
          if (error) return error;
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return parsed.response;
          return await handlePatchTrack(env, trackMatch[1], parsed.data);
        }
        if (method === 'DELETE') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.TRACKS_DELETE);
          if (error) return error;
          return await handleDeleteTrack(env, trackMatch[1]);
        }
      }

      if (sub === '/playlists') {
        if (method === 'GET') {
          const actor = await authenticate(request, env);
          const denied = requireScope(actor, SCOPES.LIBRARY_READ);
          if (denied) return denied;
          return await handleListPlaylists(env);
        }
        if (method === 'POST') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
          if (error) return error;
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return parsed.response;
          return await handleCreatePlaylist(env, parsed.data);
        }
      }

      // ── Milestone 4: Full Playlist CRUD, Item ordering & Batch Mutations ─
      const plItemMatch = sub.match(/^\/playlists\/([^/]+)\/items\/([^/]+)$/);
      if (plItemMatch) {
        if (method === 'PATCH') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
          if (error) return error;
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return parsed.response;
          return await handlePatchPlaylistItem(env, plItemMatch[1], plItemMatch[2], parsed.data);
        }
        if (method === 'DELETE') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
          if (error) return error;
          return await handleDeletePlaylistItem(env, plItemMatch[1], plItemMatch[2]);
        }
      }

      const plItemsMatch = sub.match(/^\/playlists\/([^/]+)\/items$/);
      if (plItemsMatch && method === 'POST') {
        const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleAddPlaylistItem(env, plItemsMatch[1], parsed.data);
      }

      const plMatch = sub.match(/^\/playlists\/([^/]+)$/);
      if (plMatch) {
        if (method === 'GET') {
          const actor = await authenticate(request, env);
          const denied = requireScope(actor, SCOPES.LIBRARY_READ);
          if (denied) return denied;
          return await handleGetPlaylist(env, plMatch[1]);
        }
        if (method === 'PATCH') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_WRITE);
          if (error) return error;
          const parsed = await readJsonBody(request);
          if (!parsed.ok) return parsed.response;
          return await handlePatchPlaylist(env, plMatch[1], parsed.data);
        }
        if (method === 'DELETE') {
          const { error } = await requireSessionAndCsrf(request, env, SCOPES.PLAYLISTS_DELETE);
          if (error) return error;
          return await handleDeletePlaylist(env, plMatch[1]);
        }
      }

      if (sub === '/mutations' && method === 'POST') {
        const { actor, error } = await requireSessionAndCsrf(request, env);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleBatchMutations(env, actor, parsed.data);
      }

      if (sub === '/export' && method === 'GET') {
        const actor = await authenticate(request, env);
        const denied = requireScope(actor, SCOPES.ADMIN);
        if (denied) return denied;
        return await handleExport(env);
      }

      if (sub === '/admin/restore' && method === 'POST') {
        const { error } = await requireSessionAndCsrf(request, env, SCOPES.ADMIN);
        if (error) return error;
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        return await handleRestore(env, parsed.data);
      }

      if (sub === '/admin/gc' && method === 'POST') {
        const { error } = await requireSessionAndCsrf(request, env, SCOPES.ADMIN);
        if (error) return error;
        const result = await runGarbageCollection(env);
        return jsonOk(result, result.ok ? 200 : 503);
      }

      return jsonError(ERROR_CODES.NOT_FOUND, `Unknown API route: ${method} ${pathname}`, 404);
    }

    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (pathname === '/sw.js') {
        const headers = new Headers(assetRes.headers);
        headers.set('cache-control', 'no-cache, must-revalidate');
        headers.set('service-worker-allowed', '/');
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers,
        });
      }
      return assetRes;
    }
    return jsonError(ERROR_CODES.NOT_FOUND, 'Not found.', 404);
  } catch (err) {
    return jsonError(ERROR_CODES.INTERNAL_ERROR, err?.message || 'Internal server error.', 500);
  }
}

export default {
  async fetch(request, env) {
    const res = await handleRequest(request, env);
    return withSecurityHeaders(res);
  },
};
