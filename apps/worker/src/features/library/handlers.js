/**
 * Library snapshot, sync feed, media streaming proxy, and artwork feature handlers.
 */
import {
  ERROR_CODES,
  SCOPES,
  TOMBSTONE_RETENTION_MS,
  isSafeId,
  jsonError,
  jsonOk,
  parseLibraryQuery,
  parseSyncQuery,
} from '../../../../../packages/contracts/index.js';
import {
  findArtworkById,
  findMediaById,
  getChangeTimestamp,
  getLibrarySnapshot,
  getMinSyncCursor,
  listChangesAfter,
} from '../../db/library.js';
import { createStorageAdapter } from '../../storage/index.js';
import { authenticate, requireScope } from '../../domains/auth.js';
import { recordUsage } from '../../domains/usage.js';
import { hydrateSyncEntities } from '../sync/handlers.js';

export async function handleLibrary(request, env, url) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.LIBRARY_READ);
  if (denied) return denied;

  const parsed = parseLibraryQuery(url);
  if (!parsed.ok) return jsonError(ERROR_CODES.BAD_REQUEST, parsed.error, 400);
  const { limit, offset } = parsed.value;

  const snap = await getLibrarySnapshot(env.DB, { limit, offset });

  return jsonOk({
    libraryId: snap.libraryId,
    cursor: snap.cursor,
    limit,
    offset,
    tracks: snap.tracks,
    playlists: snap.playlists,
    playlistItems: snap.playlistItems,
    hasMore:
      snap.tracks.length === limit ||
      snap.playlists.length === limit ||
      snap.playlistItems.length === limit,
  });
}

export async function handleSync(request, env, url) {
  const actor = await authenticate(request, env);
  const denied = requireScope(actor, SCOPES.LIBRARY_READ);
  if (denied) return denied;

  const parsed = parseSyncQuery(url);
  if (!parsed.ok) return jsonError(ERROR_CODES.BAD_REQUEST, parsed.error, 400);
  const { after, limit } = parsed.value;

  // Reject cursors older than the 90-day tombstone retention floor
  const minCursor = await getMinSyncCursor(env.DB);
  if (after > 0 && after < minCursor) {
    return jsonError(ERROR_CODES.GONE, 'Sync cursor expired. Fetch a fresh /api/v1/library snapshot.', 410, {
      minCursor,
    });
  }

  const cutoffMs = Date.now() - TOMBSTONE_RETENTION_MS;
  const changedAt = await getChangeTimestamp(env.DB, after);
  if (changedAt !== null && changedAt < cutoffMs) {
    return jsonError(ERROR_CODES.GONE, 'Sync cursor expired (>90 days old).', 410);
  }

  const changes = await listChangesAfter(env.DB, after, limit);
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

export async function handleGetMedia(request, env, mediaId) {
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

  const row = await findMediaById(env.DB, mediaId);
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

export async function handleGetArtwork(request, env, artworkId) {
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

  const row = await findArtworkById(env.DB, artworkId);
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
