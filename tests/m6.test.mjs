import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import worker from '../apps/worker/src/index.js';
import { generateOpaqueToken, sha256Hex } from '../packages/auth/index.js';
import {
  DEFAULT_AGENT_SCOPES,
  SCOPES,
  TOMBSTONE_RETENTION_MS,
} from '../packages/contracts/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const BACKUP_SCRIPT = path.join(ROOT_DIR, 'scripts', 'backup.mjs');
const RESTORE_SCRIPT = path.join(ROOT_DIR, 'scripts', 'restore.mjs');
const MIGRATION_1 = fs.readFileSync(path.join(ROOT_DIR, 'migrations', '0001_initial.sql'), 'utf8');
const MIGRATION_2 = fs.readFileSync(path.join(ROOT_DIR, 'migrations', '0002_upload_details.sql'), 'utf8');
const ORIGIN = 'https://localify.example.workers.dev';

// Minimal valid RIFF....WEBP header (12 bytes)
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46,
  0x04, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50,
]);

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
        return {
          success: true,
          meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
        };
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
      objects.set(key, {
        buf,
        contentType: opts.httpMetadata?.contentType || 'application/octet-stream',
      });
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

async function setupHarness({ origin = ORIGIN, insecureDevCookie = false } = {}) {
  const db = createD1Sqlite();
  const r2 = createMockR2();
  const recoveryKey = generateOpaqueToken(32);
  const env = {
    DB: db,
    AUDIO_BUCKET: r2,
    STORAGE_PROFILE: 'r2',
    OWNER_KEY_HASH: await sha256Hex(recoveryKey),
    INSTANCE_NAME: 'localify-m6-test',
    ...(insecureDevCookie ? { ALLOW_INSECURE_DEV_COOKIE: 'true' } : {}),
  };

  async function req(p, opts = {}) {
    const headers = new Headers(opts.headers || {});
    const method = (opts.method || 'GET').toUpperCase();
    let body;
    if (opts.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(opts.json);
    } else if (opts.body !== undefined) {
      body = opts.body;
    }
    const res = await worker.fetch(new Request(`${origin}${p}`, { method, headers, body }), env);
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.arrayBuffer();
    return { status: res.status, headers: res.headers, data };
  }

  async function loginOwner() {
    const res = await req('/api/v1/auth/login', {
      method: 'POST',
      headers: { origin },
      json: { recoveryKey, deviceName: 'Owner Browser' },
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const csrfToken = res.data.csrfToken;
    return {
      cookie,
      csrfToken,
      headers: { cookie, origin, 'x-csrf-token': csrfToken },
    };
  }

  async function createAgentToken(scopes, name = 'Test Agent') {
    const token = generateOpaqueToken(32);
    const nowMs = Date.now();
    await db
      .prepare(
        `INSERT INTO credentials (id, kind, token_hash, csrf_token_hash, scopes_json, name, expires_at, created_at, last_used_at)
         VALUES (?, 'agent', ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), await sha256Hex(token), JSON.stringify(scopes), name, nowMs + 86_400_000, nowMs, nowMs)
      .run();
    return token;
  }

  async function uploadTrack(owner, { title, artist, album = 'Album X', audioBytes, withArtwork = false, playlistId = null }) {
    const sha256 = await sha256Hex(audioBytes);
    const createRes = await req('/api/v1/uploads', {
      method: 'POST',
      headers: owner.headers,
      json: { sha256, bytes: audioBytes.byteLength, title, artist, durationMs: 180_000 },
    });
    assert.ok(createRes.status === 200 || createRes.status === 201);
    const uploadId = createRes.data.upload.id;

    if (!createRes.data.dedupReusedMedia) {
      const putAudio = await req(`/api/v1/uploads/${uploadId}/audio`, {
        method: 'PUT',
        headers: owner.headers,
        body: audioBytes,
      });
      assert.equal(putAudio.status, 200);
    }

    if (withArtwork) {
      const putArt = await req(`/api/v1/uploads/${uploadId}/artwork`, {
        method: 'PUT',
        headers: { ...owner.headers, 'content-type': 'image/webp' },
        body: VALID_WEBP,
      });
      assert.equal(putArt.status, 200);
    }

    const commitRes = await req(`/api/v1/uploads/${uploadId}/commit`, {
      method: 'POST',
      headers: owner.headers,
      json: {
        title,
        artist,
        album,
        durationMs: 180_000,
        genre: 'Electronic',
        moods: ['focus', 'night'],
        playlistId,
      },
    });
    assert.equal(commitRes.status, 201);
    return commitRes.data;
  }

  return { db, r2, env, recoveryKey, req, loginOwner, createAgentToken, uploadTrack };
}

function runNodeScript(scriptPath, args, { stdinData = null, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (stdinData !== null) child.stdin.write(stdinData);
    child.stdin.end();
  });
}

async function startWorkerHttpServer(harness) {
  const server = http.createServer(async (inReq, outRes) => {
    const chunks = [];
    for await (const c of inReq) chunks.push(c);
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const url = `http://127.0.0.1:${server.address().port}${inReq.url}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(inReq.headers)) {
      if (v === undefined) continue;
      headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
    }
    const res = await worker.fetch(
      new Request(url, {
        method: inReq.method,
        headers,
        body: inReq.method === 'GET' || inReq.method === 'HEAD' ? undefined : body,
      }),
      harness.env,
    );
    outRes.statusCode = res.status;
    res.headers.forEach((v, k) => outRes.setHeader(k, v));
    const buf = Buffer.from(await res.arrayBuffer());
    outRes.end(buf);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test('M6 health reports milestone 6', async () => {
  const h = await setupHarness();
  const res = await h.req('/api/v1/health');
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.milestone, 6);
  assert.equal(res.data.dbOk, true);
});

test('M6 GET /api/v1/export enforces admin auth and strictly excludes secrets/internal tables', async () => {
  const h = await setupHarness();

  // 401 unauthenticated
  const unauth = await h.req('/api/v1/export');
  assert.equal(unauth.status, 401);

  // 403 non-admin agent token
  const agentToken = await h.createAgentToken(DEFAULT_AGENT_SCOPES, 'Read/Upload Agent');
  const forbidden = await h.req('/api/v1/export', {
    headers: { authorization: `Bearer ${agentToken}` },
  });
  assert.equal(forbidden.status, 403);

  const owner = await h.loginOwner();
  await h.uploadTrack(owner, {
    title: 'Night Signal',
    artist: 'Localify',
    audioBytes: new TextEncoder().encode('audio-bytes-track-1'),
    withArtwork: true,
  });

  // Seed sensitive/internal rows that must NEVER appear in export
  const nowMs = Date.now();
  await h.db
    .prepare(
      `INSERT INTO pairings (id, device_secret_hash, user_code_hash, device_name, requested_scopes_json, state, expires_at, created_at)
       VALUES (?, ?, ?, 'Pending Agent', '["library:read"]', 'pending', ?, ?)`,
    )
    .bind(crypto.randomUUID(), await sha256Hex('super-secret-device'), await sha256Hex('ABCD2345'), nowMs + 60_000, nowMs)
    .run();
  await h.db
    .prepare(
      `INSERT INTO gc_jobs (id, object_key, state, retry_at, attempts, created_at)
       VALUES (?, 'media/orphan.m4a', 'pending', ?, 0, ?)`,
    )
    .bind(crypto.randomUUID(), nowMs, nowMs)
    .run();
  await h.db
    .prepare(`INSERT OR REPLACE INTO settings (key, value_json) VALUES ('owner_secret_token', '"DO_NOT_LEAK"')`)
    .run();
  await h.db
    .prepare(`INSERT OR REPLACE INTO settings (key, value_json) VALUES ('b2_application_key', '"DO_NOT_LEAK_2"')`)
    .run();
  await h.db
    .prepare(`INSERT OR REPLACE INTO settings (key, value_json) VALUES ('theme_preference', '"dark"')`)
    .run();
  await h.db
    .prepare(`INSERT OR REPLACE INTO settings (key, value_json) VALUES ('library_id', ?)`)
    .bind(JSON.stringify('lib-test-123'))
    .run();

  // 200 owner export
  const exp = await h.req('/api/v1/export', { headers: owner.headers });
  assert.equal(exp.status, 200);
  const d = exp.data;
  assert.equal(d.version, 1);
  assert.ok(typeof d.exportedAt === 'string' && d.exportedAt.length > 0);
  assert.equal(d.libraryId, 'lib-test-123');
  assert.ok(d.cursor >= 1);
  assert.equal(d.media.length, 1);
  assert.equal(d.artwork.length, 1);
  assert.equal(d.tracks.length, 1);
  assert.equal(d.settings.theme_preference, 'dark');

  // Strict exclusion checks
  for (const forbiddenKey of ['credentials', 'pairings', 'mutations', 'uploads', 'gc_jobs', 'gcJobs']) {
    assert.equal(forbiddenKey in d, false, `Export must exclude ${forbiddenKey}`);
  }
  const serialized = JSON.stringify(d);
  assert.equal(serialized.includes('DO_NOT_LEAK'), false);
  assert.equal(serialized.includes('owner_secret_token'), false);
  assert.equal(serialized.includes('b2_application_key'), false);
  assert.equal(serialized.includes(h.recoveryKey), false);
  assert.equal(serialized.includes(h.env.OWNER_KEY_HASH), false);
  assert.equal(serialized.includes(agentToken), false);
  assert.equal(serialized.includes('device_secret_hash'), false);

  // Admin-scoped Bearer token also allowed
  const adminAgentToken = await h.createAgentToken([SCOPES.ADMIN], 'Backup Agent');
  const adminExp = await h.req('/api/v1/export', {
    headers: { authorization: `Bearer ${adminAgentToken}` },
  });
  assert.equal(adminExp.status, 200);
  assert.equal(adminExp.data.version, 1);
});

test('M6 full backup -> restore into brand-new empty DB is idempotent and preserves fractional ordering', async () => {
  const src = await setupHarness();
  const srcOwner = await src.loginOwner();

  const plRes = await src.req('/api/v1/playlists', {
    method: 'POST',
    headers: srcOwner.headers,
    json: { name: 'Road Trip', description: 'Offline favorites' },
  });
  assert.equal(plRes.status, 201);
  const playlistId = plRes.data.playlist.id;

  const t1 = await src.uploadTrack(srcOwner, {
    title: 'Track One',
    artist: 'Artist A',
    audioBytes: new TextEncoder().encode('audio-one-11111'),
    withArtwork: true,
    playlistId,
  });
  const t2 = await src.uploadTrack(srcOwner, {
    title: 'Track Two',
    artist: 'Artist B',
    audioBytes: new TextEncoder().encode('audio-two-22222'),
    playlistId,
  });
  const t3 = await src.uploadTrack(srcOwner, {
    title: 'Track Three',
    artist: 'Artist C',
    audioBytes: new TextEncoder().encode('audio-three-33333'),
    playlistId,
  });

  // Reorder track 3 between track 1 (1000) and track 2 (2000) -> fractional sort_key 1500
  const moveRes = await src.req(`/api/v1/playlists/${playlistId}/items/${t3.playlistItem.id}`, {
    method: 'PATCH',
    headers: srcOwner.headers,
    json: { baseRevision: 1, sortKey: 1500 },
  });
  assert.equal(moveRes.status, 200);

  // Add a soft-deleted track to verify tombstones restore without emitting active upsert changes
  const deleted = await src.uploadTrack(srcOwner, {
    title: 'Deleted Track',
    artist: 'Ghost',
    audioBytes: new TextEncoder().encode('audio-ghost-99999'),
  });
  const delRes = await src.req(`/api/v1/tracks/${deleted.track.id}`, {
    method: 'DELETE',
    headers: srcOwner.headers,
  });
  assert.equal(delRes.status, 200);

  // Set high min_sync_cursor in source DB; restore must skip it on target DB
  await src.db
    .prepare(`INSERT OR REPLACE INTO settings (key, value_json) VALUES ('min_sync_cursor', '9999')`)
    .run();

  const expRes = await src.req('/api/v1/export', { headers: srcOwner.headers });
  assert.equal(expRes.status, 200);
  const backup = expRes.data;

  // Brand-new empty destination database
  const dst = await setupHarness();
  const dstOwner = await dst.loginOwner();

  // Auth/CSRF/validation guards on restore
  assert.equal((await dst.req('/api/v1/admin/restore', { method: 'POST', json: backup })).status, 401);
  const nonAdmin = await dst.createAgentToken(DEFAULT_AGENT_SCOPES);
  assert.equal(
    (await dst.req('/api/v1/admin/restore', {
      method: 'POST',
      headers: { authorization: `Bearer ${nonAdmin}` },
      json: backup,
    })).status,
    403,
  );
  assert.equal(
    (await dst.req('/api/v1/admin/restore', {
      method: 'POST',
      headers: { cookie: dstOwner.cookie, origin: ORIGIN },
      json: backup,
    })).status,
    403,
  );
  assert.equal(
    (await dst.req('/api/v1/admin/restore', {
      method: 'POST',
      headers: dstOwner.headers,
      json: { version: 2, tracks: [] },
    })).status,
    400,
  );

  // First restore
  const restore1 = await dst.req('/api/v1/admin/restore', {
    method: 'POST',
    headers: dstOwner.headers,
    json: backup,
  });
  assert.equal(restore1.status, 200);
  assert.deepEqual(restore1.data, {
    ok: true,
    restored: {
      media: 4,
      artwork: 1,
      tracks: 4,
      playlists: 1,
      playlistItems: 3,
    },
  });

  // Verify library & fractional playlist order in destination DB
  const lib = await dst.req('/api/v1/library', { headers: dstOwner.headers });
  assert.equal(lib.status, 200);
  assert.equal(lib.data.tracks.length, 3); // deleted track excluded from active library
  assert.equal(lib.data.playlists.length, 1);
  assert.deepEqual(
    lib.data.playlistItems.map((i) => [i.track_id, Number(i.sort_key)]),
    [
      [t1.track.id, 1000],
      [t3.track.id, 1500],
      [t2.track.id, 2000],
    ],
  );

  // Verify sync changes were emitted for active restored entities (not deleted track)
  const sync1 = await dst.req('/api/v1/sync?after=0&limit=100', { headers: dstOwner.headers });
  assert.equal(sync1.status, 200);
  const trackChanges = sync1.data.changes.filter((c) => c.entity_type === 'track');
  assert.equal(trackChanges.length, 3);
  assert.ok(!trackChanges.some((c) => c.entity_id === deleted.track.id));
  const changeCountAfterFirst = sync1.data.changes.length;

  // Verify source's min_sync_cursor=9999 was NOT copied into destination DB
  const floorRow = await dst.db.prepare(`SELECT value_json FROM settings WHERE key = 'min_sync_cursor'`).first();
  assert.equal(floorRow, null);

  // Idempotent second restore produces zero duplicates and zero new changes
  const adminBearer = await dst.createAgentToken([SCOPES.ADMIN], 'Restore Agent');
  const restore2 = await dst.req('/api/v1/admin/restore', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminBearer}` },
    json: backup,
  });
  assert.equal(restore2.status, 200);
  assert.deepEqual(restore2.data, {
    ok: true,
    restored: {
      media: 0,
      artwork: 0,
      tracks: 0,
      playlists: 0,
      playlistItems: 0,
    },
  });

  const sync2 = await dst.req('/api/v1/sync?after=0&limit=100', { headers: dstOwner.headers });
  assert.equal(sync2.data.changes.length, changeCountAfterFirst);
});

test('M6 GC prunes expired pairings, >90-day changes & mutations, advances min_sync_cursor, and returns 410 on stale cursor', async () => {
  const h = await setupHarness();
  const owner = await h.loginOwner();
  const nowMs = Date.now();
  const oldMs = nowMs - TOMBSTONE_RETENTION_MS - 60_000;

  // Expired & active pairings
  const expiredPairingId = crypto.randomUUID();
  const activePairingId = crypto.randomUUID();
  await h.db
    .prepare(
      `INSERT INTO pairings (id, device_secret_hash, user_code_hash, device_name, requested_scopes_json, state, expires_at, created_at)
       VALUES (?, ?, ?, 'Expired', '["library:read"]', 'pending', ?, ?)`,
    )
    .bind(expiredPairingId, 'h1', 'c1', nowMs - 1000, nowMs - 300_000)
    .run();
  await h.db
    .prepare(
      `INSERT INTO pairings (id, device_secret_hash, user_code_hash, device_name, requested_scopes_json, state, expires_at, created_at)
       VALUES (?, ?, ?, 'Active', '["library:read"]', 'pending', ?, ?)`,
    )
    .bind(activePairingId, 'h2', 'c2', nowMs + 300_000, nowMs)
    .run();

  // Old (>90d) & fresh changes
  await h.db
    .prepare(`INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at) VALUES ('track', 'old-1', 1, 'delete', ?)`)
    .bind(oldMs)
    .run();
  await h.db
    .prepare(`INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at) VALUES ('track', 'old-2', 1, 'delete', ?)`)
    .bind(oldMs + 1000)
    .run();
  const freshInsert = await h.db
    .prepare(`INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at) VALUES ('track', 'fresh-1', 1, 'upsert', ?)`)
    .bind(nowMs)
    .run();
  const freshSeq = Number(freshInsert.meta.last_row_id);

  // Old (>90d) & fresh mutation receipts
  await h.db
    .prepare(`INSERT INTO mutations (actor_id, mutation_id, request_hash, result_json, created_at) VALUES ('a1', 'old-mut', 'h', '{}', ?)`)
    .bind(oldMs)
    .run();
  await h.db
    .prepare(`INSERT INTO mutations (actor_id, mutation_id, request_hash, result_json, created_at) VALUES ('a1', 'fresh-mut', 'h', '{}', ?)`)
    .bind(nowMs)
    .run();

  const gcRes = await h.req('/api/v1/admin/gc', {
    method: 'POST',
    headers: owner.headers,
  });
  assert.equal(gcRes.status, 200);
  assert.equal(gcRes.data.ok, true);
  assert.equal(gcRes.data.prunedPairings, 1);
  assert.equal(gcRes.data.prunedChanges, 2);
  assert.equal(gcRes.data.prunedMutations, 1);
  assert.equal(gcRes.data.minSyncCursor, freshSeq);

  // Verify surviving rows
  const pairingsLeft = await h.db.prepare(`SELECT id FROM pairings`).all();
  assert.deepEqual(pairingsLeft.results.map((r) => r.id), [activePairingId]);
  const changesLeft = await h.db.prepare(`SELECT entity_id FROM changes`).all();
  assert.deepEqual(changesLeft.results.map((r) => r.entity_id), ['fresh-1']);
  const mutsLeft = await h.db.prepare(`SELECT mutation_id FROM mutations`).all();
  assert.deepEqual(mutsLeft.results.map((r) => r.mutation_id), ['fresh-mut']);

  // Stale cursor receives 410 GONE; fresh cursor succeeds with 200
  const staleSync = await h.req('/api/v1/sync?after=1', { headers: owner.headers });
  assert.equal(staleSync.status, 410);
  assert.equal(staleSync.data.error.code, 'GONE');

  const freshSync = await h.req(`/api/v1/sync?after=${freshSeq}`, { headers: owner.headers });
  assert.equal(freshSync.status, 200);
});

test('M6 backup.mjs and restore.mjs CLI scripts work end-to-end with --with-media and --dry-run', async () => {
  const src = await setupHarness({ insecureDevCookie: true });
  const srcOwner = await src.loginOwner();
  await src.uploadTrack(srcOwner, {
    title: 'CLI Backup Track',
    artist: 'Tester',
    audioBytes: new TextEncoder().encode('fake-m4a-payload-for-cli-backup'),
    withArtwork: true,
  });

  const srcServer = await startWorkerHttpServer(src);
  const dst = await setupHarness({ insecureDevCookie: true });
  const dstServer = await startWorkerHttpServer(dst);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localify-m6-cli-'));
  const backupDir = path.join(tmpDir, 'bak');
  const emptyConfigDir = path.join(tmpDir, 'no-cli-creds');

  try {
    // 1. Backup with stdin recovery key (never leaked to stdout/stderr) and --with-media
    const bakRun = await runNodeScript(
      BACKUP_SCRIPT,
      ['--url', srcServer.baseUrl, '--out', backupDir, '--with-media'],
      { stdinData: `${src.recoveryKey}\n`, env: { LOCALIFY_CONFIG_DIR: emptyConfigDir } },
    );
    assert.equal(bakRun.code, 0, bakRun.stderr);
    assert.equal(bakRun.stdout.includes(src.recoveryKey), false);
    assert.equal(bakRun.stderr.includes(src.recoveryKey), false);

    const backupJsonPath = path.join(backupDir, 'backup.json');
    assert.ok(fs.existsSync(backupJsonPath));
    const stat = fs.statSync(backupJsonPath);
    assert.equal(stat.mode & 0o077, 0, 'backup.json must be mode 0600');
    assert.equal(fs.readdirSync(path.join(backupDir, 'media')).length, 1);
    assert.equal(fs.readdirSync(path.join(backupDir, 'artwork')).length, 1);

    // 2. Restore --dry-run validates without mutating target DB
    const dryRun = await runNodeScript(
      RESTORE_SCRIPT,
      ['--from', backupDir, '--with-media', '--dry-run'],
      { env: { LOCALIFY_CONFIG_DIR: emptyConfigDir } },
    );
    assert.equal(dryRun.code, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /Dry run:/);
    assert.match(dryRun.stdout, /tracks=1/);
    const dstCountBefore = await dst.db.prepare(`SELECT COUNT(*) AS cnt FROM tracks`).first();
    assert.equal(Number(dstCountBefore.cnt), 0);

    // 3. Restore into empty target instance
    const resRun = await runNodeScript(
      RESTORE_SCRIPT,
      ['--from', backupDir, '--url', dstServer.baseUrl, '--with-media'],
      { stdinData: `${dst.recoveryKey}\n`, env: { LOCALIFY_CONFIG_DIR: emptyConfigDir } },
    );
    assert.equal(resRun.code, 0, resRun.stderr);
    assert.match(resRun.stdout, /restored: media=1, artwork=1, tracks=1/);
    assert.match(resRun.stdout, /missingRemote=1/);
    assert.equal(resRun.stdout.includes(dst.recoveryKey), false);

    const dstCountAfter = await dst.db.prepare(`SELECT COUNT(*) AS cnt FROM tracks`).first();
    assert.equal(Number(dstCountAfter.cnt), 1);
  } finally {
    await srcServer.close();
    await dstServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
