import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import worker from '../apps/worker/src/index.js';
import { generateOpaqueToken, sha256Hex } from '../packages/auth/index.js';
import {
  DEFAULT_AGENT_SCOPES,
  SCOPES,
  computeFractionalSortKey,
  validateMutationsPayload,
} from '../packages/contracts/index.js';
import { createMemorySyncStore, createSyncEngine } from '../packages/sync/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_1 = fs.readFileSync(path.resolve(__dirname, '../migrations/0001_initial.sql'), 'utf8');
const MIGRATION_2 = fs.readFileSync(path.resolve(__dirname, '../migrations/0002_upload_details.sql'), 'utf8');
const ORIGIN = 'https://localify.example.workers.dev';

function createD1Sqlite() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(MIGRATION_1);
  sqlite.exec(MIGRATION_2);

  function wrapStatement(sql, params = []) {
    return {
      bind(...nextParams) {
        return wrapStatement(sql, nextParams);
      },
      async first() {
        const row = sqlite.prepare(sql).get(...params);
        return row ? { ...row } : null;
      },
      async all() {
        const rows = sqlite.prepare(sql).all(...params);
        return { results: rows.map((r) => ({ ...r })) };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
      },
    };
  }

  return {
    sqlite,
    prepare: (sql) => wrapStatement(sql),
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function createMockR2() {
  const objects = new Map();
  return {
    objects,
    async put(key, body, opts = {}) {
      const buf = body instanceof Uint8Array ? new Uint8Array(body) : new Uint8Array(body);
      objects.set(key, { buf, contentType: opts.httpMetadata?.contentType || 'application/octet-stream' });
      return { version: 'v1', httpEtag: '"etag-1"' };
    },
    async get(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        body: entry.buf,
        size: entry.buf.byteLength,
        httpEtag: '"etag-1"',
        httpMetadata: { contentType: entry.contentType },
      };
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

async function setupHarness() {
  const db = createD1Sqlite();
  const r2 = createMockR2();
  const recoveryKey = generateOpaqueToken(32);
  const env = {
    DB: db,
    AUDIO_BUCKET: r2,
    STORAGE_PROFILE: 'r2',
    OWNER_KEY_HASH: await sha256Hex(recoveryKey),
    INSTANCE_NAME: 'localify-m4-test',
  };

  async function req(p, opts = {}) {
    const headers = new Headers(opts.headers || {});
    const method = (opts.method || 'GET').toUpperCase();
    let body;
    if (opts.body !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(opts.body);
    }
    const res = await worker.fetch(new Request(`${ORIGIN}${p}`, { method, headers, body }), env);
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, headers: res.headers };
  }

  async function loginOwner() {
    const res = await req('/api/v1/auth/login', {
      method: 'POST',
      headers: { origin: ORIGIN },
      body: { recoveryKey, deviceName: 'Owner Browser' },
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return {
      cookie,
      csrf: res.data.csrfToken,
      headers: (mut = false) => ({
        cookie,
        ...(mut ? { origin: ORIGIN, 'x-csrf-token': res.data.csrfToken } : {}),
      }),
    };
  }

  async function mintAgentToken(scopes = DEFAULT_AGENT_SCOPES, name = 'Test Agent') {
    const token = generateOpaqueToken(32);
    const id = crypto.randomUUID();
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO credentials (id, kind, token_hash, scopes_json, name, expires_at, created_at)
         VALUES (?, 'agent', ?, ?, ?, ?, ?)`,
      )
      .bind(id, await sha256Hex(token), JSON.stringify(scopes), name, now + 86_400_000, now)
      .run();
    return {
      id,
      token,
      headers: () => ({ authorization: `Bearer ${token}` }),
    };
  }

  async function seedTrack({ title, artist = 'Artist', album = 'Album', genre = 'Electronic', moods = ['focus'], bpm = 120, energy = 0.7 } = {}) {
    const mediaId = crypto.randomUUID();
    const trackId = crypto.randomUUID();
    const now = Date.now();
    const sha = await sha256Hex(`${mediaId}-${title}`);
    await db.batch([
      db
        .prepare(
          `INSERT INTO media (id, sha256, object_key, mime, codec, bytes, state, created_at)
           VALUES (?, ?, ?, 'audio/mp4', 'aac', 1024, 'active', ?)`,
        )
        .bind(mediaId, sha, `media/${mediaId}.m4a`, now),
      db
        .prepare(
          `INSERT INTO tracks (id, media_id, title, artist, album, duration_ms, genre, bpm, energy, mood_json, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 180000, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .bind(trackId, mediaId, title, artist, album, genre, bpm, energy, JSON.stringify(moods), now, now),
      db
        .prepare(
          `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
           VALUES ('track', ?, 1, 'upsert', ?)`,
        )
        .bind(trackId, now),
    ]);
    return trackId;
  }

  return { db, r2, env, req, loginOwner, mintAgentToken, seedTrack };
}

function makeDeviceEngine({ harness, authHeaders, onlineRef = { value: true } }) {
  const store = createMemorySyncStore();
  const engine = createSyncEngine({
    store,
    baseUrl: ORIGIN,
    isOnline: () => onlineRef.value,
    getAuthHeaders: (opts = {}) => authHeaders((opts.method || 'GET').toUpperCase() !== 'GET'),
    fetchFn: async (url, init) => {
      if (!onlineRef.value) throw new TypeError('Offline');
      return worker.fetch(new Request(url, init), harness.env);
    },
  });
  return { store, engine };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test('computeFractionalSortKey handles empty, head, middle, tail, and identical keys', () => {
  assert.equal(computeFractionalSortKey(null, null), 1000);
  assert.equal(computeFractionalSortKey(1000, null), 2000);
  assert.ok(computeFractionalSortKey(null, 1000) < 1000);
  assert.equal(computeFractionalSortKey(1000, 2000), 1500);
  const nudged = computeFractionalSortKey(1000, 1000);
  assert.ok(Number.isFinite(nudged) && nudged > 1000);
});

test('validateMutationsPayload rejects empty batches and >50 mutations', () => {
  assert.equal(validateMutationsPayload({ mutations: [] }).ok, false);
  const tooMany = Array.from({ length: 51 }, (_, i) => ({
    mutationId: `m-${i}`,
    type: 'playlist.create',
    entityId: crypto.randomUUID(),
    payload: { name: `P${i}` },
  }));
  assert.equal(validateMutationsPayload({ mutations: tooMany }).ok, false);
});

test('Playlist CRUD, fractional item add/move/remove, and cascade delete tombstones', async () => {
  const h = await setupHarness();
  const owner = await h.loginOwner();
  const t1 = await h.seedTrack({ title: 'First Track' });
  const t2 = await h.seedTrack({ title: 'Second Track' });
  const t3 = await h.seedTrack({ title: 'Third Track' });

  // Create playlist
  const created = await h.req('/api/v1/playlists', {
    method: 'POST',
    headers: owner.headers(true),
    body: { name: 'Road Trip', description: 'Windows down' },
  });
  assert.equal(created.status, 201);
  const plId = created.data.playlist.id;

  // Rename playlist with baseRevision
  const patched = await h.req(`/api/v1/playlists/${plId}`, {
    method: 'PATCH',
    headers: owner.headers(true),
    body: { baseRevision: 1, name: 'Night Drive' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.playlist.revision, 2);

  // Stale baseRevision -> 409
  const stale = await h.req(`/api/v1/playlists/${plId}`, {
    method: 'PATCH',
    headers: owner.headers(true),
    body: { baseRevision: 1, name: 'Stale Name' },
  });
  assert.equal(stale.status, 409);

  // Add t1, t2, insert t3 after t1
  const add1 = await h.req(`/api/v1/playlists/${plId}/items`, {
    method: 'POST',
    headers: owner.headers(true),
    body: { trackId: t1 },
  });
  const add2 = await h.req(`/api/v1/playlists/${plId}/items`, {
    method: 'POST',
    headers: owner.headers(true),
    body: { trackId: t2 },
  });
  const add3 = await h.req(`/api/v1/playlists/${plId}/items`, {
    method: 'POST',
    headers: owner.headers(true),
    body: { trackId: t3, afterItemId: add1.data.item.id },
  });
  assert.equal(add1.status, 201);
  assert.equal(add2.status, 201);
  assert.equal(add3.status, 201);
  assert.equal(add3.data.item.sort_key, 1500);

  // Move t2 to head (< 1000)
  const move2 = await h.req(`/api/v1/playlists/${plId}/items/${add2.data.item.id}`, {
    method: 'PATCH',
    headers: owner.headers(true),
    body: { baseRevision: 1, sortKey: 500 },
  });
  assert.equal(move2.status, 200);
  assert.equal(move2.data.item.revision, 2);

  // GET playlist returns sorted order: t2, t1, t3
  const detail = await h.req(`/api/v1/playlists/${plId}`, { headers: owner.headers() });
  assert.equal(detail.status, 200);
  assert.deepEqual(
    detail.data.items.map((i) => i.track_id),
    [t2, t1, t3],
  );

  // Stale move -> 409
  const staleMove = await h.req(`/api/v1/playlists/${plId}/items/${add2.data.item.id}`, {
    method: 'PATCH',
    headers: owner.headers(true),
    body: { baseRevision: 1, sortKey: 100 },
  });
  assert.equal(staleMove.status, 409);

  // Delete single item emits tombstone
  const rm3 = await h.req(`/api/v1/playlists/${plId}/items/${add3.data.item.id}`, {
    method: 'DELETE',
    headers: owner.headers(true),
  });
  assert.equal(rm3.status, 200);

  // Delete playlist cascades tombstones to remaining 2 items
  const delPl = await h.req(`/api/v1/playlists/${plId}`, {
    method: 'DELETE',
    headers: owner.headers(true),
  });
  assert.equal(delPl.status, 200);
  assert.equal(delPl.data.removedItems, 2);

  const syncRes = await h.req('/api/v1/sync?after=0&limit=100&include=entities', { headers: owner.headers() });
  assert.equal(syncRes.status, 200);
  const plDeletes = syncRes.data.changes.filter((c) => c.entity_type === 'playlist' && c.operation === 'delete');
  const itemDeletes = syncRes.data.changes.filter((c) => c.entity_type === 'playlist_item' && c.operation === 'delete');
  assert.equal(plDeletes.length, 1);
  assert.equal(itemDeletes.length, 3);
});

test('POST /api/v1/mutations: idempotency replay, mismatch 409, scopes, dependency order & remote delete wins', async () => {
  const h = await setupHarness();
  const owner = await h.loginOwner();
  const limitedAgent = await h.mintAgentToken([SCOPES.LIBRARY_READ, SCOPES.PLAYLISTS_WRITE], 'Playlist Writer');
  const trackId = await h.seedTrack({ title: 'Neon Pulse' });

  const plId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const mutCreate = `mut-create-${crypto.randomUUID()}`;
  const mutAdd = `mut-add-${crypto.randomUUID()}`;

  // Dependency chain: playlist.create -> playlist_item.add in same batch
  const batchRes = await h.req('/api/v1/mutations', {
    method: 'POST',
    headers: limitedAgent.headers(),
    body: {
      mutations: [
        { mutationId: mutCreate, type: 'playlist.create', entityId: plId, payload: { name: 'Agent Mix' } },
        { mutationId: mutAdd, type: 'playlist_item.add', entityId: itemId, payload: { playlistId: plId, trackId, sortKey: 1000 } },
      ],
    },
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.data.results[0].status, 'applied');
  assert.equal(batchRes.data.results[1].status, 'applied');

  // Exact replay returns stored receipt with replayed: true
  const replay = await h.req('/api/v1/mutations', {
    method: 'POST',
    headers: limitedAgent.headers(),
    body: {
      mutations: [
        { mutationId: mutCreate, type: 'playlist.create', entityId: plId, payload: { name: 'Agent Mix' } },
      ],
    },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.results[0].replayed, true);
  assert.equal(replay.data.results[0].status, 'applied');

  // Same mutationId with different payload -> 409 conflict
  const tampered = await h.req('/api/v1/mutations', {
    method: 'POST',
    headers: limitedAgent.headers(),
    body: {
      mutations: [
        { mutationId: mutCreate, type: 'playlist.create', entityId: plId, payload: { name: 'Tampered Name' } },
      ],
    },
  });
  assert.equal(tampered.status, 409);

  // Per-mutation scope enforcement: limitedAgent lacks tracks:delete
  const denied = await h.req('/api/v1/mutations', {
    method: 'POST',
    headers: limitedAgent.headers(),
    body: {
      mutations: [
        { mutationId: `del-${crypto.randomUUID()}`, type: 'track.delete', entityId: trackId, payload: {} },
      ],
    },
  });
  assert.equal(denied.status, 200);
  assert.equal(denied.data.results[0].status, 'error');
  assert.equal(denied.data.results[0].httpStatus, 403);

  // Owner deletes track -> subsequent offline patch returns gone (remote delete wins)
  const delRes = await h.req(`/api/v1/tracks/${trackId}`, { method: 'DELETE', headers: owner.headers(true) });
  assert.equal(delRes.status, 200);

  const patchDeleted = await h.req('/api/v1/mutations', {
    method: 'POST',
    headers: owner.headers(true),
    body: {
      mutations: [
        { mutationId: `patch-gone-${crypto.randomUUID()}`, type: 'track.patch', entityId: trackId, baseRevision: 1, payload: { title: 'Ghost Edit' } },
      ],
    },
  });
  assert.equal(patchDeleted.status, 200);
  assert.equal(patchDeleted.data.results[0].status, 'gone');
});

test('Two-device offline sync: concurrent adds keep both, concurrent reorders converge, same-field conflict preserved', async () => {
  const h = await setupHarness();
  const owner = await h.loginOwner();
  const t1 = await h.seedTrack({ title: 'Alpha', artist: 'DJ One', genre: 'House', moods: ['happy'] });
  const t2 = await h.seedTrack({ title: 'Beta', artist: 'DJ Two', genre: 'Ambient', moods: ['chill'] });
  const t3 = await h.seedTrack({ title: 'Gamma', artist: 'DJ Three', genre: 'Techno', moods: ['focus'] });

  const onlineA = { value: true };
  const onlineB = { value: true };
  const devA = makeDeviceEngine({ harness: h, authHeaders: owner.headers, onlineRef: onlineA });
  const devB = makeDeviceEngine({ harness: h, authHeaders: owner.headers, onlineRef: onlineB });

  await devA.engine.sync();
  await devB.engine.sync();

  // Device A creates playlist + adds t1
  const created = await devA.engine.createPlaylist({ name: 'Shared Mix' });
  const plId = created.playlist.id;
  await devA.engine.addTrackToPlaylist(plId, t1);
  assert.equal((await devA.engine.sync()).ok, true);
  assert.equal((await devB.engine.sync()).ok, true);

  // Both go offline
  onlineA.value = false;
  onlineB.value = false;

  // Concurrent adds: A adds t2 at sortKey 500, B adds t3 at sortKey 500 (identical key -> id tie-break)
  await devA.engine.addTrackToPlaylist(plId, t2, { sortKey: 500 });
  await devB.engine.addTrackToPlaylist(plId, t3, { sortKey: 500 });

  // Concurrent same-field metadata edit on t1
  await devA.engine.patchTrack(t1, { title: 'Alpha (Device A)' });
  await devB.engine.patchTrack(t1, { title: 'Alpha (Device B)' });

  // Reconnect A first -> wins rev 2
  onlineA.value = true;
  const syncA1 = await devA.engine.sync();
  assert.equal(syncA1.ok, true);
  assert.equal(syncA1.conflictCount, 0);

  // Reconnect B -> t3 add succeeds (keeps both t2 & t3!), t1 title edit hits conflict preserved in conflicts store
  onlineB.value = true;
  const syncB1 = await devB.engine.sync();
  assert.equal(syncB1.ok, true);
  assert.equal(syncB1.conflictCount, 1);

  const conflictsB = await devB.engine.getConflicts();
  assert.equal(conflictsB.length, 1);
  assert.equal(conflictsB[0].localPatch.title, 'Alpha (Device B)');
  assert.equal(conflictsB[0].serverSnapshot.title, 'Alpha (Device A)');

  // Both devices pull and converge to identical playlist order (t2 & t3 both kept, id tie-break)
  await devA.engine.sync();
  const listA = await devA.engine.getPlaylistTracks(plId);
  const listB = await devB.engine.getPlaylistTracks(plId);
  assert.equal(listA.length, 3);
  assert.deepEqual(
    listA.map((r) => r.item.id),
    listB.map((r) => r.item.id),
  );

  // Resolve conflict with keep_mine on Device B
  const resolved = await devB.engine.resolveConflict(conflictsB[0].id, 'keep_mine');
  assert.equal(resolved.ok, true);
  assert.equal((await devB.engine.getConflicts()).length, 0);

  await devA.engine.sync();
  const t1OnA = await devA.store.getTrack(t1);
  assert.equal(t1OnA.title, 'Alpha (Device B)');
  assert.equal(t1OnA.revision, 3);
});

test('Expired cursor (HTTP 410) triggers fresh snapshot and rebases unsynced outbox mutations', async () => {
  const h = await setupHarness();
  const owner = await h.loginOwner();
  const t1 = await h.seedTrack({ title: 'Original Title', genre: 'Lo-fi' });

  const online = { value: true };
  const dev = makeDeviceEngine({ harness: h, authHeaders: owner.headers, onlineRef: online });
  await dev.engine.sync();

  // Go offline and queue a non-overlapping genre edit (baseRevision 1)
  online.value = false;
  await dev.engine.patchTrack(t1, { genre: 'Ambient' });
  assert.equal((await dev.engine.getOutbox()).length, 1);

  // Meanwhile server edits a DIFFERENT field (artist) and advances min_sync_cursor beyond client's cursor
  const remotePatch = await h.req(`/api/v1/tracks/${t1}`, {
    method: 'PATCH',
    headers: owner.headers(true),
    body: { baseRevision: 1, artist: 'Remote Artist' },
  });
  assert.equal(remotePatch.status, 200);
  const maxCursor = (await h.db.prepare(`SELECT MAX(seq) AS m FROM changes`).first()).m;
  await h.db
    .prepare(`INSERT OR REPLACE INTO settings (key, value_json) VALUES ('min_sync_cursor', ?)`)
    .bind(JSON.stringify(Number(maxCursor) + 1))
    .run();

  // Reconnect: sync hits 410, pulls fresh snapshot, auto-rebases non-overlapping genre edit onto rev 2, and flushes!
  online.value = true;
  const res = await dev.engine.sync();
  assert.equal(res.ok, true);
  assert.equal(res.pull1.reset, true);
  assert.equal(res.conflictCount, 0);
  assert.equal(res.outboxCount, 0);

  const finalTrack = await dev.store.getTrack(t1);
  assert.equal(finalTrack.artist, 'Remote Artist');
  assert.equal(finalTrack.genre, 'Ambient');
  assert.equal(finalTrack.revision, 3);
});

test('Offline search and filtering across title, artist, album, genre, moods, BPM & energy', async () => {
  const h = await setupHarness();
  const owner = await h.loginOwner();
  await h.seedTrack({ title: 'Sunrise Dub', artist: 'Kael', album: 'Morning Tapes', genre: 'Dub', moods: ['chill', 'warm'], bpm: 92, energy: 0.35 });
  await h.seedTrack({ title: 'Overdrive', artist: 'Vex', album: 'Night City', genre: 'Synthwave', moods: ['energetic', 'focus'], bpm: 138, energy: 0.92 });

  const dev = makeDeviceEngine({ harness: h, authHeaders: owner.headers });
  await dev.engine.sync();

  assert.equal((await dev.engine.searchTracks('morning')).length, 1);
  assert.equal((await dev.engine.searchTracks('warm')).length, 1);
  assert.equal((await dev.engine.searchTracks('', { genre: 'synthwave' })).length, 1);
  assert.equal((await dev.engine.searchTracks('', { mood: 'focus', minBpm: 130 })).length, 1);
  assert.equal((await dev.engine.searchTracks('', { maxEnergy: 0.5 })).length, 1);
});

test('an offline sync attempt does not block the next reconnect', async () => {
  const store = createMemorySyncStore();
  await store.replaceSnapshot({ libraryId: 'lib', cursor: 1 });
  let online = false;
  const engine = createSyncEngine({
    store,
    isOnline: () => online,
    fetchFn: async () => Response.json({ changes: [], nextCursor: 2 }),
  });
  assert.equal((await engine.sync()).offline, true);
  online = true;
  assert.equal((await engine.sync()).cursor, 2);
});
