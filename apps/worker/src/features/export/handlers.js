/**
 * Localify Milestone 6 Worker handlers: Portable Backup Export & Idempotent Restore.
 *
 * - GET /api/v1/export (owner/admin scope required):
 *   Returns portable JSON snapshot (`version: 1`) containing media, artwork, tracks,
 *   playlists, playlistItems, and non-secret settings.
 *   Strictly excludes `credentials`, `pairings`, `mutations`, `uploads`, and `gc_jobs`.
 *
 * - POST /api/v1/admin/restore (admin session + CSRF or admin Bearer token):
 *   Validates backup shape (`version: 1`), idempotently restores entities via
 *   `INSERT OR IGNORE` in chunked D1 batches, emits sync `changes` for newly restored
 *   active entities so clients re-sync cleanly, and returns exact inserted counts.
 */
import {
  ERROR_CODES,
  isSafeId,
  isValidSha256Hex,
  jsonError,
  jsonOk,
} from '../../../../../packages/contracts/index.js';

export const BACKUP_VERSION = 1;
const BATCH_CHUNK_SIZE = 50;

// Defense-in-depth filter: never export or restore any secret-like setting key.
const SECRET_SETTING_KEY_RE = /(secret|token|key|hash|password|credential|cookie|csrf|api_?key|app_?key|auth|b2_|r2_|cloudflare)/i;

// Settings intentionally excluded from cross-instance restore because they are
// bound to the target database's local `changes.seq` sequence.
const RESTORE_SKIP_SETTINGS = new Set(['min_sync_cursor']);

function isSafeSettingKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 128 && !SECRET_SETTING_KEY_RE.test(key);
}

function parseSettingValue(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

async function runBatchChunks(db, stmts, chunkSize = BATCH_CHUNK_SIZE) {
  const results = [];
  for (let i = 0; i < stmts.length; i += chunkSize) {
    const chunk = stmts.slice(i, i + chunkSize);
    const out = await db.batch(chunk);
    if (Array.isArray(out)) results.push(...out);
  }
  return results;
}

function normalizeNullableText(v) {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' ? v : String(v);
}

function normalizeNullableNumber(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeNullableInt(v) {
  const n = normalizeNullableNumber(v);
  return n === null ? null : Math.trunc(n);
}

function validateRestorePayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'Backup payload must be a JSON object.' };
  }
  if (data.version !== BACKUP_VERSION) {
    return { ok: false, error: `Unsupported backup version: expected ${BACKUP_VERSION}.` };
  }

  for (const key of ['media', 'artwork', 'tracks', 'playlists', 'playlistItems']) {
    if (data[key] !== undefined && !Array.isArray(data[key])) {
      return { ok: false, error: `Backup field "${key}" must be an array.` };
    }
  }
  if (data.settings !== undefined && (data.settings === null || typeof data.settings !== 'object' || Array.isArray(data.settings))) {
    return { ok: false, error: 'Backup field "settings" must be an object.' };
  }

  const media = data.media || [];
  const artwork = data.artwork || [];
  const tracks = data.tracks || [];
  const playlists = data.playlists || [];
  const playlistItems = data.playlistItems || [];
  const settings = data.settings || {};

  const validMediaStates = new Set(['active', 'deleting', 'deleted']);
  for (let i = 0; i < media.length; i += 1) {
    const m = media[i];
    if (!m || typeof m !== 'object' || !isSafeId(m.id) || !isValidSha256Hex(String(m.sha256 || '').toLowerCase())) {
      return { ok: false, error: `media[${i}] has invalid id or sha256.` };
    }
    if (typeof m.object_key !== 'string' || !m.object_key.trim()) {
      return { ok: false, error: `media[${i}] is missing object_key.` };
    }
    if (!Number.isInteger(Number(m.bytes)) || Number(m.bytes) <= 0) {
      return { ok: false, error: `media[${i}] bytes must be a positive integer.` };
    }
    if (!validMediaStates.has(m.state || 'active')) {
      return { ok: false, error: `media[${i}] has invalid state: ${String(m.state)}` };
    }
  }

  for (let i = 0; i < artwork.length; i += 1) {
    const a = artwork[i];
    if (!a || typeof a !== 'object' || !isSafeId(a.id) || !isValidSha256Hex(String(a.sha256 || '').toLowerCase())) {
      return { ok: false, error: `artwork[${i}] has invalid id or sha256.` };
    }
    if (typeof a.object_key !== 'string' || !a.object_key.trim()) {
      return { ok: false, error: `artwork[${i}] is missing object_key.` };
    }
    if (!Number.isInteger(Number(a.bytes)) || Number(a.bytes) <= 0) {
      return { ok: false, error: `artwork[${i}] bytes must be a positive integer.` };
    }
  }

  for (let i = 0; i < tracks.length; i += 1) {
    const t = tracks[i];
    if (!t || typeof t !== 'object' || !isSafeId(t.id) || !isSafeId(t.media_id)) {
      return { ok: false, error: `tracks[${i}] has invalid id or media_id.` };
    }
    if (typeof t.title !== 'string' || !t.title.trim()) {
      return { ok: false, error: `tracks[${i}] is missing title.` };
    }
    if (normalizeNullableInt(t.duration_ms) === null || normalizeNullableInt(t.duration_ms) < 0) {
      return { ok: false, error: `tracks[${i}] has invalid duration_ms.` };
    }
  }

  for (let i = 0; i < playlists.length; i += 1) {
    const p = playlists[i];
    if (!p || typeof p !== 'object' || !isSafeId(p.id) || typeof p.name !== 'string' || !p.name.trim()) {
      return { ok: false, error: `playlists[${i}] has invalid id or name.` };
    }
  }

  for (let i = 0; i < playlistItems.length; i += 1) {
    const item = playlistItems[i];
    if (!item || typeof item !== 'object' || !isSafeId(item.id) || !isSafeId(item.playlist_id) || !isSafeId(item.track_id)) {
      return { ok: false, error: `playlistItems[${i}] has invalid id, playlist_id, or track_id.` };
    }
    if (!Number.isFinite(Number(item.sort_key))) {
      return { ok: false, error: `playlistItems[${i}] has invalid sort_key.` };
    }
  }

  return { ok: true, value: { media, artwork, tracks, playlists, playlistItems, settings } };
}

/**
 * GET /api/v1/export — Portable JSON backup (admin auth required).
 */
export async function handleExport(env) {
  const [
    cursorRow,
    mediaRes,
    artworkRes,
    tracksRes,
    playlistsRes,
    itemsRes,
    settingsRes,
  ] = await Promise.all([
    env.DB.prepare(`SELECT COALESCE(MAX(seq), 0) AS cursor FROM changes`).first(),
    env.DB.prepare(
      `SELECT id, sha256, object_key, provider_version, mime, codec, bytes, state, created_at, deleted_at
       FROM media
       ORDER BY created_at ASC, id ASC`,
    ).all(),
    env.DB.prepare(
      `SELECT id, sha256, object_key, mime, bytes, created_at
       FROM artwork
       ORDER BY created_at ASC, id ASC`,
    ).all(),
    env.DB.prepare(
      `SELECT id, media_id, title, artist, album, album_artist, duration_ms, artwork_id,
              genre, year, bpm, energy, mood_json, loudness_lufs, true_peak_db,
              source_provider, source_id, source_url, revision, created_at, updated_at, deleted_at
       FROM tracks
       ORDER BY created_at ASC, id ASC`,
    ).all(),
    env.DB.prepare(
      `SELECT id, name, description, revision, created_at, updated_at, deleted_at
       FROM playlists
       ORDER BY created_at ASC, id ASC`,
    ).all(),
    env.DB.prepare(
      `SELECT id, playlist_id, track_id, sort_key, revision, added_at, deleted_at
       FROM playlist_items
       ORDER BY playlist_id ASC, sort_key ASC, id ASC`,
    ).all(),
    env.DB.prepare(`SELECT key, value_json FROM settings ORDER BY key ASC`).all(),
  ]);

  const settings = {};
  for (const row of settingsRes?.results || []) {
    if (!isSafeSettingKey(row.key)) continue;
    settings[row.key] = parseSettingValue(row.value_json);
  }

  const libraryId = typeof settings.library_id === 'string' ? settings.library_id : null;

  return jsonOk({
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    libraryId,
    cursor: Number(cursorRow?.cursor) || 0,
    media: mediaRes?.results || [],
    artwork: artworkRes?.results || [],
    tracks: tracksRes?.results || [],
    playlists: playlistsRes?.results || [],
    playlistItems: itemsRes?.results || [],
    settings,
  });
}

/**
 * POST /api/v1/admin/restore — Idempotent restore of a `version: 1` backup payload.
 */
export async function handleRestore(env, body) {
  const validated = validateRestorePayload(body);
  if (!validated.ok) {
    return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  }

  const { media, artwork, tracks, playlists, playlistItems, settings } = validated.value;
  const nowMs = Date.now();
  const db = env.DB;

  const insertAndTrack = async ({ rows, buildInsert, entityType, isActive, getRevision }) => {
    if (rows.length === 0) return 0;
    const insertStmts = rows.map(buildInsert);
    const insertResults = await runBatchChunks(db, insertStmts);
    const changeStmts = [];
    let restoredCount = 0;

    for (let i = 0; i < rows.length; i += 1) {
      const changed = Number(insertResults[i]?.meta?.changes) || 0;
      if (changed > 0) {
        restoredCount += changed;
        if (isActive(rows[i])) {
          changeStmts.push(
            db
              .prepare(
                `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
                 VALUES (?, ?, ?, 'upsert', ?)`,
              )
              .bind(entityType, rows[i].id, getRevision(rows[i]), nowMs),
          );
        }
      }
    }

    if (changeStmts.length > 0) {
      await runBatchChunks(db, changeStmts);
    }
    return restoredCount;
  };

  // Restore in FK dependency order: media -> artwork -> tracks -> playlists -> playlist_items -> settings
  const restoredMedia = await insertAndTrack({
    rows: media,
    entityType: 'media',
    isActive: (m) => (m.state || 'active') === 'active',
    getRevision: () => 1,
    buildInsert: (m) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO media (
             id, sha256, object_key, provider_version, mime, codec, bytes, state, created_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          m.id,
          String(m.sha256).toLowerCase(),
          m.object_key,
          normalizeNullableText(m.provider_version),
          normalizeNullableText(m.mime) || 'audio/mp4',
          normalizeNullableText(m.codec) || 'aac',
          normalizeNullableInt(m.bytes),
          m.state || 'active',
          normalizeNullableInt(m.created_at) ?? nowMs,
          normalizeNullableInt(m.deleted_at),
        ),
  });

  const restoredArtwork = await insertAndTrack({
    rows: artwork,
    entityType: 'artwork',
    isActive: () => true,
    getRevision: () => 1,
    buildInsert: (a) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO artwork (id, sha256, object_key, mime, bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          a.id,
          String(a.sha256).toLowerCase(),
          a.object_key,
          normalizeNullableText(a.mime) || 'image/webp',
          normalizeNullableInt(a.bytes),
          normalizeNullableInt(a.created_at) ?? nowMs,
        ),
  });

  const restoredTracks = await insertAndTrack({
    rows: tracks,
    entityType: 'track',
    isActive: (t) => t.deleted_at === null || t.deleted_at === undefined,
    getRevision: (t) => Math.max(1, normalizeNullableInt(t.revision) ?? 1),
    buildInsert: (t) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO tracks (
             id, media_id, title, artist, album, album_artist, duration_ms, artwork_id,
             genre, year, bpm, energy, mood_json, loudness_lufs, true_peak_db,
             source_provider, source_id, source_url, revision, created_at, updated_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          t.id,
          t.media_id,
          t.title,
          normalizeNullableText(t.artist),
          normalizeNullableText(t.album),
          normalizeNullableText(t.album_artist),
          normalizeNullableInt(t.duration_ms),
          normalizeNullableText(t.artwork_id),
          normalizeNullableText(t.genre),
          normalizeNullableInt(t.year),
          normalizeNullableNumber(t.bpm),
          normalizeNullableNumber(t.energy),
          normalizeNullableText(t.mood_json),
          normalizeNullableNumber(t.loudness_lufs),
          normalizeNullableNumber(t.true_peak_db),
          normalizeNullableText(t.source_provider),
          normalizeNullableText(t.source_id),
          normalizeNullableText(t.source_url),
          Math.max(1, normalizeNullableInt(t.revision) ?? 1),
          normalizeNullableInt(t.created_at) ?? nowMs,
          normalizeNullableInt(t.updated_at) ?? nowMs,
          normalizeNullableInt(t.deleted_at),
        ),
  });

  const restoredPlaylists = await insertAndTrack({
    rows: playlists,
    entityType: 'playlist',
    isActive: (p) => p.deleted_at === null || p.deleted_at === undefined,
    getRevision: (p) => Math.max(1, normalizeNullableInt(p.revision) ?? 1),
    buildInsert: (p) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO playlists (id, name, description, revision, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          p.id,
          p.name,
          normalizeNullableText(p.description),
          Math.max(1, normalizeNullableInt(p.revision) ?? 1),
          normalizeNullableInt(p.created_at) ?? nowMs,
          normalizeNullableInt(p.updated_at) ?? nowMs,
          normalizeNullableInt(p.deleted_at),
        ),
  });

  const restoredPlaylistItems = await insertAndTrack({
    rows: playlistItems,
    entityType: 'playlist_item',
    isActive: (item) => item.deleted_at === null || item.deleted_at === undefined,
    getRevision: (item) => Math.max(1, normalizeNullableInt(item.revision) ?? 1),
    buildInsert: (item) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO playlist_items (
             id, playlist_id, track_id, sort_key, revision, added_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          item.id,
          item.playlist_id,
          item.track_id,
          Number(item.sort_key),
          Math.max(1, normalizeNullableInt(item.revision) ?? 1),
          normalizeNullableInt(item.added_at) ?? nowMs,
          normalizeNullableInt(item.deleted_at),
        ),
  });

  const settingStmts = [];
  for (const [key, value] of Object.entries(settings)) {
    if (!isSafeSettingKey(key) || RESTORE_SKIP_SETTINGS.has(key)) continue;
    settingStmts.push(
      db
        .prepare(`INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)`)
        .bind(key, JSON.stringify(value)),
    );
  }
  if (settingStmts.length > 0) {
    await runBatchChunks(db, settingStmts);
  }

  return jsonOk({
    ok: true,
    restored: {
      media: restoredMedia,
      artwork: restoredArtwork,
      tracks: restoredTracks,
      playlists: restoredPlaylists,
      playlistItems: restoredPlaylistItems,
    },
  });
}
