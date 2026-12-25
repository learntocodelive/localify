/**
 * Localify Milestone 4 Worker handlers:
 * - Full Playlist & Playlist Item CRUD with fractional sort_key ordering and cascade tombstones
 * - Batched offline mutation endpoint (`POST /api/v1/mutations`) with per-mutation scope checks,
 *   idempotency receipts in `mutations`, conditional `baseRevision` conflict reporting (409),
 *   and remote-delete-wins semantics (gone/410)
 * - Entity hydration helper for `GET /api/v1/sync?include=entities`
 */
import {
  ERROR_CODES,
  MUTATION_SCOPES,
  MUTATION_TYPES,
  computeFractionalSortKey,
  isValidUuid,
  jsonError,
  jsonOk,
  validateAddPlaylistItemPayload,
  validateCreatePlaylistPayload,
  validateMutationsPayload,
  validatePatchPlaylistItemPayload,
  validatePatchPlaylistPayload,
  validateTrackPatchPayload,
} from '../../../../../packages/contracts/index.js';
import { hasScope, sha256Hex } from '../../../../../packages/auth/index.js';

const TRACK_PATCH_COL_MAP = Object.freeze({
  title: 'title',
  artist: 'artist',
  album: 'album',
  albumArtist: 'album_artist',
  genre: 'genre',
  year: 'year',
  bpm: 'bpm',
  energy: 'energy',
  moods: 'mood_json',
});

async function enqueueGcIfOrphaned(db, mediaId, nowMs) {
  const remaining = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM tracks WHERE media_id = ? AND deleted_at IS NULL`)
    .bind(mediaId)
    .first();
  if (Number(remaining?.cnt) !== 0) return false;
  const mediaRow = await db
    .prepare(`SELECT object_key, provider_version FROM media WHERE id = ?`)
    .bind(mediaId)
    .first();
  if (!mediaRow) return false;
  await db.batch([
    db.prepare(`UPDATE media SET state = 'deleting', deleted_at = ? WHERE id = ? AND state = 'active'`).bind(nowMs, mediaId),
    db.prepare(
      `INSERT INTO gc_jobs (id, object_key, provider_version, state, retry_at, attempts, created_at)
       VALUES (?, ?, ?, 'pending', ?, 0, ?)`,
    ).bind(crypto.randomUUID(), mediaRow.object_key, mediaRow.provider_version || null, nowMs, nowMs),
  ]);
  return true;
}

async function resolvePlaylistItemSortKey(db, playlistId, input) {
  if (input.sortKey !== null && input.sortKey !== undefined) {
    return { ok: true, sortKey: input.sortKey };
  }

  // Query active items sorted identically to client view
  const res = await db
    .prepare(
      `SELECT id, sort_key FROM playlist_items
       WHERE playlist_id = ? AND deleted_at IS NULL
       ORDER BY sort_key ASC, id ASC`,
    )
    .bind(playlistId)
    .all();
  const rows = res?.results || [];

  if (input.afterItemId || input.beforeItemId) {
    let prevKey = null;
    let nextKey = null;
    if (input.afterItemId) {
      const idx = rows.findIndex((r) => r.id === input.afterItemId);
      if (idx === -1) return { ok: false, error: 'afterItemId not found in playlist.', status: 404 };
      prevKey = Number(rows[idx].sort_key);
      if (idx + 1 < rows.length) nextKey = Number(rows[idx + 1].sort_key);
    }
    if (input.beforeItemId) {
      const idx = rows.findIndex((r) => r.id === input.beforeItemId);
      if (idx === -1) return { ok: false, error: 'beforeItemId not found in playlist.', status: 404 };
      nextKey = Number(rows[idx].sort_key);
      if (prevKey === null && idx - 1 >= 0) prevKey = Number(rows[idx - 1].sort_key);
    }
    return { ok: true, sortKey: computeFractionalSortKey(prevKey, nextKey) };
  }

  const maxKey = rows.length > 0 ? Number(rows[rows.length - 1].sort_key) : null;
  return { ok: true, sortKey: computeFractionalSortKey(maxKey, null) };
}

async function loadTrackSnapshot(db, trackId) {
  return db
    .prepare(
      `SELECT t.*, m.bytes AS media_bytes, m.mime AS media_mime, m.codec AS media_codec
       FROM tracks t
       JOIN media m ON m.id = t.media_id
       WHERE t.id = ?`,
    )
    .bind(trackId)
    .first();
}

// ── Playlist & Item REST handlers ─────────────────────────────────────────────

export async function handleGetPlaylist(env, playlistId) {
  if (!isValidUuid(playlistId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid playlist ID.', 400);
  }
  const playlist = await env.DB.prepare(`SELECT * FROM playlists WHERE id = ? AND deleted_at IS NULL`)
    .bind(playlistId)
    .first();
  if (!playlist) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Playlist not found.', 404);
  }
  const itemsRes = await env.DB.prepare(
    `SELECT pi.*, t.title AS track_title, t.artist AS track_artist, t.album AS track_album,
            t.duration_ms AS track_duration_ms, t.artwork_id AS track_artwork_id, t.media_id AS track_media_id
     FROM playlist_items pi
     JOIN tracks t ON t.id = pi.track_id AND t.deleted_at IS NULL
     WHERE pi.playlist_id = ? AND pi.deleted_at IS NULL
     ORDER BY pi.sort_key ASC, pi.id ASC`,
  )
    .bind(playlistId)
    .all();

  return jsonOk({
    playlist,
    items: itemsRes?.results || [],
  });
}

export async function handlePatchPlaylist(env, playlistId, body) {
  if (!isValidUuid(playlistId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid playlist ID.', 400);
  }
  const validated = validatePatchPlaylistPayload(body);
  if (!validated.ok) return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  const { baseRevision, patch } = validated.value;

  const existing = await env.DB.prepare(`SELECT * FROM playlists WHERE id = ?`).bind(playlistId).first();
  if (!existing || existing.deleted_at !== null) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Playlist not found.', 404);
  }
  if (Number(existing.revision) !== baseRevision) {
    return jsonError(ERROR_CODES.CONFLICT, 'Stale playlist revision.', 409, {
      currentRevision: Number(existing.revision),
      server: existing,
    });
  }

  const sets = [];
  const vals = [];
  if ('name' in patch) {
    sets.push('name = ?');
    vals.push(patch.name);
  }
  if ('description' in patch) {
    sets.push('description = ?');
    vals.push(patch.description);
  }
  const nowMs = Date.now();
  const nextRevision = baseRevision + 1;
  sets.push('revision = ?', 'updated_at = ?');
  vals.push(nextRevision, nowMs, playlistId, baseRevision);

  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE playlists SET ${sets.join(', ')} WHERE id = ? AND revision = ? AND deleted_at IS NULL`).bind(...vals),
    env.DB.prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       SELECT 'playlist', ?, ?, 'upsert', ?
       WHERE EXISTS (SELECT 1 FROM playlists WHERE id = ? AND revision = ? AND deleted_at IS NULL)`,
    ).bind(playlistId, nextRevision, nowMs, playlistId, nextRevision),
  ]);

  if (!upd?.meta?.changes) {
    const latest = await env.DB.prepare(`SELECT * FROM playlists WHERE id = ?`).bind(playlistId).first();
    return jsonError(ERROR_CODES.CONFLICT, 'Concurrent modification detected.', 409, { server: latest });
  }
  const updated = await env.DB.prepare(`SELECT * FROM playlists WHERE id = ?`).bind(playlistId).first();
  return jsonOk({ playlist: updated });
}

export async function handleDeletePlaylist(env, playlistId) {
  if (!isValidUuid(playlistId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid playlist ID.', 400);
  }
  const existing = await env.DB.prepare(`SELECT id, revision, deleted_at FROM playlists WHERE id = ?`)
    .bind(playlistId)
    .first();
  if (!existing || existing.deleted_at !== null) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Playlist not found.', 404);
  }

  const nowMs = Date.now();
  const nextRevision = Number(existing.revision) + 1;
  const itemsRes = await env.DB.prepare(
    `SELECT id, revision FROM playlist_items WHERE playlist_id = ? AND deleted_at IS NULL`,
  )
    .bind(playlistId)
    .all();
  const items = itemsRes?.results || [];

  const stmts = [
    env.DB.prepare(
      `UPDATE playlists SET deleted_at = ?, updated_at = ?, revision = ? WHERE id = ? AND deleted_at IS NULL`,
    ).bind(nowMs, nowMs, nextRevision, playlistId),
    env.DB.prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       VALUES ('playlist', ?, ?, 'delete', ?)`,
    ).bind(playlistId, nextRevision, nowMs),
  ];

  for (const item of items) {
    const itemNextRev = Number(item.revision) + 1;
    stmts.push(
      env.DB.prepare(`UPDATE playlist_items SET deleted_at = ?, revision = ? WHERE id = ? AND deleted_at IS NULL`).bind(
        nowMs,
        itemNextRev,
        item.id,
      ),
      env.DB.prepare(
        `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
         VALUES ('playlist_item', ?, ?, 'delete', ?)`,
      ).bind(item.id, itemNextRev, nowMs),
    );
  }

  await env.DB.batch(stmts);
  return jsonOk({ ok: true, id: playlistId, deletedAt: nowMs, removedItems: items.length });
}

export async function handleAddPlaylistItem(env, playlistId, body) {
  if (!isValidUuid(playlistId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid playlist ID.', 400);
  }
  const validated = validateAddPlaylistItemPayload(body);
  if (!validated.ok) return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  const input = validated.value;

  const [playlist, track] = await Promise.all([
    env.DB.prepare(`SELECT id, deleted_at FROM playlists WHERE id = ?`).bind(playlistId).first(),
    env.DB.prepare(`SELECT id, deleted_at FROM tracks WHERE id = ?`).bind(input.trackId).first(),
  ]);
  if (!playlist || playlist.deleted_at !== null) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Playlist not found.', 404);
  }
  if (!track || track.deleted_at !== null) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Track not found.', 404);
  }

  const keyRes = await resolvePlaylistItemSortKey(env.DB, playlistId, input);
  if (!keyRes.ok) {
    return jsonError(ERROR_CODES.NOT_FOUND, keyRes.error, keyRes.status || 400);
  }

  const itemId = input.id || crypto.randomUUID();
  const nowMs = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO playlist_items (id, playlist_id, track_id, sort_key, revision, added_at)
       VALUES (?, ?, ?, ?, 1, ?)`,
    ).bind(itemId, playlistId, input.trackId, keyRes.sortKey, nowMs),
    env.DB.prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       VALUES ('playlist_item', ?, 1, 'upsert', ?)`,
    ).bind(itemId, nowMs),
  ]);

  const item = await env.DB.prepare(`SELECT * FROM playlist_items WHERE id = ?`).bind(itemId).first();
  return jsonOk({ item }, 201);
}

export async function handlePatchPlaylistItem(env, playlistId, itemId, body) {
  if (!isValidUuid(playlistId) || !isValidUuid(itemId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid playlist or item ID.', 400);
  }
  const validated = validatePatchPlaylistItemPayload(body);
  if (!validated.ok) return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  const { baseRevision, sortKey } = validated.value;

  const existing = await env.DB.prepare(
    `SELECT * FROM playlist_items WHERE id = ? AND playlist_id = ?`,
  )
    .bind(itemId, playlistId)
    .first();
  if (!existing || existing.deleted_at !== null) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Playlist item not found.', 404);
  }
  if (Number(existing.revision) !== baseRevision) {
    return jsonError(ERROR_CODES.CONFLICT, 'Stale playlist item revision.', 409, {
      currentRevision: Number(existing.revision),
      server: existing,
    });
  }

  const nowMs = Date.now();
  const nextRevision = baseRevision + 1;
  const [upd] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE playlist_items SET sort_key = ?, revision = ? WHERE id = ? AND playlist_id = ? AND revision = ? AND deleted_at IS NULL`,
    ).bind(sortKey, nextRevision, itemId, playlistId, baseRevision),
    env.DB.prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       SELECT 'playlist_item', ?, ?, 'upsert', ?
       WHERE EXISTS (SELECT 1 FROM playlist_items WHERE id = ? AND revision = ? AND deleted_at IS NULL)`,
    ).bind(itemId, nextRevision, nowMs, itemId, nextRevision),
  ]);

  if (!upd?.meta?.changes) {
    const latest = await env.DB.prepare(`SELECT * FROM playlist_items WHERE id = ?`).bind(itemId).first();
    return jsonError(ERROR_CODES.CONFLICT, 'Concurrent modification detected.', 409, { server: latest });
  }
  const item = await env.DB.prepare(`SELECT * FROM playlist_items WHERE id = ?`).bind(itemId).first();
  return jsonOk({ item });
}

export async function handleDeletePlaylistItem(env, playlistId, itemId) {
  if (!isValidUuid(playlistId) || !isValidUuid(itemId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid playlist or item ID.', 400);
  }
  const existing = await env.DB.prepare(
    `SELECT id, revision, deleted_at FROM playlist_items WHERE id = ? AND playlist_id = ?`,
  )
    .bind(itemId, playlistId)
    .first();
  if (!existing || existing.deleted_at !== null) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Playlist item not found.', 404);
  }

  const nowMs = Date.now();
  const nextRevision = Number(existing.revision) + 1;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE playlist_items SET deleted_at = ?, revision = ? WHERE id = ? AND playlist_id = ? AND deleted_at IS NULL`,
    ).bind(nowMs, nextRevision, itemId, playlistId),
    env.DB.prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       VALUES ('playlist_item', ?, ?, 'delete', ?)`,
    ).bind(itemId, nextRevision, nowMs),
  ]);
  return jsonOk({ ok: true, id: itemId, playlistId, deletedAt: nowMs });
}

// ── Entity hydration for GET /api/v1/sync?include=entities ────────────────────

async function fetchByIds(db, ids, sqlBuilder) {
  const out = {};
  const unique = [...new Set(ids)];
  const CHUNK = 50;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const res = await db.prepare(sqlBuilder(placeholders)).bind(...chunk).all();
    for (const row of res?.results || []) {
      out[row.id] = row;
    }
  }
  return out;
}

export async function hydrateSyncEntities(db, changes) {
  const trackIds = [];
  const playlistIds = [];
  const itemIds = [];
  for (const c of changes) {
    if (c.operation === 'delete') continue;
    if (c.entity_type === 'track') trackIds.push(c.entity_id);
    else if (c.entity_type === 'playlist') playlistIds.push(c.entity_id);
    else if (c.entity_type === 'playlist_item') itemIds.push(c.entity_id);
  }

  const [tracks, playlists, playlistItems] = await Promise.all([
    trackIds.length
      ? fetchByIds(
          db,
          trackIds,
          (ph) =>
            `SELECT t.*, m.bytes AS media_bytes, m.mime AS media_mime, m.codec AS media_codec
             FROM tracks t
             JOIN media m ON m.id = t.media_id
             WHERE t.id IN (${ph})`,
        )
      : {},
    playlistIds.length
      ? fetchByIds(db, playlistIds, (ph) => `SELECT * FROM playlists WHERE id IN (${ph})`)
      : {},
    itemIds.length
      ? fetchByIds(db, itemIds, (ph) => `SELECT * FROM playlist_items WHERE id IN (${ph})`)
      : {},
  ]);

  return {
    tracks,
    playlists,
    playlist_items: playlistItems,
  };
}

// ── Batch Mutations (`POST /api/v1/mutations`) ────────────────────────────────

async function applySingleMutation(db, mutation, nowMs) {
  const { mutationId, type, entityId, baseRevision, payload } = mutation;
  const base = { mutationId, type, entityId };

  switch (type) {
    case MUTATION_TYPES.TRACK_PATCH: {
      const validated = validateTrackPatchPayload({ ...payload, baseRevision });
      if (!validated.ok) {
        return { ...base, status: 'error', httpStatus: 400, code: ERROR_CODES.BAD_REQUEST, message: validated.error };
      }
      const existing = await loadTrackSnapshot(db, entityId);
      if (!existing) {
        return { ...base, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Track not found.' };
      }
      if (existing.deleted_at !== null) {
        return {
          ...base,
          status: 'gone',
          httpStatus: 410,
          code: ERROR_CODES.GONE,
          message: 'Track was deleted remotely.',
          server: existing,
        };
      }
      if (Number(existing.revision) !== baseRevision) {
        return {
          ...base,
          status: 'conflict',
          httpStatus: 409,
          code: ERROR_CODES.CONFLICT,
          message: 'Stale track revision.',
          server: existing,
        };
      }
      const sets = [];
      const vals = [];
      for (const [k, v] of Object.entries(validated.value.patch)) {
        sets.push(`${TRACK_PATCH_COL_MAP[k]} = ?`);
        vals.push(k === 'moods' && v !== null ? JSON.stringify(v) : v);
      }
      const nextRev = baseRevision + 1;
      sets.push('revision = ?', 'updated_at = ?');
      vals.push(nextRev, nowMs, entityId, baseRevision);

      const [upd] = await db.batch([
        db.prepare(`UPDATE tracks SET ${sets.join(', ')} WHERE id = ? AND revision = ? AND deleted_at IS NULL`).bind(...vals),
        db.prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           SELECT 'track', ?, ?, 'upsert', ?
           WHERE EXISTS (SELECT 1 FROM tracks WHERE id = ? AND revision = ? AND deleted_at IS NULL)`,
        ).bind(entityId, nextRev, nowMs, entityId, nextRev),
      ]);
      if (!upd?.meta?.changes) {
        const latest = await loadTrackSnapshot(db, entityId);
        return {
          ...base,
          status: latest?.deleted_at ? 'gone' : 'conflict',
          httpStatus: latest?.deleted_at ? 410 : 409,
          code: latest?.deleted_at ? ERROR_CODES.GONE : ERROR_CODES.CONFLICT,
          message: 'Concurrent modification detected.',
          server: latest,
        };
      }
      const updated = await loadTrackSnapshot(db, entityId);
      return { ...base, status: 'applied', httpStatus: 200, revision: nextRev, entityType: 'track', entity: updated };
    }

    case MUTATION_TYPES.TRACK_DELETE: {
      const existing = await db.prepare(`SELECT id, media_id, revision, deleted_at FROM tracks WHERE id = ?`).bind(entityId).first();
      if (!existing || existing.deleted_at !== null) {
        return { ...base, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Track already deleted.' };
      }
      const nextRev = Number(existing.revision) + 1;
      const itemsRes = await db
        .prepare(`SELECT id, revision FROM playlist_items WHERE track_id = ? AND deleted_at IS NULL`)
        .bind(entityId)
        .all();
      const items = itemsRes?.results || [];
      const stmts = [
        db.prepare(`UPDATE tracks SET deleted_at = ?, updated_at = ?, revision = ? WHERE id = ? AND deleted_at IS NULL`).bind(
          nowMs,
          nowMs,
          nextRev,
          entityId,
        ),
        db.prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           VALUES ('track', ?, ?, 'delete', ?)`,
        ).bind(entityId, nextRev, nowMs),
      ];
      for (const item of items) {
        const itemNextRev = Number(item.revision) + 1;
        stmts.push(
          db.prepare(`UPDATE playlist_items SET deleted_at = ?, revision = ? WHERE id = ? AND deleted_at IS NULL`).bind(
            nowMs,
            itemNextRev,
            item.id,
          ),
          db.prepare(
            `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
             VALUES ('playlist_item', ?, ?, 'delete', ?)`,
          ).bind(item.id, itemNextRev, nowMs),
        );
      }
      await db.batch(stmts);
      await enqueueGcIfOrphaned(db, existing.media_id, nowMs);
      return { ...base, status: 'applied', httpStatus: 200, revision: nextRev, entityType: 'track', deletedAt: nowMs };
    }

    case MUTATION_TYPES.PLAYLIST_CREATE: {
      const validated = validateCreatePlaylistPayload(payload);
      if (!validated.ok) {
        return { ...base, status: 'error', httpStatus: 400, code: ERROR_CODES.BAD_REQUEST, message: validated.error };
      }
      const id = entityId || crypto.randomUUID();
      const existing = await db.prepare(`SELECT * FROM playlists WHERE id = ?`).bind(id).first();
      if (existing) {
        if (existing.deleted_at !== null) {
          return { ...base, entityId: id, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Playlist was deleted.' };
        }
        return {
          ...base,
          entityId: id,
          status: 'conflict',
          httpStatus: 409,
          code: ERROR_CODES.CONFLICT,
          message: 'Playlist ID already exists.',
          server: existing,
        };
      }
      await db.batch([
        db.prepare(
          `INSERT INTO playlists (id, name, description, revision, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)`,
        ).bind(id, validated.value.name, validated.value.description, nowMs, nowMs),
        db.prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           VALUES ('playlist', ?, 1, 'upsert', ?)`,
        ).bind(id, nowMs),
      ]);
      const created = await db.prepare(`SELECT * FROM playlists WHERE id = ?`).bind(id).first();
      return { ...base, entityId: id, status: 'applied', httpStatus: 201, revision: 1, entityType: 'playlist', entity: created };
    }

    case MUTATION_TYPES.PLAYLIST_PATCH: {
      const validated = validatePatchPlaylistPayload({ ...payload, baseRevision });
      if (!validated.ok) {
        return { ...base, status: 'error', httpStatus: 400, code: ERROR_CODES.BAD_REQUEST, message: validated.error };
      }
      const existing = await db.prepare(`SELECT * FROM playlists WHERE id = ?`).bind(entityId).first();
      if (!existing) {
        return { ...base, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Playlist not found.' };
      }
      if (existing.deleted_at !== null) {
        return {
          ...base,
          status: 'gone',
          httpStatus: 410,
          code: ERROR_CODES.GONE,
          message: 'Playlist was deleted remotely.',
          server: existing,
        };
      }
      if (Number(existing.revision) !== baseRevision) {
        return {
          ...base,
          status: 'conflict',
          httpStatus: 409,
          code: ERROR_CODES.CONFLICT,
          message: 'Stale playlist revision.',
          server: existing,
        };
      }
      const sets = [];
      const vals = [];
      if ('name' in validated.value.patch) {
        sets.push('name = ?');
        vals.push(validated.value.patch.name);
      }
      if ('description' in validated.value.patch) {
        sets.push('description = ?');
        vals.push(validated.value.patch.description);
      }
      const nextRev = baseRevision + 1;
      sets.push('revision = ?', 'updated_at = ?');
      vals.push(nextRev, nowMs, entityId, baseRevision);

      const [upd] = await db.batch([
        db.prepare(`UPDATE playlists SET ${sets.join(', ')} WHERE id = ? AND revision = ? AND deleted_at IS NULL`).bind(...vals),
        db.prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           SELECT 'playlist', ?, ?, 'upsert', ?
           WHERE EXISTS (SELECT 1 FROM playlists WHERE id = ? AND revision = ? AND deleted_at IS NULL)`,
        ).bind(entityId, nextRev, nowMs, entityId, nextRev),
      ]);
      if (!upd?.meta?.changes) {
        const latest = await db.prepare(`SELECT * FROM playlists WHERE id = ?`).bind(entityId).first();
        return {
          ...base,
          status: latest?.deleted_at ? 'gone' : 'conflict',
          httpStatus: latest?.deleted_at ? 410 : 409,
          code: latest?.deleted_at ? ERROR_CODES.GONE : ERROR_CODES.CONFLICT,
          message: 'Concurrent modification detected.',
          server: latest,
        };
      }
      const updated = await db.prepare(`SELECT * FROM playlists WHERE id = ?`).bind(entityId).first();
      return { ...base, status: 'applied', httpStatus: 200, revision: nextRev, entityType: 'playlist', entity: updated };
    }

    case MUTATION_TYPES.PLAYLIST_DELETE: {
      const existing = await db.prepare(`SELECT id, revision, deleted_at FROM playlists WHERE id = ?`).bind(entityId).first();
      if (!existing || existing.deleted_at !== null) {
        return { ...base, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Playlist already deleted.' };
      }
      const nextRev = Number(existing.revision) + 1;
      const itemsRes = await db
        .prepare(`SELECT id, revision FROM playlist_items WHERE playlist_id = ? AND deleted_at IS NULL`)
        .bind(entityId)
        .all();
      const items = itemsRes?.results || [];
      const stmts = [
        db.prepare(`UPDATE playlists SET deleted_at = ?, updated_at = ?, revision = ? WHERE id = ? AND deleted_at IS NULL`).bind(
          nowMs,
          nowMs,
          nextRev,
          entityId,
        ),
        db.prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           VALUES ('playlist', ?, ?, 'delete', ?)`,
        ).bind(entityId, nextRev, nowMs),
      ];
      for (const item of items) {
        const itemNextRev = Number(item.revision) + 1;
        stmts.push(
          db.prepare(`UPDATE playlist_items SET deleted_at = ?, revision = ? WHERE id = ? AND deleted_at IS NULL`).bind(
            nowMs,
            itemNextRev,
            item.id,
          ),
          db.prepare(
            `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
             VALUES ('playlist_item', ?, ?, 'delete', ?)`,
          ).bind(item.id, itemNextRev, nowMs),
        );
      }
      await db.batch(stmts);
      return { ...base, status: 'applied', httpStatus: 200, revision: nextRev, entityType: 'playlist', deletedAt: nowMs };
    }

    case MUTATION_TYPES.PLAYLIST_ITEM_ADD: {
      const playlistId = typeof payload.playlistId === 'string' ? payload.playlistId.trim() : '';
      if (!isValidUuid(playlistId)) {
        return { ...base, status: 'error', httpStatus: 400, code: ERROR_CODES.BAD_REQUEST, message: 'payload.playlistId must be a valid UUID.' };
      }
      const validated = validateAddPlaylistItemPayload({ ...payload, id: entityId || payload.id });
      if (!validated.ok) {
        return { ...base, status: 'error', httpStatus: 400, code: ERROR_CODES.BAD_REQUEST, message: validated.error };
      }
      const [playlist, track] = await Promise.all([
        db.prepare(`SELECT id, deleted_at FROM playlists WHERE id = ?`).bind(playlistId).first(),
        db.prepare(`SELECT id, deleted_at FROM tracks WHERE id = ?`).bind(validated.value.trackId).first(),
      ]);
      if (!playlist || playlist.deleted_at !== null) {
        return { ...base, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Playlist not found or deleted.' };
      }
      if (!track || track.deleted_at !== null) {
        return { ...base, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Track not found or deleted.' };
      }
      const itemId = validated.value.id || crypto.randomUUID();
      const existingItem = await db.prepare(`SELECT * FROM playlist_items WHERE id = ?`).bind(itemId).first();
      if (existingItem) {
        if (existingItem.deleted_at !== null) {
          return { ...base, entityId: itemId, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Playlist item was deleted.' };
        }
        return {
          ...base,
          entityId: itemId,
          status: 'conflict',
          httpStatus: 409,
          code: ERROR_CODES.CONFLICT,
          message: 'Playlist item ID already exists.',
          server: existingItem,
        };
      }
      const keyRes = await resolvePlaylistItemSortKey(db, playlistId, validated.value);
      if (!keyRes.ok) {
        return { ...base, entityId: itemId, status: 'error', httpStatus: keyRes.status || 400, code: ERROR_CODES.NOT_FOUND, message: keyRes.error };
      }
      await db.batch([
        db.prepare(
          `INSERT INTO playlist_items (id, playlist_id, track_id, sort_key, revision, added_at)
           VALUES (?, ?, ?, ?, 1, ?)`,
        ).bind(itemId, playlistId, validated.value.trackId, keyRes.sortKey, nowMs),
        db.prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           VALUES ('playlist_item', ?, 1, 'upsert', ?)`,
        ).bind(itemId, nowMs),
      ]);
      const created = await db.prepare(`SELECT * FROM playlist_items WHERE id = ?`).bind(itemId).first();
      return { ...base, entityId: itemId, status: 'applied', httpStatus: 201, revision: 1, entityType: 'playlist_item', entity: created };
    }

    case MUTATION_TYPES.PLAYLIST_ITEM_MOVE: {
      const sortKey = Number(payload.sortKey);
      if (!Number.isFinite(sortKey)) {
        return { ...base, status: 'error', httpStatus: 400, code: ERROR_CODES.BAD_REQUEST, message: 'payload.sortKey must be a finite number.' };
      }
      const existing = await db.prepare(`SELECT * FROM playlist_items WHERE id = ?`).bind(entityId).first();
      if (!existing) {
        return { ...base, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Playlist item not found.' };
      }
      if (existing.deleted_at !== null) {
        return { ...base, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Playlist item was deleted remotely.', server: existing };
      }
      // Conflict-free fractional reorder: if sort_key moved concurrently, still check baseRevision
      // so stale edits return the server snapshot cleanly (client resolves by recomputing fractional key
      // or keeping server order with id tie-break).
      if (Number(existing.revision) !== baseRevision) {
        return {
          ...base,
          status: 'conflict',
          httpStatus: 409,
          code: ERROR_CODES.CONFLICT,
          message: 'Stale playlist item revision.',
          server: existing,
        };
      }
      const nextRev = baseRevision + 1;
      const [upd] = await db.batch([
        db.prepare(
          `UPDATE playlist_items SET sort_key = ?, revision = ? WHERE id = ? AND revision = ? AND deleted_at IS NULL`,
        ).bind(sortKey, nextRev, entityId, baseRevision),
        db.prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           SELECT 'playlist_item', ?, ?, 'upsert', ?
           WHERE EXISTS (SELECT 1 FROM playlist_items WHERE id = ? AND revision = ? AND deleted_at IS NULL)`,
        ).bind(entityId, nextRev, nowMs, entityId, nextRev),
      ]);
      if (!upd?.meta?.changes) {
        const latest = await db.prepare(`SELECT * FROM playlist_items WHERE id = ?`).bind(entityId).first();
        return {
          ...base,
          status: latest?.deleted_at ? 'gone' : 'conflict',
          httpStatus: latest?.deleted_at ? 410 : 409,
          code: latest?.deleted_at ? ERROR_CODES.GONE : ERROR_CODES.CONFLICT,
          message: 'Concurrent modification detected.',
          server: latest,
        };
      }
      const updated = await db.prepare(`SELECT * FROM playlist_items WHERE id = ?`).bind(entityId).first();
      return { ...base, status: 'applied', httpStatus: 200, revision: nextRev, entityType: 'playlist_item', entity: updated };
    }

    case MUTATION_TYPES.PLAYLIST_ITEM_REMOVE: {
      const existing = await db.prepare(`SELECT id, revision, deleted_at FROM playlist_items WHERE id = ?`).bind(entityId).first();
      if (!existing || existing.deleted_at !== null) {
        return { ...base, status: 'gone', httpStatus: 410, code: ERROR_CODES.GONE, message: 'Playlist item already deleted.' };
      }
      const nextRev = Number(existing.revision) + 1;
      await db.batch([
        db.prepare(
          `UPDATE playlist_items SET deleted_at = ?, revision = ? WHERE id = ? AND deleted_at IS NULL`,
        ).bind(nowMs, nextRev, entityId),
        db.prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           VALUES ('playlist_item', ?, ?, 'delete', ?)`,
        ).bind(entityId, nextRev, nowMs),
      ]);
      return { ...base, status: 'applied', httpStatus: 200, revision: nextRev, entityType: 'playlist_item', deletedAt: nowMs };
    }

    default:
      return { ...base, status: 'error', httpStatus: 400, code: ERROR_CODES.BAD_REQUEST, message: `Unsupported mutation type: ${type}` };
  }
}

export async function handleBatchMutations(env, actor, body) {
  const validated = validateMutationsPayload(body);
  if (!validated.ok) {
    return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  }

  const results = [];
  let hasIdempotencyConflict = false;
  const nowMs = Date.now();

  for (const mutation of validated.value.mutations) {
    const requiredScope = MUTATION_SCOPES[mutation.type];
    if (!hasScope(actor, requiredScope)) {
      results.push({
        mutationId: mutation.mutationId,
        type: mutation.type,
        entityId: mutation.entityId,
        status: 'error',
        httpStatus: 403,
        code: ERROR_CODES.FORBIDDEN,
        message: `Missing required scope: ${requiredScope}`,
      });
      continue;
    }

    const requestHash = await sha256Hex(
      JSON.stringify({
        type: mutation.type,
        entityId: mutation.entityId,
        baseRevision: mutation.baseRevision,
        payload: mutation.payload,
      }),
    );

    const prior = await env.DB.prepare(
      `SELECT request_hash, result_json FROM mutations WHERE actor_id = ? AND mutation_id = ?`,
    )
      .bind(actor.id, mutation.mutationId)
      .first();

    if (prior) {
      if (prior.request_hash !== requestHash) {
        hasIdempotencyConflict = true;
        results.push({
          mutationId: mutation.mutationId,
          type: mutation.type,
          entityId: mutation.entityId,
          status: 'conflict',
          httpStatus: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'mutationId reused with a different payload.',
        });
        continue;
      }
      const stored = JSON.parse(prior.result_json);
      results.push({ ...stored, replayed: true });
      continue;
    }

    const outcome = await applySingleMutation(env.DB, mutation, nowMs);

    // Persist receipt for terminal idempotent outcomes (`applied` and `gone`).
    // Do NOT permanently freeze `error` (403/400) or stale `conflict` (409).
    if (outcome.status === 'applied' || outcome.status === 'gone') {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO mutations (actor_id, mutation_id, request_hash, result_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
        .bind(actor.id, mutation.mutationId, requestHash, JSON.stringify(outcome), nowMs)
        .run();
    }

    results.push({ ...outcome, replayed: false });
  }

  const cursorRow = await env.DB.prepare(`SELECT COALESCE(MAX(seq), 0) AS cursor FROM changes`).first();
  const cursor = Number(cursorRow?.cursor) || 0;

  if (hasIdempotencyConflict && results.length === 1) {
    return jsonError(ERROR_CODES.CONFLICT, 'mutationId reused with a different payload.', 409, { results, cursor });
  }
  return jsonOk({ results, cursor }, hasIdempotencyConflict ? 409 : 200);
}
