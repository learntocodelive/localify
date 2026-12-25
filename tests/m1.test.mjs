import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import worker from '../apps/worker/src/index.js';
import { checkUploadQuota, getUsageSnapshot } from '../apps/worker/src/usage.js';
import { generateOpaqueToken, sha256Hex } from '../packages/auth/index.js';
import { DEFAULT_AGENT_SCOPES } from '../packages/contracts/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_1 = fs.readFileSync(path.resolve(__dirname, '../migrations/0001_initial.sql'), 'utf8');
const MIGRATION_2 = fs.readFileSync(path.resolve(__dirname, '../migrations/0002_upload_details.sql'), 'utf8');

/** Minimal Cloudflare D1-compatible wrapper around Node 24's built-in SQLite DatabaseSync. */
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
    prepare(sql) {
      return wrapStatement(sql);
    },
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const s of stmts) results.push(await s.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

/** Minimal Cloudflare R2 binding mock supporting Range reads. */
function createMockR2() {
  const objects = new Map();
  return {
    objects,
    async put(key, body, opts = {}) {
      const buf = body instanceof Uint8Array ? body : new Uint8Array(body);
      objects.set(key, { buf, contentType: opts.httpMetadata?.contentType || 'application/octet-stream' });
      return { version: 'v1', httpEtag: '"mock-etag"' };
    },
    async get(key, opts) {
      const entry = objects.get(key);
      if (!entry) return null;
      const rangeHeader = opts?.range?.get?.('range');
      if (rangeHeader) {
        const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = Number.parseInt(m[1], 10);
          const end = m[2] ? Math.min(entry.buf.byteLength - 1, Number.parseInt(m[2], 10)) : entry.buf.byteLength - 1;
          const slice = entry.buf.subarray(start, end + 1);
          return {
            body: slice,
            size: entry.buf.byteLength,
            httpEtag: '"mock-etag"',
            httpMetadata: { contentType: entry.contentType },
            range: { offset: start, length: slice.byteLength },
          };
        }
      }
      return {
        body: entry.buf,
        size: entry.buf.byteLength,
        httpEtag: '"mock-etag"',
        httpMetadata: { contentType: entry.contentType },
      };
    },
    async head(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return { size: entry.buf.byteLength, httpEtag: '"mock-etag"', httpMetadata: { contentType: entry.contentType } };
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

const ORIGIN = 'https://localify.example.workers.dev';

async function createTestEnv(overrides = {}) {
  const recoveryKey = generateOpaqueToken(32);
  const recoveryHash = await sha256Hex(recoveryKey);
  const db = createD1Sqlite();
  const r2 = createMockR2();
  const env = {
    INSTANCE_NAME: 'localify-test',
    STORAGE_PROFILE: 'r2',
    STORAGE_HARD_CAP_MIB: '10', // 10 MiB for easy quota testing
    MONTHLY_WRITE_LIMIT: '100',
    MONTHLY_READ_LIMIT: '1000',
    OWNER_KEY_HASH: recoveryHash,
    DB: db,
    AUDIO_BUCKET: r2,
    ...overrides,
  };
  return { env, db, r2, recoveryKey };
}

function cookieFromSetCookie(res) {
  const raw = res.headers.get('set-cookie');
  assert.ok(raw, 'Expected Set-Cookie header');
  assert.match(raw, /^__Host-session=/);
  assert.match(raw, /Secure/);
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /SameSite=Strict/);
  return raw.split(';')[0];
}

test('health endpoint reports live DB and storage configuration', async () => {
  const { env } = await createTestEnv();
  const res = await worker.fetch(new Request(`${ORIGIN}/api/v1/health`), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.dbOk, true);
  assert.equal(data.storageProfile, 'r2');
  assert.equal(data.authConfigured, true);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('login rejects cross-origin requests and invalid recovery keys', async () => {
  const { env, recoveryKey } = await createTestEnv();

  const crossOrigin = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey }),
    }),
    env,
  );
  assert.equal(crossOrigin.status, 403);

  const badLogin = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey: 'x'.repeat(43) }),
    }),
    env,
  );
  assert.equal(badLogin.status, 401);
});

test('recovery-key login issues strict __Host-session cookie and rotates CSRF on session GET', async () => {
  const { env, recoveryKey } = await createTestEnv();

  const loginRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey, deviceName: 'iPhone Test' }),
    }),
    env,
  );
  assert.equal(loginRes.status, 200);
  const cookie1 = cookieFromSetCookie(loginRes);
  const loginBody = await loginRes.json();
  assert.ok(loginBody.csrfToken);
  assert.equal(loginBody.session.name, 'iPhone Test');

  const sessRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/session`, { headers: { cookie: cookie1 } }),
    env,
  );
  assert.equal(sessRes.status, 200);
  const sessBody = await sessRes.json();
  assert.ok(sessBody.libraryId);
  assert.notEqual(sessBody.csrfToken, loginBody.csrfToken);
});

test('re-login rotates presented session cookie and revokes old session', async () => {
  const { env, recoveryKey } = await createTestEnv();
  const login1 = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey, deviceName: 'iPhone Test' }),
    }),
    env,
  );
  const cookie1 = cookieFromSetCookie(login1);

  const login2 = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: cookie1, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey, deviceName: 'Laptop Test' }),
    }),
    env,
  );
  assert.equal(login2.status, 200);
  cookieFromSetCookie(login2);

  const oldSessCheck = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/session`, { headers: { cookie: cookie1 } }),
    env,
  );
  assert.equal(oldSessCheck.status, 401);
});

test('device list and revoke work with CSRF enforcement', async () => {
  const { env, recoveryKey } = await createTestEnv();
  const loginA = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey, deviceName: 'Laptop Test' }),
    }),
    env,
  );
  const cookieA = cookieFromSetCookie(loginA);
  const bodyA = await loginA.json();

  const loginB = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey, deviceName: 'Tablet Test' }),
    }),
    env,
  );
  const cookieB = cookieFromSetCookie(loginB);
  const bodyB = await loginB.json();

  const devicesRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/devices`, { headers: { cookie: cookieA } }),
    env,
  );
  assert.equal(devicesRes.status, 200);
  assert.equal((await devicesRes.json()).devices.length, 2);

  const revokeRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/devices/${bodyB.session.id}`, {
      method: 'DELETE',
      headers: { origin: ORIGIN, cookie: cookieA, 'x-csrf-token': bodyA.csrfToken },
    }),
    env,
  );
  assert.equal(revokeRes.status, 200);

  const afterRevoke = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/session`, { headers: { cookie: cookieB } }),
    env,
  );
  assert.equal(afterRevoke.status, 401);
});

test('logout requires CSRF token, clears cookie, and revokes session', async () => {
  const { env, recoveryKey } = await createTestEnv();
  const loginRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey, deviceName: 'Laptop Test' }),
    }),
    env,
  );
  const cookie = cookieFromSetCookie(loginRes);
  const { csrfToken } = await loginRes.json();

  const noCsrf = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie },
    }),
    env,
  );
  assert.equal(noCsrf.status, 403);

  const logoutRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-csrf-token': csrfToken },
    }),
    env,
  );
  assert.equal(logoutRes.status, 200);
  assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/);

  const afterLogout = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/session`, { headers: { cookie } }),
    env,
  );
  assert.equal(afterLogout.status, 401);
});

test('scoped agent Bearer token enforces least-privilege scopes', async () => {
  const { env, db } = await createTestEnv();
  const agentToken = generateOpaqueToken(32);
  const agentHash = await sha256Hex(agentToken);
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO credentials (id, kind, token_hash, scopes_json, name, expires_at, created_at)
       VALUES (?, 'agent', ?, ?, 'music-cli test', ?, ?)`,
    )
    .bind(crypto.randomUUID(), agentHash, JSON.stringify(DEFAULT_AGENT_SCOPES), now + 60_000, now)
    .run();

  // Allowed: library:read
  const libRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/library`, { headers: { authorization: `Bearer ${agentToken}` } }),
    env,
  );
  assert.equal(libRes.status, 200);

  // Denied: admin scope (usage & devices)
  const usageRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/usage`, { headers: { authorization: `Bearer ${agentToken}` } }),
    env,
  );
  assert.equal(usageRes.status, 403);

  const devRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/devices`, { headers: { authorization: `Bearer ${agentToken}` } }),
    env,
  );
  assert.equal(devRes.status, 403);

  // Denied: media:read not in DEFAULT_AGENT_SCOPES
  const mediaRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/media/some-media-id`, { headers: { authorization: `Bearer ${agentToken}` } }),
    env,
  );
  assert.equal(mediaRes.status, 403);
});

test('library snapshot, incremental sync, expired cursor 410, and Range media proxy with usage accounting', async () => {
  const { env, db, r2, recoveryKey } = await createTestEnv();
  const now = Date.now();
  const mediaId = crypto.randomUUID();
  const trackId = crypto.randomUUID();
  const audioBytes = new Uint8Array(4096).map((_, i) => i & 0xff);
  await r2.put(`media/${mediaId}.m4a`, audioBytes, { httpMetadata: { contentType: 'audio/mp4' } });

  await db
    .prepare(
      `INSERT INTO media (id, sha256, object_key, mime, codec, bytes, state, created_at)
       VALUES (?, ?, ?, 'audio/mp4', 'aac', ?, 'active', ?)`,
    )
    .bind(mediaId, 'a'.repeat(64), `media/${mediaId}.m4a`, audioBytes.byteLength, now)
    .run();
  await db
    .prepare(
      `INSERT INTO tracks (id, media_id, title, artist, duration_ms, revision, created_at, updated_at)
       VALUES (?, ?, 'Test Song', 'Test Artist', 12000, 1, ?, ?)`,
    )
    .bind(trackId, mediaId, now, now)
    .run();
  await db
    .prepare(
      `INSERT INTO changes (entity_type, entity_id, revision, operation, changed_at)
       VALUES ('track', ?, 1, 'upsert', ?)`,
    )
    .bind(trackId, now)
    .run();

  // Login
  const loginRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey }),
    }),
    env,
  );
  const cookie = cookieFromSetCookie(loginRes);

  // Library snapshot
  const libRes = await worker.fetch(new Request(`${ORIGIN}/api/v1/library`, { headers: { cookie } }), env);
  assert.equal(libRes.status, 200);
  const lib = await libRes.json();
  assert.equal(lib.tracks.length, 1);
  assert.equal(lib.tracks[0].title, 'Test Song');
  assert.equal(lib.cursor, 1);

  // Sync incremental
  const syncRes = await worker.fetch(new Request(`${ORIGIN}/api/v1/sync?after=0&limit=50`, { headers: { cookie } }), env);
  assert.equal(syncRes.status, 200);
  const sync = await syncRes.json();
  assert.equal(sync.changes.length, 1);
  assert.equal(sync.nextCursor, 1);

  // Expired cursor -> 410
  await db
    .prepare(`INSERT INTO settings (key, value_json) VALUES ('min_sync_cursor', '5')`)
    .run();
  const expiredRes = await worker.fetch(new Request(`${ORIGIN}/api/v1/sync?after=1`, { headers: { cookie } }), env);
  assert.equal(expiredRes.status, 410);

  // Media Range GET -> 206 + read_ops & egress_bytes accounting
  const rangeRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/media/${mediaId}`, {
      headers: { cookie, range: 'bytes=100-199' },
    }),
    env,
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 100-199/${audioBytes.byteLength}`);
  assert.deepEqual(new Uint8Array(await rangeRes.arrayBuffer()), audioBytes.subarray(100, 200));

  const snap = await getUsageSnapshot(db, env);
  assert.equal(snap.storage.mediaBytes, audioBytes.byteLength);
  assert.equal(snap.operations.readOps, 1);
  assert.equal(snap.operations.egressBytes, 100);
});

test('quota guard warns at 80%, blocks at 90% (507), and fails closed on D1 error (503)', async () => {
  const { env, db } = await createTestEnv(); // 10 MiB cap -> stop at 9 MiB
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO media (id, sha256, object_key, mime, codec, bytes, state, created_at)
       VALUES ('m1', ?, 'media/m1.m4a', 'audio/mp4', 'aac', ?, 'active', ?)`,
    )
    .bind('b'.repeat(64), Math.round(8.2 * 1024 * 1024), now)
    .run();

  const warnSnap = await getUsageSnapshot(db, env, now);
  assert.equal(warnSnap.storage.warning, true);
  assert.equal(warnSnap.storage.uploadsBlocked, false);

  const denied = await checkUploadQuota(db, env, 1 * 1024 * 1024, now);
  assert.equal(denied.allowed, false);
  assert.equal(denied.status, 507);
  assert.equal(denied.code, 'QUOTA_EXCEEDED');

  const brokenDb = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error('D1 down'); }, all: async () => { throw new Error('D1 down'); } }), first: async () => { throw new Error('D1 down'); }, all: async () => { throw new Error('D1 down'); } }) };
  const failClosed = await checkUploadQuota(brokenDb, env, 1024, now);
  assert.equal(failClosed.allowed, false);
  assert.equal(failClosed.status, 503);
  assert.equal(failClosed.code, 'USAGE_UNAVAILABLE');
});
