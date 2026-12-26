/**
 * @localify/sync — Offline-first sync engine, optimistic outbox, dependency ordering,
 * cursor expiry rebase (HTTP 410), conflict preservation & offline search.
 * Zero external dependencies, pure ESM (runs in browsers and Node.js).
 */

export const SYNC_STATES = Object.freeze({
  IDLE: 'IDLE',
  SYNCING: 'SYNCING',
  SYNCED: 'SYNCED',
  OFFLINE: 'OFFLINE',
  CONFLICT: 'CONFLICT',
  ERROR: 'ERROR',
});

const MAX_BATCH = 50;
const SORT_KEY_STEP = 1000;

/**
 * Self-contained fractional sort_key helper (matches @localify/contracts).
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
    const nudge = Math.max(1e-6, Math.abs(p) * 1e-9);
    return p + nudge;
  }

  const lo = Math.min(p, n);
  const hi = Math.max(p, n);
  const mid = lo + (hi - lo) / 2;
  if (mid > lo && mid < hi) return mid;
  const fallback = Math.max(Number.EPSILON * Math.max(1, Math.abs(lo)), 1e-12);
  return lo + fallback;
}

const TRACK_FIELD_MAP = Object.freeze({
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

const PLAYLIST_FIELD_MAP = Object.freeze({
  name: 'name',
  description: 'description',
});

function parseMoodList(track) {
  if (Array.isArray(track?.moods)) return track.moods;
  if (typeof track?.mood_json === 'string' && track.mood_json.trim()) {
    try {
      const parsed = JSON.parse(track.mood_json);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeVal(field, value) {
  if (value === undefined) return null;
  if (field === 'moods') {
    if (value === null) return null;
    if (Array.isArray(value)) return JSON.stringify(value);
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? JSON.stringify(parsed) : value;
      } catch {
        return value;
      }
    }
  }
  return value;
}

function valuesEqual(field, a, b) {
  return normalizeVal(field, a) === normalizeVal(field, b);
}

function readEntityField(entityType, entity, field) {
  if (!entity) return null;
  if (entityType === 'track') {
    if (field === 'moods') return parseMoodList(entity);
    return entity[TRACK_FIELD_MAP[field]] ?? null;
  }
  if (entityType === 'playlist') {
    return entity[PLAYLIST_FIELD_MAP[field]] ?? null;
  }
  return null;
}

function applyPatchToEntity(entityType, entity, patch) {
  const next = { ...entity };
  const map = entityType === 'track' ? TRACK_FIELD_MAP : PLAYLIST_FIELD_MAP;
  for (const [k, v] of Object.entries(patch || {})) {
    const col = map[k];
    if (!col) continue;
    next[col] = k === 'moods' ? (Array.isArray(v) ? JSON.stringify(v) : null) : v;
  }
  return next;
}

function getDependencyRank(type) {
  switch (type) {
    case 'playlist.create':
      return 1;
    case 'playlist_item.add':
      return 2;
    case 'playlist_item.move':
      return 3;
    case 'playlist.patch':
    case 'track.patch':
      return 4;
    case 'playlist_item.remove':
      return 5;
    case 'playlist.delete':
    case 'track.delete':
      return 6;
    default:
      return 10;
  }
}

/**
 * Orders outbox mutations safely so parent creates always precede child adds,
 * which precede moves/removes, while preserving local creation order within each rank.
 */
function sortOutboxByDependency(entries) {
  return [...entries].sort((a, b) => {
    const ra = getDependencyRank(a.type);
    const rb = getDependencyRank(b.type);
    if (ra !== rb) return ra - rb;
    return (Number(a.seq) || 0) - (Number(b.seq) || 0);
  });
}

function sortBySortKeyAndId(a, b) {
  const ak = Number(a?.sort_key ?? 0);
  const bk = Number(b?.sort_key ?? 0);
  if (ak !== bk) return ak - bk;
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

export function createSyncEngine({
  store,
  fetchFn = globalThis.fetch?.bind(globalThis),
  baseUrl = '',
  getAuthHeaders = () => ({}),
  onChange = () => {},
  isOnline = () => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true),
  randomUuid = () => crypto.randomUUID(),
  now = () => Date.now(),
} = {}) {
  if (!store) throw new TypeError('createSyncEngine requires a store adapter.');

  let state = SYNC_STATES.IDLE;
  let lastError = null;
  let lastSyncedAt = null;
  let cursor = null;
  let libraryId = null;
  let outboxCount = 0;
  let conflictCount = 0;
  let inFlightSync = null;
  let seqCounter = 0;

  async function initMeta() {
    const [c, libId, synced, outbox, conflicts] = await Promise.all([
      store.getMeta('cursor'),
      store.getMeta('libraryId'),
      store.getMeta('lastSyncedAt'),
      store.getOutbox(),
      store.getConflicts(),
    ]);
    cursor = c !== null && c !== undefined ? Number(c) : null;
    libraryId = libId || null;
    lastSyncedAt = synced ? Number(synced) : null;
    outboxCount = outbox.length;
    conflictCount = conflicts.length;
    seqCounter = outbox.reduce((max, e) => Math.max(max, Number(e.seq) || 0), seqCounter);
    if (conflictCount > 0 && state === SYNC_STATES.IDLE) state = SYNC_STATES.CONFLICT;
  }

  function snapshot() {
    return {
      state,
      cursor,
      libraryId,
      lastSyncedAt,
      lastError,
      outboxCount,
      conflictCount,
      online: Boolean(isOnline()),
    };
  }

  function emit() {
    onChange(snapshot());
  }

  async function refreshCounts() {
    const [outbox, conflicts] = await Promise.all([store.getOutbox(), store.getConflicts()]);
    outboxCount = outbox.length;
    conflictCount = conflicts.length;
    return { outbox, conflicts };
  }

  async function nextSeq() {
    seqCounter = Math.max(seqCounter + 1, now());
    return seqCounter;
  }

  async function requestJson(path, opts = {}) {
    const headers = new Headers(getAuthHeaders(opts) || {});
    const method = (opts.method || 'GET').toUpperCase();
    if (opts.body !== undefined) {
      headers.set('content-type', 'application/json');
    }
    const url = `${baseUrl}${path}`;
    const res = await fetchFn(url, {
      method,
      headers,
      credentials: 'same-origin',
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  /**
   * Fetches paginated `/api/v1/library` snapshot and replaces the replica atomically.
   * Does NOT delete `outbox` or `conflicts`.
   */
  async function fetchFullSnapshot() {
    const allTracks = [];
    const allPlaylists = [];
    const allItems = [];
    let offset = 0;
    const limit = 200;
    let snapCursor = 0;
    let snapLibId = libraryId;

    while (true) {
      const res = await requestJson(`/api/v1/library?limit=${limit}&offset=${offset}`);
      if (!res.ok) {
        const err = new Error(res.data?.error?.message || `Snapshot fetch failed (HTTP ${res.status})`);
        err.status = res.status;
        throw err;
      }
      snapLibId = res.data.libraryId || snapLibId;
      snapCursor = Number(res.data.cursor ?? snapCursor);
      if (Array.isArray(res.data.tracks)) allTracks.push(...res.data.tracks);
      if (Array.isArray(res.data.playlists)) allPlaylists.push(...res.data.playlists);
      if (Array.isArray(res.data.playlistItems)) allItems.push(...res.data.playlistItems);
      if (!res.data.hasMore) break;
      offset += limit;
    }

    const syncedAt = now();
    await store.replaceSnapshot({
      libraryId: snapLibId,
      cursor: snapCursor,
      tracks: allTracks,
      playlists: allPlaylists,
      playlistItems: allItems,
      syncedAt,
    });
    libraryId = snapLibId;
    cursor = snapCursor;
    lastSyncedAt = syncedAt;
    return { libraryId, cursor, tracks: allTracks.length, playlists: allPlaylists.length, playlistItems: allItems.length };
  }

  /**
   * Rebases pending outbox entries against the freshly loaded replica snapshot
   * (used after HTTP 410 cursor expiry so unsynced local edits are preserved cleanly).
   */
  async function rebaseOutbox() {
    const outbox = await store.getOutbox();
    let rebased = 0;
    let dropped = 0;
    let conflicted = 0;

    for (const entry of outbox) {
      if (entry.type === 'playlist.create') {
        const existing = await store.getPlaylist(entry.entityId);
        if (existing) {
          await store.removeOutbox(entry.mutationId);
          dropped += 1;
        }
        continue;
      }
      if (entry.type === 'playlist_item.add') {
        const existing = await store.getPlaylistItem(entry.entityId);
        if (existing) {
          await store.removeOutbox(entry.mutationId);
          dropped += 1;
          continue;
        }
        const parentPl = await store.getPlaylist(entry.payload?.playlistId);
        const parentTr = await store.getTrack(entry.payload?.trackId);
        const pendingPlCreate = outbox.some((o) => o.type === 'playlist.create' && o.entityId === entry.payload?.playlistId);
        if ((!parentPl && !pendingPlCreate) || !parentTr) {
          // Remote delete wins
          await store.removeOutbox(entry.mutationId);
          dropped += 1;
        }
        continue;
      }
      if (entry.type === 'track.delete') {
        const existing = await store.getTrack(entry.entityId);
        if (!existing) {
          await store.removeOutbox(entry.mutationId);
          dropped += 1;
        }
        continue;
      }
      if (entry.type === 'playlist.delete') {
        const existing = await store.getPlaylist(entry.entityId);
        if (!existing) {
          await store.removeOutbox(entry.mutationId);
          dropped += 1;
        }
        continue;
      }
      if (entry.type === 'playlist_item.remove') {
        const existing = await store.getPlaylistItem(entry.entityId);
        if (!existing) {
          await store.removeOutbox(entry.mutationId);
          dropped += 1;
        }
        continue;
      }
      if (entry.type === 'playlist_item.move') {
        const existing = await store.getPlaylistItem(entry.entityId);
        if (!existing) {
          await store.removeOutbox(entry.mutationId);
          dropped += 1;
          continue;
        }
        if (Number(existing.revision) !== Number(entry.baseRevision)) {
          await store.updateOutbox(entry.mutationId, { baseRevision: Number(existing.revision) });
          rebased += 1;
        }
        continue;
      }
      if (entry.type === 'track.patch' || entry.type === 'playlist.patch') {
        const entityType = entry.type === 'track.patch' ? 'track' : 'playlist';
        const server = entityType === 'track' ? await store.getTrack(entry.entityId) : await store.getPlaylist(entry.entityId);
        if (!server) {
          // Remote delete wins
          await store.removeOutbox(entry.mutationId);
          dropped += 1;
          continue;
        }
        if (Number(server.revision) === Number(entry.baseRevision)) {
          continue;
        }
        const conflictCheck = classifyFieldConflict(entityType, entry, server);
        if (conflictCheck.kind === 'converged') {
          await store.removeOutbox(entry.mutationId);
          dropped += 1;
        } else if (conflictCheck.kind === 'rebase') {
          await store.updateOutbox(entry.mutationId, { baseRevision: Number(server.revision) });
          rebased += 1;
        } else {
          await store.putConflict({
            id: randomUuid(),
            mutationId: entry.mutationId,
            type: entry.type,
            entityType,
            entityId: entry.entityId,
            localPatch: entry.payload,
            baseValues: entry.baseValues || {},
            baseRevision: entry.baseRevision,
            serverSnapshot: server,
            conflictedFields: conflictCheck.fields,
            createdAt: now(),
          });
          await store.removeOutbox(entry.mutationId);
          conflicted += 1;
        }
      }
    }

    await refreshCounts();
    return { rebased, dropped, conflicted };
  }

  function classifyFieldConflict(entityType, entry, server) {
    const patch = entry.payload || {};
    const baseValues = entry.baseValues || null;
    const fields = Object.keys(patch);

    let allMatchServer = true;
    const overlapping = [];
    for (const field of fields) {
      const serverVal = readEntityField(entityType, server, field);
      const localVal = patch[field];
      if (!valuesEqual(field, serverVal, localVal)) {
        allMatchServer = false;
        if (baseValues && field in baseValues) {
          if (!valuesEqual(field, serverVal, baseValues[field])) {
            overlapping.push(field);
          }
        } else {
          overlapping.push(field);
        }
      }
    }
    if (allMatchServer) return { kind: 'converged', fields: [] };
    if (overlapping.length === 0) return { kind: 'rebase', fields: [] };
    return { kind: 'conflict', fields: overlapping };
  }

  /**
   * Pulls incremental changes from `GET /api/v1/sync?after=<cursor>&include=entities`.
   * On HTTP 410 expired cursor, fetches fresh snapshot and rebases outbox.
   */
  async function pullChanges() {
    if (cursor === null) {
      await fetchFullSnapshot();
      await rebaseOutbox();
      return { reset: true, pulled: 0 };
    }

    let totalPulled = 0;
    while (true) {
      const res = await requestJson(`/api/v1/sync?after=${cursor}&limit=100&include=entities`);
      if (res.status === 410) {
        await fetchFullSnapshot();
        await rebaseOutbox();
        return { reset: true, pulled: totalPulled };
      }
      if (!res.ok) {
        const err = new Error(res.data?.error?.message || `Sync pull failed (HTTP ${res.status})`);
        err.status = res.status;
        throw err;
      }

      const changes = Array.isArray(res.data.changes) ? res.data.changes : [];
      const entities = res.data.entities || {};
      const upserts = { tracks: [], playlists: [], playlist_items: [] };
      const deletes = { tracks: [], playlists: [], playlist_items: [] };

      for (const c of changes) {
        if (c.operation === 'delete') {
          if (c.entity_type === 'track') deletes.tracks.push(c.entity_id);
          else if (c.entity_type === 'playlist') deletes.playlists.push(c.entity_id);
          else if (c.entity_type === 'playlist_item') deletes.playlist_items.push(c.entity_id);
        } else if (c.operation === 'upsert') {
          if (c.entity_type === 'track' && entities.tracks?.[c.entity_id]) {
            upserts.tracks.push(entities.tracks[c.entity_id]);
          } else if (c.entity_type === 'playlist' && entities.playlists?.[c.entity_id]) {
            upserts.playlists.push(entities.playlists[c.entity_id]);
          } else if (c.entity_type === 'playlist_item' && entities.playlist_items?.[c.entity_id]) {
            upserts.playlist_items.push(entities.playlist_items[c.entity_id]);
          }
        }
      }

      const nextCursor = Number(res.data.nextCursor ?? cursor);
      const syncedAt = now();
      if (changes.length > 0 || nextCursor !== cursor) {
        await store.applyChangesBatch({ cursor: nextCursor, upserts, deletes, syncedAt });
        cursor = nextCursor;
      } else {
        await store.setMeta('lastSyncedAt', syncedAt);
      }
      lastSyncedAt = syncedAt;
      totalPulled += changes.length;

      if (!res.data.hasMore) break;
    }

    return { reset: false, pulled: totalPulled };
  }

  /**
   * Flushes pending outbox mutations in dependency order in batches of <= 50.
   */
  async function flushOutbox() {
    const outbox = sortOutboxByDependency(await store.getOutbox());
    if (outbox.length === 0) return { applied: 0, conflicted: 0, gone: 0, errors: 0 };

    let applied = 0;
    let conflicted = 0;
    let gone = 0;
    let errors = 0;
    const retryQueue = [];

    for (let i = 0; i < outbox.length; i += MAX_BATCH) {
      const slice = outbox.slice(i, i + MAX_BATCH);
      const byId = new Map(slice.map((e) => [e.mutationId, e]));
      const body = {
        mutations: slice.map((e) => ({
          mutationId: e.mutationId,
          type: e.type,
          entityId: e.entityId,
          baseRevision: e.baseRevision ?? null,
          payload: e.payload || {},
        })),
      };

      const res = await requestJson('/api/v1/mutations', { method: 'POST', body });
      const results = Array.isArray(res.data?.results)
        ? res.data.results
        : Array.isArray(res.data?.error?.details?.results)
          ? res.data.error.details.results
          : null;

      if (!results) {
        const err = new Error(res.data?.error?.message || `Mutation batch failed (HTTP ${res.status})`);
        err.status = res.status;
        throw err;
      }

      for (const r of results) {
        const entry = byId.get(r.mutationId);
        if (!entry) continue;

        if (r.status === 'applied') {
          applied += 1;
          await store.removeOutbox(entry.mutationId);
          if (r.entityType === 'track' && r.entity) await store.putTrack(r.entity);
          else if (r.entityType === 'playlist' && r.entity) await store.putPlaylist(r.entity);
          else if (r.entityType === 'playlist_item' && r.entity) await store.putPlaylistItem(r.entity);
          else if (entry.type === 'track.delete') await store.deleteTrack(entry.entityId);
          else if (entry.type === 'playlist.delete') await store.deletePlaylist(entry.entityId);
          else if (entry.type === 'playlist_item.remove') await store.deletePlaylistItem(entry.entityId);
        } else if (r.status === 'gone') {
          // Remote delete wins cleanly
          gone += 1;
          await store.removeOutbox(entry.mutationId);
          if (entry.type.startsWith('track.')) await store.deleteTrack(entry.entityId);
          else if (entry.type.startsWith('playlist.')) await store.deletePlaylist(entry.entityId);
          else if (entry.type.startsWith('playlist_item.')) await store.deletePlaylistItem(entry.entityId);
        } else if (r.status === 'conflict') {
          const server = r.server || null;
          if (entry.type === 'playlist_item.move' && server && server.deleted_at == null) {
            // Rebase move onto latest revision preserving fractional sort_key (id breaks ties)
            const newMutId = randomUuid();
            const rebasedEntry = {
              ...entry,
              mutationId: newMutId,
              baseRevision: Number(server.revision),
            };
            await store.removeOutbox(entry.mutationId);
            await store.enqueueOutbox(rebasedEntry);
            retryQueue.push(rebasedEntry);
          } else if ((entry.type === 'track.patch' || entry.type === 'playlist.patch') && server) {
            const entityType = entry.type === 'track.patch' ? 'track' : 'playlist';
            const cls = classifyFieldConflict(entityType, entry, server);
            if (cls.kind === 'converged') {
              await store.removeOutbox(entry.mutationId);
              if (entityType === 'track') await store.putTrack(server);
              else await store.putPlaylist(server);
            } else if (cls.kind === 'rebase') {
              const newMutId = randomUuid();
              const rebasedEntry = {
                ...entry,
                mutationId: newMutId,
                baseRevision: Number(server.revision),
              };
              await store.removeOutbox(entry.mutationId);
              await store.enqueueOutbox(rebasedEntry);
              retryQueue.push(rebasedEntry);
            } else {
              // Genuine same-field conflict -> preserve local draft for explicit user resolution
              conflicted += 1;
              if (entityType === 'track') await store.putTrack(server);
              else await store.putPlaylist(server);
              await store.putConflict({
                id: randomUuid(),
                mutationId: entry.mutationId,
                type: entry.type,
                entityType,
                entityId: entry.entityId,
                localPatch: entry.payload,
                baseValues: entry.baseValues || {},
                baseRevision: entry.baseRevision,
                serverSnapshot: server,
                conflictedFields: cls.fields,
                createdAt: now(),
              });
              await store.removeOutbox(entry.mutationId);
            }
          } else {
            conflicted += 1;
            await store.removeOutbox(entry.mutationId);
            if (server) {
              if (entry.type.startsWith('track.')) await store.putTrack(server);
              else if (entry.type.startsWith('playlist.')) await store.putPlaylist(server);
              else if (entry.type.startsWith('playlist_item.')) await store.putPlaylistItem(server);
            }
          }
        } else {
          // Permanent validation/permission error: keep outbox? Remove 400/403 so queue doesn't jam forever
          errors += 1;
          lastError = r.message || `Mutation error (${r.code || r.httpStatus})`;
          if (r.httpStatus === 400 || r.httpStatus === 403 || r.httpStatus === 404) {
            await store.removeOutbox(entry.mutationId);
          }
        }
      }
    }

    // One-pass retry for cleanly auto-rebased non-overlapping edits / moves
    if (retryQueue.length > 0) {
      const retryRes = await requestJson('/api/v1/mutations', {
        method: 'POST',
        body: {
          mutations: retryQueue.map((e) => ({
            mutationId: e.mutationId,
            type: e.type,
            entityId: e.entityId,
            baseRevision: e.baseRevision,
            payload: e.payload || {},
          })),
        },
      });
      const retryResults = Array.isArray(retryRes.data?.results) ? retryRes.data.results : [];
      const retryById = new Map(retryQueue.map((e) => [e.mutationId, e]));
      for (const r of retryResults) {
        const entry = retryById.get(r.mutationId);
        if (!entry) continue;
        if (r.status === 'applied') {
          applied += 1;
          await store.removeOutbox(entry.mutationId);
          if (r.entityType === 'track' && r.entity) await store.putTrack(r.entity);
          else if (r.entityType === 'playlist' && r.entity) await store.putPlaylist(r.entity);
          else if (r.entityType === 'playlist_item' && r.entity) await store.putPlaylistItem(r.entity);
        } else if (r.status === 'gone') {
          gone += 1;
          await store.removeOutbox(entry.mutationId);
          if (entry.type.startsWith('track.')) await store.deleteTrack(entry.entityId);
          else if (entry.type.startsWith('playlist.')) await store.deletePlaylist(entry.entityId);
          else if (entry.type.startsWith('playlist_item.')) await store.deletePlaylistItem(entry.entityId);
        } else if (r.status === 'conflict' && r.server) {
          conflicted += 1;
          const entityType = entry.type === 'track.patch' ? 'track' : entry.type === 'playlist.patch' ? 'playlist' : 'playlist_item';
          if (entityType === 'playlist_item') {
            await store.putPlaylistItem(r.server);
            await store.removeOutbox(entry.mutationId);
          } else {
            if (entityType === 'track') await store.putTrack(r.server);
            else await store.putPlaylist(r.server);
            await store.putConflict({
              id: randomUuid(),
              mutationId: entry.mutationId,
              type: entry.type,
              entityType,
              entityId: entry.entityId,
              localPatch: entry.payload,
              baseValues: entry.baseValues || {},
              baseRevision: entry.baseRevision,
              serverSnapshot: r.server,
              conflictedFields: Object.keys(entry.payload || {}),
              createdAt: now(),
            });
            await store.removeOutbox(entry.mutationId);
          }
        }
      }
    }

    await refreshCounts();
    return { applied, conflicted, gone, errors };
  }

  /**
   * Main incremental sync loop: pull -> apply -> submit outbox -> pull again.
   */
  async function sync() {
    if (inFlightSync) return inFlightSync;
    inFlightSync = (async () => {
      await initMeta();
      if (!isOnline()) {
        state = SYNC_STATES.OFFLINE;
        emit();
        return { ok: false, offline: true, ...snapshot() };
      }

      state = SYNC_STATES.SYNCING;
      lastError = null;
      emit();

      try {
        const pull1 = await pullChanges();
        const push = await flushOutbox();
        const pull2 = push.applied > 0 || push.gone > 0 ? await pullChanges() : { reset: false, pulled: 0 };
        await refreshCounts();
        state = conflictCount > 0 ? SYNC_STATES.CONFLICT : outboxCount > 0 ? SYNC_STATES.OFFLINE : SYNC_STATES.SYNCED;
        emit();
        return { ok: true, pull1, push, pull2, ...snapshot() };
      } catch (err) {
        if (err?.status === 401) {
          state = SYNC_STATES.ERROR;
          lastError = err.message || 'Unauthorized';
        } else if (err?.status === undefined || err?.name === 'TypeError') {
          state = SYNC_STATES.OFFLINE;
          lastError = err?.message || 'Network unavailable';
        } else {
          state = SYNC_STATES.ERROR;
          lastError = err?.message || 'Sync error';
        }
        await refreshCounts();
        emit();
        return { ok: false, status: err?.status ?? 0, error: lastError, ...snapshot() };
      }
    })().finally(() => { inFlightSync = null; });
    return inFlightSync;
  }

  // ── Optimistic local mutators (replica + outbox) ────────────────────────────

  async function patchTrack(trackId, patch) {
    const existing = await store.getTrack(trackId);
    if (!existing) throw new Error('Track not found in local replica.');
    const baseValues = {};
    for (const k of Object.keys(patch)) {
      baseValues[k] = readEntityField('track', existing, k);
    }
    const mutationId = randomUuid();
    const seq = await nextSeq();
    const optimistic = applyPatchToEntity('track', existing, patch);
    optimistic.updated_at = now();
    await store.putTrack(optimistic);
    await store.enqueueOutbox({
      mutationId,
      seq,
      type: 'track.patch',
      entityId: trackId,
      baseRevision: Number(existing.revision) || 1,
      payload: patch,
      baseValues,
      createdAt: now(),
    });
    await refreshCounts();
    emit();
    return { mutationId, track: optimistic };
  }

  async function deleteTrack(trackId) {
    const existing = await store.getTrack(trackId);
    if (!existing) return { ok: false, error: 'Track not found.' };
    const mutationId = randomUuid();
    const seq = await nextSeq();
    await store.deleteTrack(trackId);
    await store.enqueueOutbox({
      mutationId,
      seq,
      type: 'track.delete',
      entityId: trackId,
      baseRevision: Number(existing.revision) || 1,
      payload: {},
      createdAt: now(),
    });
    await refreshCounts();
    emit();
    return { ok: true, mutationId };
  }

  async function createPlaylist({ name, description = null }) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('Playlist name is required.');
    const id = randomUuid();
    const mutationId = randomUuid();
    const seq = await nextSeq();
    const ts = now();
    const playlist = {
      id,
      name: trimmed.slice(0, 120),
      description: description ? String(description).trim().slice(0, 500) : null,
      revision: 1,
      created_at: ts,
      updated_at: ts,
      deleted_at: null,
    };
    await store.putPlaylist(playlist);
    await store.enqueueOutbox({
      mutationId,
      seq,
      type: 'playlist.create',
      entityId: id,
      baseRevision: null,
      payload: { name: playlist.name, description: playlist.description },
      createdAt: ts,
    });
    await refreshCounts();
    emit();
    return { mutationId, playlist };
  }

  async function patchPlaylist(playlistId, patch) {
    const existing = await store.getPlaylist(playlistId);
    if (!existing) throw new Error('Playlist not found in local replica.');
    const baseValues = {};
    for (const k of Object.keys(patch)) {
      baseValues[k] = readEntityField('playlist', existing, k);
    }
    const mutationId = randomUuid();
    const seq = await nextSeq();
    const optimistic = applyPatchToEntity('playlist', existing, patch);
    optimistic.updated_at = now();
    await store.putPlaylist(optimistic);
    await store.enqueueOutbox({
      mutationId,
      seq,
      type: 'playlist.patch',
      entityId: playlistId,
      baseRevision: Number(existing.revision) || 1,
      payload: patch,
      baseValues,
      createdAt: now(),
    });
    await refreshCounts();
    emit();
    return { mutationId, playlist: optimistic };
  }

  async function deletePlaylist(playlistId) {
    const existing = await store.getPlaylist(playlistId);
    if (!existing) return { ok: false, error: 'Playlist not found.' };
    const mutationId = randomUuid();
    const seq = await nextSeq();
    await store.deletePlaylist(playlistId);
    await store.enqueueOutbox({
      mutationId,
      seq,
      type: 'playlist.delete',
      entityId: playlistId,
      baseRevision: Number(existing.revision) || 1,
      payload: {},
      createdAt: now(),
    });
    await refreshCounts();
    emit();
    return { ok: true, mutationId };
  }

  async function addTrackToPlaylist(playlistId, trackId, opts = {}) {
    const playlist = await store.getPlaylist(playlistId);
    if (!playlist) throw new Error('Playlist not found.');
    const track = await store.getTrack(trackId);
    if (!track) throw new Error('Track not found.');

    const existingItems = await store.getPlaylistItems(playlistId);
    let sortKey = opts.sortKey;
    if (sortKey === undefined || sortKey === null) {
      if (opts.afterItemId || opts.beforeItemId) {
        let prevKey = null;
        let nextKey = null;
        if (opts.afterItemId) {
          const idx = existingItems.findIndex((i) => i.id === opts.afterItemId);
          if (idx !== -1) {
            prevKey = Number(existingItems[idx].sort_key);
            if (idx + 1 < existingItems.length) nextKey = Number(existingItems[idx + 1].sort_key);
          }
        }
        if (opts.beforeItemId) {
          const idx = existingItems.findIndex((i) => i.id === opts.beforeItemId);
          if (idx !== -1) {
            nextKey = Number(existingItems[idx].sort_key);
            if (prevKey === null && idx - 1 >= 0) prevKey = Number(existingItems[idx - 1].sort_key);
          }
        }
        sortKey = computeFractionalSortKey(prevKey, nextKey);
      } else {
        const lastKey = existingItems.length > 0 ? Number(existingItems[existingItems.length - 1].sort_key) : null;
        sortKey = computeFractionalSortKey(lastKey, null);
      }
    }

    const itemId = randomUuid();
    const mutationId = randomUuid();
    const seq = await nextSeq();
    const ts = now();
    const item = {
      id: itemId,
      playlist_id: playlistId,
      track_id: trackId,
      sort_key: sortKey,
      revision: 1,
      added_at: ts,
      deleted_at: null,
    };
    await store.putPlaylistItem(item);
    await store.enqueueOutbox({
      mutationId,
      seq,
      type: 'playlist_item.add',
      entityId: itemId,
      baseRevision: null,
      payload: { playlistId, trackId, sortKey },
      createdAt: ts,
    });
    await refreshCounts();
    emit();
    return { mutationId, item };
  }

  async function movePlaylistItem(itemId, { sortKey, prevKey, nextKey } = {}) {
    const existing = await store.getPlaylistItem(itemId);
    if (!existing) throw new Error('Playlist item not found.');
    const targetKey = Number.isFinite(Number(sortKey))
      ? Number(sortKey)
      : computeFractionalSortKey(prevKey, nextKey);
    const mutationId = randomUuid();
    const seq = await nextSeq();
    const optimistic = { ...existing, sort_key: targetKey };
    await store.putPlaylistItem(optimistic);
    await store.enqueueOutbox({
      mutationId,
      seq,
      type: 'playlist_item.move',
      entityId: itemId,
      baseRevision: Number(existing.revision) || 1,
      payload: { sortKey: targetKey },
      createdAt: now(),
    });
    await refreshCounts();
    emit();
    return { mutationId, item: optimistic };
  }

  async function removePlaylistItem(itemId) {
    const existing = await store.getPlaylistItem(itemId);
    if (!existing) return { ok: false, error: 'Playlist item not found.' };
    const mutationId = randomUuid();
    const seq = await nextSeq();
    await store.deletePlaylistItem(itemId);
    await store.enqueueOutbox({
      mutationId,
      seq,
      type: 'playlist_item.remove',
      entityId: itemId,
      baseRevision: Number(existing.revision) || 1,
      payload: {},
      createdAt: now(),
    });
    await refreshCounts();
    emit();
    return { ok: true, mutationId };
  }

  /**
   * Resolves a saved conflict explicitly:
   * - `'use_server'`: discards local draft, keeps server snapshot.
   * - `'keep_mine'`: applies local patch on top of latest server revision & enqueues new mutation.
   */
  async function resolveConflict(conflictId, resolution, { syncNow = true } = {}) {
    if (resolution !== 'keep_mine' && resolution !== 'use_server') {
      throw new Error('resolution must be "keep_mine" or "use_server".');
    }
    const conflict = await store.getConflict(conflictId);
    if (!conflict) return { ok: false, error: 'Conflict not found.' };

    if (resolution === 'use_server') {
      if (conflict.serverSnapshot) {
        if (conflict.entityType === 'track') await store.putTrack(conflict.serverSnapshot);
        else if (conflict.entityType === 'playlist') await store.putPlaylist(conflict.serverSnapshot);
      }
      await store.deleteConflict(conflictId);
      await refreshCounts();
      state = conflictCount > 0 ? SYNC_STATES.CONFLICT : outboxCount > 0 ? SYNC_STATES.OFFLINE : SYNC_STATES.SYNCED;
      emit();
      return { ok: true, resolution: 'use_server' };
    }

    // keep_mine: rebase local draft directly onto serverSnapshot.revision
    const latest =
      conflict.entityType === 'track'
        ? (await store.getTrack(conflict.entityId)) || conflict.serverSnapshot
        : (await store.getPlaylist(conflict.entityId)) || conflict.serverSnapshot;
    if (!latest || latest.deleted_at != null) {
      await store.deleteConflict(conflictId);
      await refreshCounts();
      emit();
      return { ok: false, error: 'Entity was deleted remotely.' };
    }

    const baseValues = {};
    for (const k of Object.keys(conflict.localPatch || {})) {
      baseValues[k] = readEntityField(conflict.entityType, latest, k);
    }
    const optimistic = applyPatchToEntity(conflict.entityType, latest, conflict.localPatch);
    optimistic.updated_at = now();
    if (conflict.entityType === 'track') await store.putTrack(optimistic);
    else await store.putPlaylist(optimistic);

    const mutationId = randomUuid();
    const seq = await nextSeq();
    await store.enqueueOutbox({
      mutationId,
      seq,
      type: conflict.type,
      entityId: conflict.entityId,
      baseRevision: Number(latest.revision) || 1,
      payload: conflict.localPatch,
      baseValues,
      createdAt: now(),
    });
    await store.deleteConflict(conflictId);
    await refreshCounts();
    state = conflictCount > 0 ? SYNC_STATES.CONFLICT : SYNC_STATES.OFFLINE;
    emit();

    if (syncNow && isOnline()) {
      await sync();
    }
    return { ok: true, resolution: 'keep_mine', mutationId };
  }

  // ── Offline Browse & Search Helpers ─────────────────────────────────────────

  async function getTracks() {
    return store.getTracks();
  }

  async function getPlaylists() {
    return store.getPlaylists();
  }

  async function getPlaylistItems(playlistId = null) {
    return store.getPlaylistItems(playlistId);
  }

  async function getPlaylistTracks(playlistId) {
    const [items, tracks] = await Promise.all([store.getPlaylistItems(playlistId), store.getTracks()]);
    const byId = new Map(tracks.map((t) => [t.id, t]));
    return items
      .sort(sortBySortKeyAndId)
      .map((item) => {
        const track = byId.get(item.track_id);
        return track ? { item, track } : null;
      })
      .filter(Boolean);
  }

  async function searchTracks(query = '', filters = {}) {
    let baseList;
    if (filters.playlistId) {
      const joined = await getPlaylistTracks(filters.playlistId);
      baseList = joined.map((j) => j.track);
    } else {
      baseList = await store.getTracks();
    }

    const q = String(query || '').trim().toLowerCase();
    const genreFilter = filters.genre ? String(filters.genre).trim().toLowerCase() : '';
    const moodFilter = filters.mood ? String(filters.mood).trim().toLowerCase() : '';

    return baseList.filter((t) => {
      const moods = parseMoodList(t).map((m) => String(m).toLowerCase());
      if (genreFilter && String(t.genre || '').toLowerCase() !== genreFilter) return false;
      if (moodFilter && !moods.includes(moodFilter)) return false;
      if (filters.minBpm != null && (t.bpm == null || Number(t.bpm) < Number(filters.minBpm))) return false;
      if (filters.maxBpm != null && (t.bpm == null || Number(t.bpm) > Number(filters.maxBpm))) return false;
      if (filters.minEnergy != null && (t.energy == null || Number(t.energy) < Number(filters.minEnergy))) return false;
      if (filters.maxEnergy != null && (t.energy == null || Number(t.energy) > Number(filters.maxEnergy))) return false;
      if (!q) return true;
      const hay = [t.title, t.artist, t.album, t.genre, moods.join(' ')].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  async function clearAll() {
    await store.clearAll();
    cursor = null;
    libraryId = null;
    lastSyncedAt = null;
    lastError = null;
    outboxCount = 0;
    conflictCount = 0;
    state = SYNC_STATES.IDLE;
    emit();
  }

  return {
    store,
    init: initMeta,
    getState: snapshot,
    fetchFullSnapshot,
    pullChanges,
    flushOutbox,
    rebaseOutbox,
    sync,
    patchTrack,
    deleteTrack,
    createPlaylist,
    patchPlaylist,
    deletePlaylist,
    addTrackToPlaylist,
    movePlaylistItem,
    removePlaylistItem,
    resolveConflict,
    getOutbox: () => store.getOutbox(),
    getConflicts: () => store.getConflicts(),
    getTracks,
    getPlaylists,
    getPlaylistItems,
    getPlaylistTracks,
    searchTracks,
    clearAll,
  };
}
