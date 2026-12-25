/**
 * Localify Milestone 2 Worker handlers:
 * - Single-shot upload lifecycle (POST /uploads, PUT /audio, PUT /artwork, POST /commit, DELETE)
 * - Exact SHA-256 dedup, source ID warnings, soft metadata duplicate warnings
 * - Track CRUD (GET /tracks/:id, PATCH /tracks/:id with optimistic concurrency, DELETE soft delete)
 * - Minimal Playlist CRUD (GET /playlists, POST /playlists) for import-with-playlist support
 * - Garbage collection for aborted/expired uploads & unreferenced soft-deleted objects
 */
import {
  ERROR_CODES,
  MAX_ARTWORK_BYTES,
  MAX_TRACK_BYTES,
  TOMBSTONE_RETENTION_MS,
  UPLOAD_TTL_MS,
  audioExtFromMime,
  isValidUuid,
  isValidWebpHeader,
  jsonError,
  jsonOk,
  normalizeTextKey,
  validateCommitUploadPayload,
  validateCreatePlaylistPayload,
  validateCreateUploadPayload,
  validateTrackPatchPayload,
} from '../../../../../packages/contracts/index.js';
import { sha256Hex } from '../../../../../packages/auth/index.js';
import { artworkObjectKey, createStorageAdapter, mediaObjectKey } from '../../../../../packages/storage/index.js';
import { checkUploadQuota, recordUsage } from '../../domains/usage.js';

const MAX_GC_ATTEMPTS = 5;
const DURATION_WARN_TOLERANCE_MS = 2000;

async function findDuplicateWarnings(db, { sourceProvider, sourceId, title, artist, durationMs }) {
  const warnings = [];

  if (sourceProvider && sourceId) {
    const res = await db
      .prepare(
        `SELECT id, title, artist, duration_ms, media_id
         FROM tracks
         WHERE deleted_at IS NULL AND source_provider = ? AND source_id = ?
         LIMIT 5`,
      )
      .bind(sourceProvider, sourceId)
      .all();
    const matches = res?.results || [];
    if (matches.length > 0) {
      warnings.push({
        code: 'DUPLICATE_SOURCE_ID',
        message: 'A track from this exact provider source already exists.',
        matches,
      });
    }
  }

  const normTitle = normalizeTextKey(title);
  const normArtist = normalizeTextKey(artist);
  if (normTitle) {
    const res = await db
      .prepare(
        `SELECT id, title, artist, duration_ms, media_id
         FROM tracks
         WHERE deleted_at IS NULL AND LOWER(TRIM(title)) = ?
         LIMIT 20`,
      )
      .bind(normTitle)
      .all();
    const softMatches = (res?.results || []).filter((row) => {
      if (normArtist && normalizeTextKey(row.artist) !== normArtist) return false;
      if (durationMs !== null && durationMs !== undefined) {
        return Math.abs(Number(row.duration_ms) - durationMs) <= DURATION_WARN_TOLERANCE_MS;
      }
      return Boolean(normArtist);
    });
    if (softMatches.length > 0) {
      warnings.push({
        code: 'POSSIBLE_DUPLICATE_METADATA',
        message: 'Track with matching title/artist/duration already exists (never auto-merged).',
        matches: softMatches,
      });
    }
  }

  return warnings;
}

async function isObjectReferenced(db, objectKey, excludeUploadId = null) {
  const mediaRow = await db
    .prepare(`SELECT id FROM media WHERE object_key = ? AND state = 'active' LIMIT 1`)
    .bind(objectKey)
    .first();
  if (mediaRow) return true;

  const artRow = await db
    .prepare(`SELECT id FROM artwork WHERE object_key = ? LIMIT 1`)
    .bind(objectKey)
    .first();
  if (artRow) return true;

  const uploadRow = excludeUploadId
    ? await db
        .prepare(
          `SELECT id FROM uploads
           WHERE (object_key = ? OR artwork_object_key = ?)
             AND state IN ('reserved', 'uploaded')
             AND id != ?
           LIMIT 1`,
        )
        .bind(objectKey, objectKey, excludeUploadId)
        .first()
    : await db
        .prepare(
          `SELECT id FROM uploads
           WHERE (object_key = ? OR artwork_object_key = ?)
             AND state IN ('reserved', 'uploaded')
           LIMIT 1`,
        )
        .bind(objectKey, objectKey)
        .first();
  return Boolean(uploadRow);
}

async function enqueueGc(db, objectKey, providerVersion = null, nowMs = Date.now()) {
  if (!objectKey) return;
  await db
    .prepare(
      `INSERT INTO gc_jobs (id, object_key, provider_version, state, retry_at, attempts, created_at)
       VALUES (?, ?, ?, 'pending', ?, 0, ?)`,
    )
    .bind(crypto.randomUUID(), objectKey, providerVersion, nowMs, nowMs)
    .run();
}

function formatUpload(row) {
  return {
    id: row.id,
    state: row.state,
    expectedSha256: row.expected_sha256,
    expectedBytes: Number(row.expected_bytes),
    reservedBytes: Number(row.reserved_bytes),
    mediaId: row.media_id || null,
    artworkId: row.artwork_id || null,
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
  };
}

// ── Upload Lifecycle ──────────────────────────────────────────────────────────

export async function handleCreateUpload(request, env, actor, body) {
  const validated = validateCreateUploadPayload(body);
  if (!validated.ok) {
    if (validated.tooLarge) {
      return jsonError(ERROR_CODES.PAYLOAD_TOO_LARGE, validated.error, 413, { maxBytes: MAX_TRACK_BYTES });
    }
    return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  }

  const input = validated.value;
  const headerIdem = request.headers.get('idempotency-key')?.trim();
  const idempotencyKey = (headerIdem || input.idempotencyKey || crypto.randomUUID()).slice(0, 128);
  const nowMs = Date.now();

  // Idempotent lookup for same actor + key
  const existingReq = await env.DB.prepare(
    `SELECT * FROM uploads WHERE actor_id = ? AND idempotency_key = ?`,
  )
    .bind(actor.id, idempotencyKey)
    .first();
  if (existingReq) {
    const warnings = await findDuplicateWarnings(env.DB, input);
    return jsonOk({
      upload: formatUpload(existingReq),
      idempotentReplay: true,
      warnings,
    });
  }

  const warnings = await findDuplicateWarnings(env.DB, input);

  // Exact SHA-256 deduplication against active media blobs
  const existingMedia = await env.DB.prepare(
    `SELECT id, object_key, mime, codec, bytes FROM media WHERE sha256 = ? AND state = 'active'`,
  )
    .bind(input.sha256)
    .first();

  if (existingMedia) {
    const uploadId = crypto.randomUUID();
    const expiresAt = nowMs + UPLOAD_TTL_MS;
    await env.DB.prepare(
      `INSERT INTO uploads (
         id, actor_id, idempotency_key, expected_sha256, expected_bytes, reserved_bytes,
         object_key, state, expires_at, created_at, media_id, audio_mime, audio_codec
       ) VALUES (?, ?, ?, ?, ?, 0, ?, 'uploaded', ?, ?, ?, ?, ?)`,
    )
      .bind(
        uploadId,
        actor.id,
        idempotencyKey,
        input.sha256,
        input.bytes,
        existingMedia.object_key,
        expiresAt,
        nowMs,
        existingMedia.id,
        existingMedia.mime,
        existingMedia.codec,
      )
      .run();

    const row = await env.DB.prepare(`SELECT * FROM uploads WHERE id = ?`).bind(uploadId).first();
    return jsonOk(
      {
        upload: formatUpload(row),
        dedupReusedMedia: true,
        existingMediaId: existingMedia.id,
        warnings,
      },
      200,
    );
  }

  // Quota guard (fails closed on D1 error, stops at 90% storage or exhausted writes)
  const quota = await checkUploadQuota(env.DB, env, input.bytes, nowMs);
  if (!quota.allowed) {
    return jsonError(quota.code, quota.message, quota.status, quota.snapshot ? { storage: quota.snapshot.storage } : undefined);
  }

  const uploadId = crypto.randomUUID();
  const mediaId = crypto.randomUUID();
  const objectKey = mediaObjectKey(mediaId, audioExtFromMime(input.mime));
  const expiresAt = nowMs + UPLOAD_TTL_MS;

  await env.DB.prepare(
    `INSERT INTO uploads (
       id, actor_id, idempotency_key, expected_sha256, expected_bytes, reserved_bytes,
       object_key, state, expires_at, created_at, media_id, audio_mime, audio_codec
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?)`,
  )
    .bind(
      uploadId,
      actor.id,
      idempotencyKey,
      input.sha256,
      input.bytes,
      input.bytes,
      objectKey,
      expiresAt,
      nowMs,
      mediaId,
      input.mime,
      input.codec,
    )
    .run();

  const row = await env.DB.prepare(`SELECT * FROM uploads WHERE id = ?`).bind(uploadId).first();
  return jsonOk(
    {
      upload: formatUpload(row),
      dedupReusedMedia: false,
      quotaWarning: quota.snapshot?.storage?.warning || false,
      warnings,
    },
    201,
  );
}

async function loadOwnedUpload(db, uploadId, actor) {
  if (!isValidUuid(uploadId)) {
    return { error: jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid upload ID.', 400) };
  }
  const upload = await db.prepare(`SELECT * FROM uploads WHERE id = ?`).bind(uploadId).first();
  if (!upload) {
    return { error: jsonError(ERROR_CODES.NOT_FOUND, 'Upload not found.', 404) };
  }
  if (upload.actor_id !== actor.id && !actor.scopes.includes('admin')) {
    return { error: jsonError(ERROR_CODES.FORBIDDEN, 'Upload belongs to a different credential.', 403) };
  }
  if (upload.state === 'aborted') {
    return { error: jsonError(ERROR_CODES.GONE, 'Upload was aborted.', 410) };
  }
  if (upload.state === 'expired' || (upload.state !== 'committed' && Number(upload.expires_at) <= Date.now())) {
    return { error: jsonError(ERROR_CODES.GONE, 'Upload reservation expired.', 410) };
  }
  return { upload };
}

export async function handleUploadAudio(request, env, actor, uploadId) {
  const { upload, error } = await loadOwnedUpload(env.DB, uploadId, actor);
  if (error) return error;

  if (upload.state === 'committed') {
    return jsonError(ERROR_CODES.CONFLICT, 'Upload is already committed.', 409);
  }
  if (upload.state === 'uploaded') {
    return jsonOk({ upload: formatUpload(upload), alreadyUploaded: true });
  }

  const contentLength = Number.parseInt(request.headers.get('content-length') || '0', 10);
  if (contentLength > MAX_TRACK_BYTES) {
    return jsonError(ERROR_CODES.PAYLOAD_TOO_LARGE, `Audio exceeds 25 MiB limit.`, 413);
  }

  const storage = createStorageAdapter(env);
  if (!storage.configured) {
    return jsonError(ERROR_CODES.STORAGE_NOT_CONFIGURED, 'Storage backend is not configured.', 503);
  }

  const payload = await request.arrayBuffer();
  if (payload.byteLength > MAX_TRACK_BYTES) {
    return jsonError(ERROR_CODES.PAYLOAD_TOO_LARGE, 'Audio exceeds 25 MiB limit.', 413);
  }
  if (payload.byteLength !== Number(upload.expected_bytes)) {
    return jsonError(
      ERROR_CODES.UNPROCESSABLE,
      `Byte size mismatch (expected ${upload.expected_bytes}, received ${payload.byteLength}).`,
      422,
    );
  }

  const actualSha256 = await sha256Hex(payload);
  if (actualSha256 !== upload.expected_sha256) {
    return jsonError(
      ERROR_CODES.UNPROCESSABLE,
      `SHA-256 checksum mismatch (expected ${upload.expected_sha256}, got ${actualSha256}).`,
      422,
    );
  }

  const putRes = await storage.put(upload.object_key, payload, {
    contentType: upload.audio_mime || 'audio/mp4',
    sha256: actualSha256,
    contentLength: payload.byteLength,
  });
  if (!putRes.ok) {
    return jsonError(ERROR_CODES.INTERNAL_ERROR, `Storage upload failed (HTTP ${putRes.status}).`, 502);
  }

  await env.DB.prepare(
    `UPDATE uploads SET state = 'uploaded', provider_version = ? WHERE id = ? AND state = 'reserved'`,
  )
    .bind(putRes.providerVersion || null, upload.id)
    .run();

  try {
    await recordUsage(env.DB, 'write_ops', 1);
  } catch {
    // Non-blocking after object PUT succeeded
  }

  const updated = await env.DB.prepare(`SELECT * FROM uploads WHERE id = ?`).bind(upload.id).first();
  return jsonOk({ upload: formatUpload(updated), sha256: actualSha256, bytes: payload.byteLength });
}

export async function handleUploadArtwork(request, env, actor, uploadId) {
  const { upload, error } = await loadOwnedUpload(env.DB, uploadId, actor);
  if (error) return error;

  if (upload.state === 'committed') {
    return jsonError(ERROR_CODES.CONFLICT, 'Upload is already committed.', 409);
  }

  const ct = (request.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('image/webp')) {
    return jsonError(ERROR_CODES.UNSUPPORTED_MEDIA_TYPE, 'Artwork must be image/webp.', 415);
  }

  const payload = await request.arrayBuffer();
  if (payload.byteLength === 0 || payload.byteLength > MAX_ARTWORK_BYTES) {
    return jsonError(
      ERROR_CODES.PAYLOAD_TOO_LARGE,
      `Artwork must be between 1 byte and ${MAX_ARTWORK_BYTES} bytes.`,
      payload.byteLength > MAX_ARTWORK_BYTES ? 413 : 422,
    );
  }
  if (!isValidWebpHeader(payload)) {
    return jsonError(ERROR_CODES.UNPROCESSABLE, 'Invalid WebP file header.', 422);
  }

  const artSha = await sha256Hex(payload);
  const existingArt = await env.DB.prepare(`SELECT id, object_key, bytes, mime FROM artwork WHERE sha256 = ?`)
    .bind(artSha)
    .first();

  if (existingArt) {
    await env.DB.prepare(
      `UPDATE uploads
       SET artwork_id = ?, artwork_sha256 = ?, artwork_object_key = ?, artwork_bytes = ?, artwork_mime = ?
       WHERE id = ?`,
    )
      .bind(existingArt.id, artSha, existingArt.object_key, existingArt.bytes, existingArt.mime, upload.id)
      .run();
    return jsonOk({ artworkId: existingArt.id, sha256: artSha, bytes: Number(existingArt.bytes), dedupReusedArtwork: true });
  }

  const storage = createStorageAdapter(env);
  if (!storage.configured) {
    return jsonError(ERROR_CODES.STORAGE_NOT_CONFIGURED, 'Storage backend is not configured.', 503);
  }

  const artworkId = crypto.randomUUID();
  const objectKey = artworkObjectKey(artworkId);
  const putRes = await storage.put(objectKey, payload, {
    contentType: 'image/webp',
    sha256: artSha,
    contentLength: payload.byteLength,
  });
  if (!putRes.ok) {
    return jsonError(ERROR_CODES.INTERNAL_ERROR, `Artwork upload failed (HTTP ${putRes.status}).`, 502);
  }

  await env.DB.prepare(
    `UPDATE uploads
     SET artwork_id = ?, artwork_sha256 = ?, artwork_object_key = ?, artwork_bytes = ?, artwork_mime = 'image/webp'
     WHERE id = ?`,
  )
    .bind(artworkId, artSha, objectKey, payload.byteLength, upload.id)
    .run();

  try {
    await recordUsage(env.DB, 'write_ops', 1);
  } catch {
    // Non-blocking
  }

  return jsonOk({ artworkId, sha256: artSha, bytes: payload.byteLength, dedupReusedArtwork: false });
}

export async function handleCommitUpload(request, env, actor, uploadId, body) {
  const { upload, error } = await loadOwnedUpload(env.DB, uploadId, actor);
  if (error) return error;

  const validated = validateCommitUploadPayload(body);
  if (!validated.ok) {
    return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  }
  const meta = validated.value;

  if (meta.playlistId && !actor.scopes.includes('admin') && !actor.scopes.includes('playlists:write')) {
    return jsonError(ERROR_CODES.FORBIDDEN, 'Missing required scope: playlists:write', 403);
  }

  // Idempotent replay check via mutations table
  const idemKey = request.headers.get('idempotency-key')?.trim() || `commit:${upload.id}`;
  const reqHash = await sha256Hex(JSON.stringify(meta));
  const prior = await env.DB.prepare(
    `SELECT request_hash, result_json FROM mutations WHERE actor_id = ? AND mutation_id = ?`,
  )
    .bind(actor.id, idemKey)
    .first();
  if (prior) {
    if (prior.request_hash !== reqHash) {
      return jsonError(ERROR_CODES.CONFLICT, 'Idempotency-Key reused with a different payload.', 409);
    }
    return jsonOk(JSON.parse(prior.result_json), 200);
  }

  if (upload.state !== 'uploaded') {
    return jsonError(ERROR_CODES.CONFLICT, `Cannot commit upload in state "${upload.state}". Upload audio first.`, 409);
  }

  const nowMs = Date.now();

  // Check if media already exists (exact SHA-256 reuse)
  const existingMedia = await env.DB.prepare(
    `SELECT * FROM media WHERE sha256 = ? AND state = 'active'`,
  )
    .bind(upload.expected_sha256)
    .first();
  const dedupReusedMedia = Boolean(existingMedia);
  const mediaId = existingMedia ? existingMedia.id : upload.media_id || crypto.randomUUID();

  // Check if artwork already exists
  let artworkId = null;
  let needsArtworkInsert = false;
  if (upload.artwork_id && upload.artwork_sha256) {
    const existingArt = await env.DB.prepare(`SELECT id FROM artwork WHERE sha256 = ?`)
      .bind(upload.artwork_sha256)
      .first();
    if (existingArt) {
      artworkId = existingArt.id;
    } else {
      artworkId = upload.artwork_id;
      needsArtworkInsert = true;
    }
  }

  // Optional playlist existence check & fractional sort_key
  let playlistItem = null;
  let nextSortKey = null;
  if (meta.playlistId) {
    const pl = await env.DB.prepare(`SELECT id FROM playlists WHERE id = ? AND deleted_at IS NULL`)
      .bind(meta.playlistId)
      .first();
    if (!pl) return jsonError(ERROR_CODES.NOT_FOUND, 'Target playlist not found.', 404);
    const maxRow = await env.DB.prepare(
      `SELECT COALESCE(MAX(sort_key), 0) AS max_key FROM playlist_items WHERE playlist_id = ? AND deleted_at IS NULL`,
    )
      .bind(meta.playlistId)
      .first();
    nextSortKey = (Number(maxRow?.max_key) || 0) + 1000;
  }

  const trackId = crypto.randomUUID();
  const stmts = [];

  if (!dedupReusedMedia) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO media (id, sha256, object_key, provider_version, mime, codec, bytes, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      ).bind(
        mediaId,
        upload.expected_sha256,
        upload.object_key,
        upload.provider_version || null,
        upload.audio_mime || 'audio/mp4',
        upload.audio_codec || 'aac',
        Number(upload.expected_bytes),
        nowMs,
      ),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
         VALUES ('media', ?, 1, 'upsert', ?)`,
      ).bind(mediaId, nowMs),
    );
  }

  if (needsArtworkInsert) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO artwork (id, sha256, object_key, mime, bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(
        artworkId,
        upload.artwork_sha256,
        upload.artwork_object_key,
        upload.artwork_mime || 'image/webp',
        Number(upload.artwork_bytes),
        nowMs,
      ),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
         VALUES ('artwork', ?, 1, 'upsert', ?)`,
      ).bind(artworkId, nowMs),
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO tracks (
         id, media_id, title, artist, album, album_artist, duration_ms, artwork_id,
         genre, year, bpm, energy, mood_json, loudness_lufs, true_peak_db,
         source_provider, source_id, source_url, revision, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).bind(
      trackId,
      mediaId,
      meta.title,
      meta.artist,
      meta.album,
      meta.albumArtist,
      meta.durationMs,
      artworkId,
      meta.genre,
      meta.year,
      meta.bpm,
      meta.energy,
      meta.moods ? JSON.stringify(meta.moods) : null,
      meta.loudnessLufs,
      meta.truePeakDb,
      meta.sourceProvider,
      meta.sourceId,
      meta.sourceUrl,
      nowMs,
      nowMs,
    ),
  );
  stmts.push(
    env.DB.prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       VALUES ('track', ?, 1, 'upsert', ?)`,
    ).bind(trackId, nowMs),
  );

  if (meta.playlistId) {
    const itemId = crypto.randomUUID();
    playlistItem = { id: itemId, playlistId: meta.playlistId, trackId, sortKey: nextSortKey, revision: 1, addedAt: nowMs };
    stmts.push(
      env.DB.prepare(
        `INSERT INTO playlist_items (id, playlist_id, track_id, sort_key, revision, added_at)
         VALUES (?, ?, ?, ?, 1, ?)`,
      ).bind(itemId, meta.playlistId, trackId, nextSortKey, nowMs),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
         VALUES ('playlist_item', ?, 1, 'upsert', ?)`,
      ).bind(itemId, nowMs),
    );
  }

  stmts.push(
    env.DB.prepare(`UPDATE uploads SET state = 'committed', reserved_bytes = 0 WHERE id = ? AND state = 'uploaded'`).bind(
      upload.id,
    ),
  );

  const resultPayload = {
    track: {
      id: trackId,
      mediaId,
      artworkId,
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      albumArtist: meta.albumArtist,
      durationMs: meta.durationMs,
      genre: meta.genre,
      year: meta.year,
      bpm: meta.bpm,
      energy: meta.energy,
      moods: meta.moods,
      loudnessLufs: meta.loudnessLufs,
      truePeakDb: meta.truePeakDb,
      sourceProvider: meta.sourceProvider,
      sourceId: meta.sourceId,
      sourceUrl: meta.sourceUrl,
      revision: 1,
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    dedupReusedMedia,
    playlistItem,
  };

  stmts.push(
    env.DB.prepare(
      `INSERT INTO mutations (actor_id, mutation_id, request_hash, result_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(actor.id, idemKey, reqHash, JSON.stringify(resultPayload), nowMs),
  );

  await env.DB.batch(stmts);
  return jsonOk(resultPayload, 201);
}

export async function handleAbortUpload(env, actor, uploadId) {
  if (!isValidUuid(uploadId)) {
    return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid upload ID.', 400);
  }
  const upload = await env.DB.prepare(`SELECT * FROM uploads WHERE id = ?`).bind(uploadId).first();
  if (!upload) return jsonError(ERROR_CODES.NOT_FOUND, 'Upload not found.', 404);
  if (upload.actor_id !== actor.id && !actor.scopes.includes('admin')) {
    return jsonError(ERROR_CODES.FORBIDDEN, 'Upload belongs to a different credential.', 403);
  }
  if (upload.state === 'committed') {
    return jsonError(ERROR_CODES.CONFLICT, 'Cannot abort a committed upload.', 409);
  }
  if (upload.state === 'aborted') {
    return jsonOk({ ok: true, id: uploadId, state: 'aborted' });
  }

  const nowMs = Date.now();
  await env.DB.prepare(`UPDATE uploads SET state = 'aborted', reserved_bytes = 0 WHERE id = ?`)
    .bind(uploadId)
    .run();

  if (upload.state === 'uploaded' && !(await isObjectReferenced(env.DB, upload.object_key, uploadId))) {
    await enqueueGc(env.DB, upload.object_key, upload.provider_version || null, nowMs);
  }
  if (upload.artwork_object_key && !(await isObjectReferenced(env.DB, upload.artwork_object_key, uploadId))) {
    await enqueueGc(env.DB, upload.artwork_object_key, null, nowMs);
  }

  return jsonOk({ ok: true, id: uploadId, state: 'aborted' });
}

// ── Tracks & Playlists CRUD ───────────────────────────────────────────────────

export async function handleGetTrack(env, trackId) {
  if (!isValidUuid(trackId)) return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid track ID.', 400);
  const row = await env.DB.prepare(
    `SELECT t.*, m.bytes AS media_bytes, m.mime AS media_mime, m.codec AS media_codec, m.sha256 AS media_sha256
     FROM tracks t
     JOIN media m ON m.id = t.media_id
     WHERE t.id = ? AND t.deleted_at IS NULL`,
  )
    .bind(trackId)
    .first();
  if (!row) return jsonError(ERROR_CODES.NOT_FOUND, 'Track not found.', 404);
  return jsonOk({ track: row });
}

export async function handlePatchTrack(env, trackId, body) {
  if (!isValidUuid(trackId)) return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid track ID.', 400);
  const validated = validateTrackPatchPayload(body);
  if (!validated.ok) return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);
  const { baseRevision, patch } = validated.value;

  const existing = await env.DB.prepare(`SELECT id, revision, deleted_at FROM tracks WHERE id = ?`)
    .bind(trackId)
    .first();
  if (!existing || existing.deleted_at !== null) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Track not found.', 404);
  }
  if (Number(existing.revision) !== baseRevision) {
    return jsonError(ERROR_CODES.CONFLICT, 'Stale track revision.', 409, {
      currentRevision: Number(existing.revision),
    });
  }

  const colMap = {
    title: 'title',
    artist: 'artist',
    album: 'album',
    albumArtist: 'album_artist',
    genre: 'genre',
    year: 'year',
    bpm: 'bpm',
    energy: 'energy',
    moods: 'mood_json',
  };
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(patch)) {
    sets.push(`${colMap[k]} = ?`);
    vals.push(k === 'moods' && v !== null ? JSON.stringify(v) : v);
  }
  const nowMs = Date.now();
  const nextRevision = baseRevision + 1;
  sets.push('revision = ?', 'updated_at = ?');
  vals.push(nextRevision, nowMs, trackId, baseRevision);

  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE tracks SET ${sets.join(', ')} WHERE id = ? AND revision = ? AND deleted_at IS NULL`).bind(...vals),
    env.DB.prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       SELECT 'track', ?, ?, 'upsert', ?
       WHERE EXISTS (SELECT 1 FROM tracks WHERE id = ? AND revision = ?)`,
    ).bind(trackId, nextRevision, nowMs, trackId, nextRevision),
  ]);

  if (!upd?.meta?.changes) {
    return jsonError(ERROR_CODES.CONFLICT, 'Concurrent modification detected.', 409);
  }
  const updated = await env.DB.prepare(`SELECT * FROM tracks WHERE id = ?`).bind(trackId).first();
  return jsonOk({ track: updated });
}

export async function handleUpdateTrackArtwork(request, env, trackId) {
  if (!isValidUuid(trackId)) return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid track ID.', 400);

  const existing = await env.DB.prepare(`SELECT id, revision, deleted_at FROM tracks WHERE id = ?`)
    .bind(trackId)
    .first();
  if (!existing || existing.deleted_at !== null) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Track not found.', 404);
  }

  const ct = (request.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
  if (ct !== 'image/webp') {
    return jsonError(ERROR_CODES.UNSUPPORTED_MEDIA_TYPE, 'Artwork must be image/webp.', 415);
  }

  const contentLength = Number.parseInt(request.headers.get('content-length') || '0', 10);
  if (contentLength > MAX_ARTWORK_BYTES) {
    return jsonError(
      ERROR_CODES.PAYLOAD_TOO_LARGE,
      `Artwork must be at most ${MAX_ARTWORK_BYTES} bytes.`,
      413,
    );
  }

  const payload = await request.arrayBuffer();
  if (payload.byteLength === 0) {
    return jsonError(ERROR_CODES.UNPROCESSABLE, 'Artwork body cannot be empty.', 422);
  }
  if (payload.byteLength > MAX_ARTWORK_BYTES) {
    return jsonError(
      ERROR_CODES.PAYLOAD_TOO_LARGE,
      `Artwork must be at most ${MAX_ARTWORK_BYTES} bytes.`,
      413,
    );
  }
  if (!isValidWebpHeader(payload)) {
    return jsonError(ERROR_CODES.UNPROCESSABLE, 'Invalid WebP file header.', 422);
  }

  const artSha = await sha256Hex(payload);
  let existingArt = await env.DB.prepare(`SELECT id, object_key, bytes, mime FROM artwork WHERE sha256 = ?`)
    .bind(artSha)
    .first();

  const nowMs = Date.now();
  const baseRevision = Number(existing.revision);
  const nextRevision = baseRevision + 1;
  let artworkId;
  let newObjectKey = null;
  let dedupReusedArtwork = false;
  let insertedArtwork = false;

  if (existingArt) {
    artworkId = existingArt.id;
    dedupReusedArtwork = true;
  } else {
    const storage = createStorageAdapter(env);
    if (!storage.configured) {
      return jsonError(ERROR_CODES.STORAGE_NOT_CONFIGURED, 'Storage backend is not configured.', 503);
    }
    artworkId = crypto.randomUUID();
    newObjectKey = artworkObjectKey(artworkId);
    const putRes = await storage.put(newObjectKey, payload, {
      contentType: 'image/webp',
      sha256: artSha,
      contentLength: payload.byteLength,
    });
    if (!putRes.ok) {
      return jsonError(ERROR_CODES.INTERNAL_ERROR, `Artwork upload failed (HTTP ${putRes.status}).`, 502);
    }
    try {
      await recordUsage(env.DB, 'write_ops', 1);
    } catch {
      // Non-blocking after storage PUT succeeded
    }
    try {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO artwork (id, sha256, object_key, mime, bytes, created_at)
           VALUES (?, ?, ?, 'image/webp', ?, ?)`,
        ).bind(artworkId, artSha, newObjectKey, payload.byteLength, nowMs),
        env.DB.prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           VALUES ('artwork', ?, 1, 'upsert', ?)`,
        ).bind(artworkId, nowMs),
      ]);
      insertedArtwork = true;
    } catch {
      // Concurrent upload of identical artwork won the UNIQUE(sha256) race; reuse it and GC the loser.
      existingArt = await env.DB.prepare(`SELECT id, object_key, bytes, mime FROM artwork WHERE sha256 = ?`)
        .bind(artSha)
        .first();
      if (!existingArt) {
        await enqueueGc(env.DB, newObjectKey, null, nowMs).catch(() => {});
        throw new Error('Failed to persist artwork record.');
      }
      await enqueueGc(env.DB, newObjectKey, null, nowMs).catch(() => {});
      artworkId = existingArt.id;
      newObjectKey = null;
      dedupReusedArtwork = true;
    }
  }

  let upd;
  try {
    [upd] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE tracks SET artwork_id = ?, revision = ?, updated_at = ? WHERE id = ? AND revision = ? AND deleted_at IS NULL`,
      ).bind(artworkId, nextRevision, nowMs, trackId, baseRevision),
      env.DB.prepare(
        `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
         SELECT 'track', ?, ?, 'upsert', ?
         WHERE EXISTS (SELECT 1 FROM tracks WHERE id = ? AND revision = ? AND deleted_at IS NULL)`,
      ).bind(trackId, nextRevision, nowMs, trackId, nextRevision),
    ]);
  } catch (err) {
    if (newObjectKey && !insertedArtwork) {
      await enqueueGc(env.DB, newObjectKey, null, nowMs).catch(() => {});
    }
    throw err;
  }

  if (!upd?.meta?.changes) {
    const latest = await env.DB.prepare(`SELECT id, revision, deleted_at FROM tracks WHERE id = ?`)
      .bind(trackId)
      .first();
    if (!latest || latest.deleted_at !== null) {
      return jsonError(ERROR_CODES.NOT_FOUND, 'Track not found.', 404);
    }
    return jsonError(ERROR_CODES.CONFLICT, 'Concurrent modification detected.', 409, {
      currentRevision: Number(latest.revision),
    });
  }

  const updated = await env.DB.prepare(`SELECT * FROM tracks WHERE id = ?`).bind(trackId).first();
  return jsonOk({ track: updated, artworkId, sha256: artSha, bytes: payload.byteLength, dedupReusedArtwork });
}

export async function handleDeleteTrack(env, trackId) {
  if (!isValidUuid(trackId)) return jsonError(ERROR_CODES.BAD_REQUEST, 'Invalid track ID.', 400);
  const existing = await env.DB.prepare(
    `SELECT id, media_id, artwork_id, revision, deleted_at FROM tracks WHERE id = ?`,
  )
    .bind(trackId)
    .first();
  if (!existing || existing.deleted_at !== null) {
    return jsonError(ERROR_CODES.NOT_FOUND, 'Track not found.', 404);
  }

  const nowMs = Date.now();
  const nextRevision = Number(existing.revision) + 1;

  const affectedItemsRes = await env.DB.prepare(
    `SELECT id, revision FROM playlist_items WHERE track_id = ? AND deleted_at IS NULL`,
  )
    .bind(trackId)
    .all();
  const affectedItems = affectedItemsRes?.results || [];

  const stmts = [
    env.DB.prepare(`UPDATE tracks SET deleted_at = ?, updated_at = ?, revision = ? WHERE id = ? AND deleted_at IS NULL`).bind(
      nowMs,
      nowMs,
      nextRevision,
      trackId,
    ),
    env.DB.prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       VALUES ('track', ?, ?, 'delete', ?)`,
    ).bind(trackId, nextRevision, nowMs),
  ];

  for (const item of affectedItems) {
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

  // If no other active track references this immutable media blob, mark deleting & enqueue GC
  let gcQueued = false;
  const remaining = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM tracks WHERE media_id = ? AND deleted_at IS NULL`,
  )
    .bind(existing.media_id)
    .first();
  if (Number(remaining?.cnt) === 0) {
    const mediaRow = await env.DB.prepare(`SELECT object_key, provider_version FROM media WHERE id = ?`)
      .bind(existing.media_id)
      .first();
    if (mediaRow) {
      await env.DB.prepare(`UPDATE media SET state = 'deleting', deleted_at = ? WHERE id = ? AND state = 'active'`)
        .bind(nowMs, existing.media_id)
        .run();
      await enqueueGc(env.DB, mediaRow.object_key, mediaRow.provider_version || null, nowMs);
      gcQueued = true;
    }
  }

  return jsonOk({ ok: true, id: trackId, deletedAt: nowMs, gcQueued });
}

export async function handleListPlaylists(env) {
  const res = await env.DB.prepare(
    `SELECT * FROM playlists WHERE deleted_at IS NULL ORDER BY name ASC, id ASC`,
  ).all();
  return jsonOk({ playlists: res?.results || [] });
}

export async function handleCreatePlaylist(env, body) {
  const validated = validateCreatePlaylistPayload(body);
  if (!validated.ok) return jsonError(ERROR_CODES.BAD_REQUEST, validated.error, 400);

  const id = crypto.randomUUID();
  const nowMs = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO playlists (id, name, description, revision, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).bind(id, validated.value.name, validated.value.description, nowMs, nowMs),
    env.DB.prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       VALUES ('playlist', ?, 1, 'upsert', ?)`,
    ).bind(id, nowMs),
  ]);

  return jsonOk(
    {
      playlist: {
        id,
        name: validated.value.name,
        description: validated.value.description,
        revision: 1,
        createdAt: nowMs,
        updatedAt: nowMs,
      },
    },
    201,
  );
}

// ── Garbage Collection ────────────────────────────────────────────────────────

/**
 * Expires stale upload reservations and deletes unreferenced objects queued in `gc_jobs`.
 */
export async function runGarbageCollection(env, { nowMs = Date.now(), limit = 25 } = {}) {
  const storage = createStorageAdapter(env);
  if (!storage.configured) {
    return { ok: false, error: 'STORAGE_NOT_CONFIGURED' };
  }

  // 1. Expire stale uploads
  const expiredRes = await env.DB.prepare(
    `SELECT * FROM uploads WHERE state IN ('reserved', 'uploaded') AND expires_at <= ? LIMIT ?`,
  )
    .bind(nowMs, limit)
    .all();

  let expiredCount = 0;
  for (const up of expiredRes?.results || []) {
    await env.DB.prepare(`UPDATE uploads SET state = 'expired', reserved_bytes = 0 WHERE id = ?`)
      .bind(up.id)
      .run();
    if (up.state === 'uploaded' && !(await isObjectReferenced(env.DB, up.object_key, up.id))) {
      await enqueueGc(env.DB, up.object_key, up.provider_version || null, nowMs);
    }
    if (up.artwork_object_key && !(await isObjectReferenced(env.DB, up.artwork_object_key, up.id))) {
      await enqueueGc(env.DB, up.artwork_object_key, null, nowMs);
    }
    expiredCount += 1;
  }

  // 2. Process pending GC jobs
  const jobsRes = await env.DB.prepare(
    `SELECT * FROM gc_jobs WHERE state IN ('pending', 'failed') AND attempts < ? AND retry_at <= ? ORDER BY retry_at ASC LIMIT ?`,
  )
    .bind(MAX_GC_ATTEMPTS, nowMs, limit)
    .all();

  let deletedObjects = 0;
  let skippedReferenced = 0;
  let failedJobs = 0;

  for (const job of jobsRes?.results || []) {
    if (await isObjectReferenced(env.DB, job.object_key)) {
      await env.DB.prepare(`UPDATE gc_jobs SET state = 'done', last_error = 'skipped:still-referenced' WHERE id = ?`)
        .bind(job.id)
        .run();
      skippedReferenced += 1;
      continue;
    }

    try {
      const del = await storage.delete(job.object_key);
      if (!del.ok) throw new Error(`HTTP ${del.status}`);
      await env.DB.batch([
        env.DB.prepare(`UPDATE gc_jobs SET state = 'done', attempts = attempts + 1 WHERE id = ?`).bind(job.id),
        env.DB.prepare(`UPDATE media SET state = 'deleted', deleted_at = COALESCE(deleted_at, ?) WHERE object_key = ? AND state = 'deleting'`).bind(
          nowMs,
          job.object_key,
        ),
      ]);
      deletedObjects += 1;
    } catch (err) {
      const nextAttempts = Number(job.attempts) + 1;
      const backoffMs = Math.min(24 * 60 * 60 * 1000, 60_000 * 2 ** nextAttempts);
      await env.DB.prepare(
        `UPDATE gc_jobs SET state = 'failed', attempts = ?, retry_at = ?, last_error = ? WHERE id = ?`,
      )
        .bind(nextAttempts, nowMs + backoffMs, String(err.message || err).slice(0, 200), job.id)
        .run();
      failedJobs += 1;
    }
  }

  // 3. Delete expired device-code pairing rows
  const pairingsDel = await env.DB.prepare(`DELETE FROM pairings WHERE expires_at <= ?`)
    .bind(nowMs)
    .run();
  const prunedPairings = Number(pairingsDel?.meta?.changes) || 0;

  // 4. Prune >90-day sync changes & mutation idempotency receipts, advancing min_sync_cursor atomically
  const cutoffMs = nowMs - TOMBSTONE_RETENTION_MS;
  const floorRow = await env.DB.prepare(`SELECT value_json FROM settings WHERE key = 'min_sync_cursor'`).first();
  let minSyncCursor = 0;
  if (floorRow?.value_json) {
    try {
      const parsed = Number(JSON.parse(floorRow.value_json));
      if (Number.isInteger(parsed) && parsed >= 0) minSyncCursor = parsed;
    } catch {
      minSyncCursor = 0;
    }
  }

  const pruneHead = await env.DB.prepare(`SELECT MAX(seq) AS max_seq FROM changes WHERE changed_at < ?`)
    .bind(cutoffMs)
    .first();
  const maxPrunedSeq = Number(pruneHead?.max_seq) || 0;
  let prunedChanges = 0;

  if (maxPrunedSeq > 0) {
    const nextFloor = Math.max(minSyncCursor, maxPrunedSeq + 1);
    const [delChangesRes] = await env.DB.batch([
      env.DB.prepare(`DELETE FROM changes WHERE changed_at < ? AND seq <= ?`).bind(cutoffMs, maxPrunedSeq),
      env.DB.prepare(
        `INSERT INTO settings (key, value_json) VALUES ('min_sync_cursor', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
         WHERE CAST(settings.value_json AS INTEGER) < CAST(excluded.value_json AS INTEGER)`,
      ).bind(JSON.stringify(nextFloor)),
    ]);
    prunedChanges = Number(delChangesRes?.meta?.changes) || 0;
    minSyncCursor = nextFloor;
  }

  const mutDel = await env.DB.prepare(`DELETE FROM mutations WHERE created_at < ?`)
    .bind(cutoffMs)
    .run();
  const prunedMutations = Number(mutDel?.meta?.changes) || 0;

  return {
    ok: true,
    expiredUploads: expiredCount,
    deletedObjects,
    skippedReferenced,
    failedJobs,
    prunedPairings,
    prunedChanges,
    prunedMutations,
    minSyncCursor,
  };
}
