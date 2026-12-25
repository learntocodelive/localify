/**
 * D1 database interactions for library snapshots, sync cursors, media, and artwork metadata.
 */
export async function getOrInitLibraryId(db) {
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

export async function getLibrarySnapshot(db, { limit, offset }) {
  const [libraryId, cursorRow, tracksRes, playlistsRes, itemsRes] = await Promise.all([
    getOrInitLibraryId(db),
    db.prepare(`SELECT COALESCE(MAX(seq), 0) AS cursor FROM changes`).first(),
    db
      .prepare(
        `SELECT t.*, m.bytes AS media_bytes, m.mime AS media_mime, m.codec AS media_codec
         FROM tracks t
         JOIN media m ON m.id = t.media_id
         WHERE t.deleted_at IS NULL
         ORDER BY t.created_at DESC, t.id ASC
         LIMIT ? OFFSET ?`,
      )
      .bind(limit, offset)
      .all(),
    db
      .prepare(`SELECT * FROM playlists WHERE deleted_at IS NULL ORDER BY name ASC, id ASC LIMIT ? OFFSET ?`)
      .bind(limit, offset)
      .all(),
    db
      .prepare(
        `SELECT * FROM playlist_items WHERE deleted_at IS NULL ORDER BY playlist_id ASC, sort_key ASC, id ASC LIMIT ? OFFSET ?`,
      )
      .bind(limit, offset)
      .all(),
  ]);

  return {
    libraryId,
    cursor: Number(cursorRow?.cursor) || 0,
    tracks: tracksRes?.results || [],
    playlists: playlistsRes?.results || [],
    playlistItems: itemsRes?.results || [],
  };
}

export async function getMinSyncCursor(db) {
  const floorRow = await db.prepare(`SELECT value_json FROM settings WHERE key = 'min_sync_cursor'`).first();
  return floorRow?.value_json ? Number(JSON.parse(floorRow.value_json)) : 0;
}

export async function getChangeTimestamp(db, seq) {
  const row = await db.prepare(`SELECT changed_at FROM changes WHERE seq = ?`).bind(seq).first();
  return row ? Number(row.changed_at) : null;
}

export async function listChangesAfter(db, after, limit) {
  const res = await db
    .prepare(
      `SELECT seq, entity_type, entity_id, revision, operation, changed_at
       FROM changes
       WHERE seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
    )
    .bind(after, limit)
    .all();
  return res?.results || [];
}

export async function findMediaById(db, mediaId) {
  return db
    .prepare(`SELECT id, object_key, mime, bytes, state FROM media WHERE id = ?`)
    .bind(mediaId)
    .first();
}

export async function findArtworkById(db, artworkId) {
  return db.prepare(`SELECT id, object_key, mime FROM artwork WHERE id = ?`).bind(artworkId).first();
}

export async function pingDatabase(db) {
  try {
    const res = await db.prepare('SELECT 1 AS ok').first();
    return res?.ok === 1;
  } catch {
    return false;
  }
}
