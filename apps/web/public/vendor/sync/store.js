/**
 * @localify/sync — Store adapters (IndexedDB `localify-sync-v1` + in-memory adapter for Node tests).
 * Zero external dependencies, pure ESM.
 */

export const SYNC_DB_NAME = 'localify-sync-v1';
export const SYNC_DB_VERSION = 1;

export const STORE_NAMES = Object.freeze({
  TRACKS: 'tracks',
  PLAYLISTS: 'playlists',
  PLAYLIST_ITEMS: 'playlist_items',
  META: 'meta',
  OUTBOX: 'outbox',
  CONFLICTS: 'conflicts',
});

function clone(val) {
  if (val === undefined || val === null) return val;
  if (typeof structuredClone === 'function') return structuredClone(val);
  return JSON.parse(JSON.stringify(val));
}

function sortBySortKeyAndId(a, b) {
  const ak = Number(a?.sort_key ?? 0);
  const bk = Number(b?.sort_key ?? 0);
  if (ak !== bk) return ak - bk;
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction error'));
  });
}

/**
 * In-memory sync store implementing the exact same async API as IndexedDB store.
 * Ideal for Node unit tests and fallback when IndexedDB is unavailable.
 */
export function createMemorySyncStore() {
  const tracks = new Map();
  const playlists = new Map();
  const playlistItems = new Map();
  const meta = new Map();
  const outbox = new Map();
  const conflicts = new Map();

  function activeOnly(map) {
    return [...map.values()].filter((r) => r && r.deleted_at == null).map(clone);
  }

  return {
    kind: 'memory',
    async open() {
      return this;
    },
    async close() {},
    async replaceSnapshot({ libraryId, cursor, tracks: tList = [], playlists: pList = [], playlistItems: iList = [], syncedAt = Date.now() }) {
      tracks.clear();
      playlists.clear();
      playlistItems.clear();
      for (const t of tList) if (t?.id && t.deleted_at == null) tracks.set(t.id, clone(t));
      for (const p of pList) if (p?.id && p.deleted_at == null) playlists.set(p.id, clone(p));
      for (const i of iList) if (i?.id && i.deleted_at == null) playlistItems.set(i.id, clone(i));
      if (libraryId !== undefined) meta.set('libraryId', libraryId);
      if (cursor !== undefined) meta.set('cursor', Number(cursor) || 0);
      meta.set('lastSyncedAt', syncedAt);
    },
    async applyChangesBatch({ cursor, upserts = {}, deletes = {}, syncedAt = Date.now() }) {
      for (const id of deletes.tracks || []) {
        tracks.delete(id);
        for (const [itemId, item] of playlistItems.entries()) {
          if (item.track_id === id) playlistItems.delete(itemId);
        }
      }
      for (const id of deletes.playlists || []) {
        playlists.delete(id);
        for (const [itemId, item] of playlistItems.entries()) {
          if (item.playlist_id === id) playlistItems.delete(itemId);
        }
      }
      for (const id of deletes.playlist_items || []) {
        playlistItems.delete(id);
      }
      for (const t of upserts.tracks || []) {
        if (!t?.id) continue;
        if (t.deleted_at != null) tracks.delete(t.id);
        else tracks.set(t.id, clone(t));
      }
      for (const p of upserts.playlists || []) {
        if (!p?.id) continue;
        if (p.deleted_at != null) playlists.delete(p.id);
        else playlists.set(p.id, clone(p));
      }
      for (const i of upserts.playlist_items || []) {
        if (!i?.id) continue;
        if (i.deleted_at != null) playlistItems.delete(i.id);
        else playlistItems.set(i.id, clone(i));
      }
      if (cursor !== undefined) meta.set('cursor', Number(cursor) || 0);
      meta.set('lastSyncedAt', syncedAt);
    },
    async getMeta(key) {
      return meta.has(key) ? clone(meta.get(key)) : null;
    },
    async setMeta(key, value) {
      meta.set(key, clone(value));
    },
    async getAllMeta() {
      const out = {};
      for (const [k, v] of meta.entries()) out[k] = clone(v);
      return out;
    },
    async getTracks() {
      return activeOnly(tracks).sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0) || String(a.id).localeCompare(String(b.id)));
    },
    async getTrack(id) {
      const r = tracks.get(id);
      return r ? clone(r) : null;
    },
    async putTrack(track) {
      if (!track?.id) return;
      if (track.deleted_at != null) tracks.delete(track.id);
      else tracks.set(track.id, clone(track));
    },
    async deleteTrack(id) {
      tracks.delete(id);
      for (const [itemId, item] of playlistItems.entries()) {
        if (item.track_id === id) playlistItems.delete(itemId);
      }
    },
    async getPlaylists() {
      return activeOnly(playlists).sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || String(a.id).localeCompare(String(b.id)));
    },
    async getPlaylist(id) {
      const r = playlists.get(id);
      return r ? clone(r) : null;
    },
    async putPlaylist(playlist) {
      if (!playlist?.id) return;
      if (playlist.deleted_at != null) playlists.delete(playlist.id);
      else playlists.set(playlist.id, clone(playlist));
    },
    async deletePlaylist(id) {
      playlists.delete(id);
      for (const [itemId, item] of playlistItems.entries()) {
        if (item.playlist_id === id) playlistItems.delete(itemId);
      }
    },
    async getPlaylistItems(playlistId = null) {
      let list = activeOnly(playlistItems);
      if (playlistId !== null) list = list.filter((i) => i.playlist_id === playlistId);
      return list.sort(sortBySortKeyAndId);
    },
    async getPlaylistItem(id) {
      const r = playlistItems.get(id);
      return r ? clone(r) : null;
    },
    async putPlaylistItem(item) {
      if (!item?.id) return;
      if (item.deleted_at != null) playlistItems.delete(item.id);
      else playlistItems.set(item.id, clone(item));
    },
    async deletePlaylistItem(id) {
      playlistItems.delete(id);
    },
    async enqueueOutbox(entry) {
      outbox.set(entry.mutationId, clone(entry));
    },
    async getOutbox() {
      return [...outbox.values()].map(clone).sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    },
    async updateOutbox(mutationId, patch) {
      const existing = outbox.get(mutationId);
      if (!existing) return;
      outbox.set(mutationId, { ...existing, ...clone(patch) });
    },
    async removeOutbox(mutationId) {
      outbox.delete(mutationId);
    },
    async clearOutbox() {
      outbox.clear();
    },
    async putConflict(conflict) {
      conflicts.set(conflict.id, clone(conflict));
    },
    async getConflicts() {
      return [...conflicts.values()].map(clone).sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
    },
    async getConflict(id) {
      const r = conflicts.get(id);
      return r ? clone(r) : null;
    },
    async deleteConflict(id) {
      conflicts.delete(id);
    },
    async clearConflicts() {
      conflicts.clear();
    },
    async clearAll() {
      tracks.clear();
      playlists.clear();
      playlistItems.clear();
      meta.clear();
      outbox.clear();
      conflicts.clear();
    },
  };
}

/**
 * IndexedDB-backed sync replica store (`localify-sync-v1`).
 */
export function createIndexedDbSyncStore({ dbName = SYNC_DB_NAME, indexedDBRef = globalThis.indexedDB } = {}) {
  if (!indexedDBRef) {
    throw new Error('IndexedDB is not available in this environment.');
  }

  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDBRef.open(dbName, SYNC_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAMES.TRACKS)) {
          db.createObjectStore(STORE_NAMES.TRACKS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_NAMES.PLAYLISTS)) {
          db.createObjectStore(STORE_NAMES.PLAYLISTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_NAMES.PLAYLIST_ITEMS)) {
          const store = db.createObjectStore(STORE_NAMES.PLAYLIST_ITEMS, { keyPath: 'id' });
          store.createIndex('by_playlist', 'playlist_id', { unique: false });
          store.createIndex('by_track', 'track_id', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_NAMES.META)) {
          db.createObjectStore(STORE_NAMES.META, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_NAMES.OUTBOX)) {
          const store = db.createObjectStore(STORE_NAMES.OUTBOX, { keyPath: 'mutationId' });
          store.createIndex('by_seq', 'seq', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_NAMES.CONFLICTS)) {
          db.createObjectStore(STORE_NAMES.CONFLICTS, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
    return dbPromise;
  }

  // Reading thousands of individual records dominates warm app startup. Keep a
  // disposable single-record copy for bulk reads, never for individual edits.
  const listKey = name => 'list.v1.' + name;
  const cachedStores = [STORE_NAMES.TRACKS, STORE_NAMES.PLAYLIST_ITEMS];

  async function getList(name) {
    const key = listKey(name);
    const cached = await getOne(STORE_NAMES.META, key);
    if (cached) return cached.value;

    // Build under the same lock as invalidation, including across tabs. If the
    // optional copy exceeds storage limits, serve the authoritative records.
    const db = await open();
    const tx = db.transaction([name, STORE_NAMES.META], 'readwrite');
    const rows = await reqToPromise(tx.objectStore(name).getAll());
    const done = txDone(tx);
    if (rows.length >= 128) {
      try { tx.objectStore(STORE_NAMES.META).put({ key, value: rows }); } catch {}
    }
    await done.catch(() => {});
    return rows;
  }

  function writeTx(db, names, dirty = names) {
    const invalidate = cachedStores.filter(name => dirty.includes(name));
    if (!invalidate.length) return db.transaction(names, 'readwrite');
    const tx = db.transaction([...new Set([...names, STORE_NAMES.META])], 'readwrite');
    for (const name of invalidate) tx.objectStore(STORE_NAMES.META).delete(listKey(name));
    return tx;
  }

  async function withTx(storeNames, fn) {
    const db = await open();
    const tx = writeTx(db, storeNames);
    const result = await fn(tx);
    await txDone(tx);
    return result;
  }

  async function getAll(storeName) {
    const db = await open();
    const tx = db.transaction([storeName], 'readonly');
    const items = await reqToPromise(tx.objectStore(storeName).getAll());
    await txDone(tx);
    return items || [];
  }

  async function getOne(storeName, key) {
    const db = await open();
    const tx = db.transaction([storeName], 'readonly');
    const item = await reqToPromise(tx.objectStore(storeName).get(key));
    await txDone(tx);
    return item ?? null;
  }

  async function putOne(storeName, value) {
    await withTx([storeName], async (tx) => {
      tx.objectStore(storeName).put(value);
    });
  }

  async function deleteOne(storeName, key) {
    await withTx([storeName], async (tx) => {
      tx.objectStore(storeName).delete(key);
    });
  }

  return {
    kind: 'indexeddb',
    dbName,
    open,
    async close() {
      if (dbPromise) {
        const db = await dbPromise.catch(() => null);
        db?.close();
        dbPromise = null;
      }
    },
    async replaceSnapshot({ libraryId, cursor, tracks = [], playlists = [], playlistItems = [], syncedAt = Date.now() }) {
      await withTx(
        [STORE_NAMES.TRACKS, STORE_NAMES.PLAYLISTS, STORE_NAMES.PLAYLIST_ITEMS, STORE_NAMES.META],
        async (tx) => {
          const ts = tx.objectStore(STORE_NAMES.TRACKS);
          const ps = tx.objectStore(STORE_NAMES.PLAYLISTS);
          const is = tx.objectStore(STORE_NAMES.PLAYLIST_ITEMS);
          const ms = tx.objectStore(STORE_NAMES.META);

          ts.clear();
          ps.clear();
          is.clear();
          for (const t of tracks) if (t?.id && t.deleted_at == null) ts.put(t);
          for (const p of playlists) if (p?.id && p.deleted_at == null) ps.put(p);
          for (const i of playlistItems) if (i?.id && i.deleted_at == null) is.put(i);
          if (libraryId !== undefined) ms.put({ key: 'libraryId', value: libraryId });
          if (cursor !== undefined) ms.put({ key: 'cursor', value: Number(cursor) || 0 });
          ms.put({ key: 'lastSyncedAt', value: syncedAt });
        },
      );
    },
    async applyChangesBatch({ cursor, upserts = {}, deletes = {}, syncedAt = Date.now() }) {
      const db = await open();
      const dirty = [];
      if (upserts.tracks?.length || deletes.tracks?.length) dirty.push(STORE_NAMES.TRACKS);
      if (upserts.playlist_items?.length || deletes.playlist_items?.length ||
          deletes.tracks?.length || deletes.playlists?.length) dirty.push(STORE_NAMES.PLAYLIST_ITEMS);
      const tx = writeTx(db,
        [STORE_NAMES.TRACKS, STORE_NAMES.PLAYLISTS, STORE_NAMES.PLAYLIST_ITEMS, STORE_NAMES.META], dirty);

      const ts = tx.objectStore(STORE_NAMES.TRACKS);
      const ps = tx.objectStore(STORE_NAMES.PLAYLISTS);
      const is = tx.objectStore(STORE_NAMES.PLAYLIST_ITEMS);
      const ms = tx.objectStore(STORE_NAMES.META);

      const trackDeletes = new Set(deletes.tracks || []);
      const plDeletes = new Set(deletes.playlists || []);
      const itemDeletes = new Set(deletes.playlist_items || []);

      if (trackDeletes.size > 0 || plDeletes.size > 0) {
        const allItems = (await reqToPromise(is.getAll())) || [];
        for (const item of allItems) {
          if (trackDeletes.has(item.track_id) || plDeletes.has(item.playlist_id)) {
            is.delete(item.id);
          }
        }
      }
      for (const id of trackDeletes) ts.delete(id);
      for (const id of plDeletes) ps.delete(id);
      for (const id of itemDeletes) is.delete(id);

      for (const t of upserts.tracks || []) {
        if (!t?.id) continue;
        if (t.deleted_at != null) ts.delete(t.id);
        else ts.put(t);
      }
      for (const p of upserts.playlists || []) {
        if (!p?.id) continue;
        if (p.deleted_at != null) ps.delete(p.id);
        else ps.put(p);
      }
      for (const i of upserts.playlist_items || []) {
        if (!i?.id) continue;
        if (i.deleted_at != null) is.delete(i.id);
        else is.put(i);
      }

      if (cursor !== undefined) ms.put({ key: 'cursor', value: Number(cursor) || 0 });
      ms.put({ key: 'lastSyncedAt', value: syncedAt });
      await txDone(tx);
    },
    async getMeta(key) {
      const row = await getOne(STORE_NAMES.META, key);
      return row ? row.value : null;
    },
    async setMeta(key, value) {
      await putOne(STORE_NAMES.META, { key, value });
    },
    async getAllMeta() {
      const rows = await getAll(STORE_NAMES.META);
      const out = {};
      for (const r of rows) if (!r.key.startsWith('list.v1.')) out[r.key] = r.value;
      return out;
    },
    async getTracks() {
      const rows = await getList(STORE_NAMES.TRACKS);
      return rows
        .filter((r) => r && r.deleted_at == null)
        .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0) || String(a.id).localeCompare(String(b.id)));
    },
    async getTrack(id) {
      return getOne(STORE_NAMES.TRACKS, id);
    },
    async putTrack(track) {
      if (!track?.id) return;
      if (track.deleted_at != null) await deleteOne(STORE_NAMES.TRACKS, track.id);
      else await putOne(STORE_NAMES.TRACKS, track);
    },
    async deleteTrack(id) {
      const db = await open();
      const tx = writeTx(db, [STORE_NAMES.TRACKS, STORE_NAMES.PLAYLIST_ITEMS]);
      tx.objectStore(STORE_NAMES.TRACKS).delete(id);
      const idx = tx.objectStore(STORE_NAMES.PLAYLIST_ITEMS).index('by_track');
      const items = (await reqToPromise(idx.getAll(id))) || [];
      for (const item of items) tx.objectStore(STORE_NAMES.PLAYLIST_ITEMS).delete(item.id);
      await txDone(tx);
    },
    async getPlaylists() {
      const rows = await getAll(STORE_NAMES.PLAYLISTS);
      return rows
        .filter((r) => r && r.deleted_at == null)
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || String(a.id).localeCompare(String(b.id)));
    },
    async getPlaylist(id) {
      return getOne(STORE_NAMES.PLAYLISTS, id);
    },
    async putPlaylist(playlist) {
      if (!playlist?.id) return;
      if (playlist.deleted_at != null) await deleteOne(STORE_NAMES.PLAYLISTS, playlist.id);
      else await putOne(STORE_NAMES.PLAYLISTS, playlist);
    },
    async deletePlaylist(id) {
      const db = await open();
      const tx = writeTx(db, [STORE_NAMES.PLAYLISTS, STORE_NAMES.PLAYLIST_ITEMS]);
      tx.objectStore(STORE_NAMES.PLAYLISTS).delete(id);
      const idx = tx.objectStore(STORE_NAMES.PLAYLIST_ITEMS).index('by_playlist');
      const items = (await reqToPromise(idx.getAll(id))) || [];
      for (const item of items) tx.objectStore(STORE_NAMES.PLAYLIST_ITEMS).delete(item.id);
      await txDone(tx);
    },
    async getPlaylistItems(playlistId = null) {
      let rows;
      if (playlistId === null) {
        rows = await getList(STORE_NAMES.PLAYLIST_ITEMS);
      } else {
        const db = await open();
        const tx = db.transaction([STORE_NAMES.PLAYLIST_ITEMS], 'readonly');
        const idx = tx.objectStore(STORE_NAMES.PLAYLIST_ITEMS).index('by_playlist');
        rows = (await reqToPromise(idx.getAll(playlistId))) || [];
        await txDone(tx);
      }
      return rows.filter((r) => r && r.deleted_at == null).sort(sortBySortKeyAndId);
    },
    async getPlaylistItem(id) {
      return getOne(STORE_NAMES.PLAYLIST_ITEMS, id);
    },
    async putPlaylistItem(item) {
      if (!item?.id) return;
      if (item.deleted_at != null) await deleteOne(STORE_NAMES.PLAYLIST_ITEMS, item.id);
      else await putOne(STORE_NAMES.PLAYLIST_ITEMS, item);
    },
    async deletePlaylistItem(id) {
      await deleteOne(STORE_NAMES.PLAYLIST_ITEMS, id);
    },
    async enqueueOutbox(entry) {
      await putOne(STORE_NAMES.OUTBOX, entry);
    },
    async getOutbox() {
      const rows = await getAll(STORE_NAMES.OUTBOX);
      return rows.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    },
    async updateOutbox(mutationId, patch) {
      const db = await open();
      const tx = db.transaction([STORE_NAMES.OUTBOX], 'readwrite');
      const store = tx.objectStore(STORE_NAMES.OUTBOX);
      const existing = await reqToPromise(store.get(mutationId));
      if (existing) store.put({ ...existing, ...patch });
      await txDone(tx);
    },
    async removeOutbox(mutationId) {
      await deleteOne(STORE_NAMES.OUTBOX, mutationId);
    },
    async clearOutbox() {
      await withTx([STORE_NAMES.OUTBOX], async (tx) => {
        tx.objectStore(STORE_NAMES.OUTBOX).clear();
      });
    },
    async putConflict(conflict) {
      await putOne(STORE_NAMES.CONFLICTS, conflict);
    },
    async getConflicts() {
      const rows = await getAll(STORE_NAMES.CONFLICTS);
      return rows.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
    },
    async getConflict(id) {
      return getOne(STORE_NAMES.CONFLICTS, id);
    },
    async deleteConflict(id) {
      await deleteOne(STORE_NAMES.CONFLICTS, id);
    },
    async clearConflicts() {
      await withTx([STORE_NAMES.CONFLICTS], async (tx) => {
        tx.objectStore(STORE_NAMES.CONFLICTS).clear();
      });
    },
    async clearAll() {
      const allStores = Object.values(STORE_NAMES);
      await withTx(allStores, async (tx) => {
        for (const name of allStores) tx.objectStore(name).clear();
      });
    },
  };
}
