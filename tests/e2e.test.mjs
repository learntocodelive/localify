import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import worker from '../apps/worker/src/index.js';
import { generateOpaqueToken, sha256Hex } from '../packages/auth/index.js';
import { DEFAULT_AGENT_SCOPES } from '../packages/contracts/index.js';
import { createStorageAdapter } from '../packages/storage/index.js';
import { createMemorySyncStore, createSyncEngine } from '../packages/sync/index.js';
import { uploadTrackFromBrowser } from '../apps/web/public/ui/kit/upload.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'apps', 'web', 'public');
const MIGRATION_1 = fs.readFileSync(path.join(ROOT_DIR, 'migrations', '0001_initial.sql'), 'utf8');
const MIGRATION_2 = fs.readFileSync(path.join(ROOT_DIR, 'migrations', '0002_upload_details.sql'), 'utf8');
const ORIGIN = 'https://localify.example.workers.dev';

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
    async get(key, opts) {
      const entry = objects.get(key);
      if (!entry) return null;
      const rangeHeader = opts?.range?.get?.('range');
      if (rangeHeader) {
        const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = Number.parseInt(m[1], 10);
          const end = m[2]
            ? Math.min(entry.buf.byteLength - 1, Number.parseInt(m[2], 10))
            : entry.buf.byteLength - 1;
          const slice = entry.buf.subarray(start, end + 1);
          return {
            body: slice,
            size: entry.buf.byteLength,
            httpEtag: '"etag-1"',
            httpMetadata: { contentType: entry.contentType },
            range: { offset: start, length: slice.byteLength },
          };
        }
      }
      return {
        body: entry.buf,
        size: entry.buf.byteLength,
        httpEtag: '"etag-1"',
        httpMetadata: { contentType: entry.contentType },
      };
    },
    async head(key) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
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

async function setupEnv(overrides = {}) {
  const recoveryKey = generateOpaqueToken(32);
  const db = createD1Sqlite();
  const r2 = createMockR2();
  const env = {
    INSTANCE_NAME: 'localify-e2e',
    STORAGE_PROFILE: 'r2',
    STORAGE_HARD_CAP_MIB: '50',
    MONTHLY_WRITE_LIMIT: '100',
    MONTHLY_READ_LIMIT: '1000',
    OWNER_KEY_HASH: await sha256Hex(recoveryKey),
    DB: db,
    AUDIO_BUCKET: r2,
    ...overrides,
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
    const res = await worker.fetch(new Request(`${ORIGIN}${p}`, { method, headers, body }), env);
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.arrayBuffer();
    return { status: res.status, headers: res.headers, data };
  }

  async function loginOwner(deviceName = 'Owner Browser') {
    const res = await req('/api/v1/auth/login', {
      method: 'POST',
      headers: { origin: ORIGIN },
      json: { recoveryKey, deviceName },
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const csrfToken = res.data.csrfToken;
    return {
      cookie,
      csrfToken,
      sessionId: res.data.session.id,
      headers: { cookie, origin: ORIGIN, 'x-csrf-token': csrfToken },
    };
  }

  return { env, db, r2, recoveryKey, req, loginOwner };
}

function makeFakeFile({ name, type, bytes }) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return {
    name,
    type,
    size: buf.byteLength,
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

function createFakeCaches() {
  const cachesByName = new Map();
  function normKey(key) {
    const url = key instanceof Request ? key.url : String(key);
    return new URL(url, ORIGIN).pathname;
  }
  function makeCache(name) {
    if (!cachesByName.has(name)) cachesByName.set(name, new Map());
    const store = cachesByName.get(name);
    return {
      store,
      async match(key) {
        const entry = store.get(normKey(key));
        if (!entry) return undefined;
        return new Response(entry.body.slice(), { status: entry.status, headers: new Headers(entry.headers) });
      },
      async put(key, response) {
        const body = new Uint8Array(await response.arrayBuffer());
        store.set(normKey(key), { body, status: response.status, headers: new Headers(response.headers) });
      },
      async delete(key) {
        return store.delete(normKey(key));
      },
      async keys() {
        return [...store.keys()].map((p) => new Request(`${ORIGIN}${p}`));
      },
      async addAll(paths) {
        for (const p of paths) {
          const res = await globalThis.fetch(`${ORIGIN}${p}`);
          if (!res.ok) throw new Error(`Failed to precache ${p}: HTTP ${res.status}`);
          await this.put(p, res);
        }
      },
    };
  }
  return {
    cachesByName,
    api: {
      async open(name) {
        return makeCache(name);
      },
      async keys() {
        return [...cachesByName.keys()];
      },
      async delete(name) {
        return cachesByName.delete(name);
      },
      async match(key, opts) {
        if (opts?.cacheName) {
          if (!cachesByName.has(opts.cacheName)) return undefined;
          return makeCache(opts.cacheName).match(key);
        }
        for (const name of cachesByName.keys()) {
          const hit = await makeCache(name).match(key);
          if (hit) return hit;
        }
        return undefined;
      },
    },
  };
}

// ── Storage Adapter: Backblaze B2 SigV4 & Unconfigured ────────────────────────

test('storage adapter reports unconfigured when neither R2 nor B2 is set', () => {
  const adapter = createStorageAdapter({});
  assert.equal(adapter.configured, false);
  assert.equal(adapter.profile, 'none');
});

test('B2 storage adapter signs GET Range, HEAD, PUT, and treats DELETE 404 as success', async (t) => {
  const calls = [];
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const payload = new Uint8Array([10, 20, 30, 40, 50]);
  const payloadHash = await sha256Hex(payload);

  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ url: String(url), method: init.method, headers, body: init.body });
    if (init.method === 'PUT') {
      return new Response(null, { status: 200, headers: { etag: '"b2-etag"', 'x-amz-version-id': 'v9' } });
    }
    if (init.method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: { 'content-type': 'audio/mp4', 'content-length': String(payload.byteLength), etag: '"b2-etag"' },
      });
    }
    if (init.method === 'GET') {
      return new Response(payload.subarray(1, 4), {
        status: 206,
        headers: {
          'content-type': 'audio/mp4',
          'content-length': '3',
          'content-range': 'bytes 1-3/5',
          etag: '"b2-etag"',
        },
      });
    }
    if (init.method === 'DELETE') {
      return new Response(null, { status: 404 });
    }
    return new Response(null, { status: 500 });
  };

  const b2 = createStorageAdapter({
    B2_BUCKET: 'test-bucket',
    B2_ENDPOINT: 's3.eu-central-003.backblazeb2.com',
    B2_REGION: 'eu-central-003',
    B2_KEY_ID: 'key-id-123',
    B2_APPLICATION_KEY: 'secret-app-key',
  });

  assert.equal(b2.profile, 'b2');
  assert.equal(b2.configured, true);

  const putRes = await b2.put('media/song.m4a', payload, { contentType: 'audio/mp4', sha256: payloadHash });
  assert.equal(putRes.ok, true);
  assert.equal(putRes.providerVersion, 'v9');
  assert.equal(calls[0].url, 'https://s3.eu-central-003.backblazeb2.com/test-bucket/media/song.m4a');
  assert.match(calls[0].headers.get('authorization'), /^AWS4-HMAC-SHA256 Credential=key-id-123\/\d{8}\/eu-central-003\/s3\/aws4_request/);
  assert.equal(calls[0].headers.get('x-amz-content-sha256'), payloadHash);
  assert.equal(calls[0].headers.get('content-length'), '5');

  const getRes = await b2.get('media/song.m4a', { rangeHeader: 'bytes=1-3' });
  assert.equal(getRes.status, 206);
  assert.equal(getRes.bytesServed, 3);
  assert.equal(calls[1].headers.get('range'), 'bytes=1-3');
  assert.equal(getRes.headers.get('content-range'), 'bytes 1-3/5');

  const headRes = await b2.get('media/song.m4a', { head: true });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.body, null);
  assert.equal(headRes.bytesServed, 0);

  const delRes = await b2.delete('media/missing.m4a');
  assert.equal(delRes.ok, true);
});

// ── Worker Auth & HTTP Boundary E2E ───────────────────────────────────────────

test('auth rejects expired sessions, revoked sessions, and mismatched credential transports', async () => {
  const { db, req } = await setupEnv();
  const now = Date.now();

  const expiredTok = generateOpaqueToken(32);
  await db
    .prepare(
      `INSERT INTO credentials (id, kind, token_hash, scopes_json, name, expires_at, created_at)
       VALUES (?, 'session', ?, '["admin"]', 'Expired', ?, ?)`,
    )
    .bind(crypto.randomUUID(), await sha256Hex(expiredTok), now - 1000, now - 5000)
    .run();
  assert.equal((await req('/api/v1/auth/session', { headers: { cookie: `__Host-session=${expiredTok}` } })).status, 401);

  const revokedTok = generateOpaqueToken(32);
  await db
    .prepare(
      `INSERT INTO credentials (id, kind, token_hash, scopes_json, name, expires_at, revoked_at, created_at)
       VALUES (?, 'session', ?, '["admin"]', 'Revoked', ?, ?, ?)`,
    )
    .bind(crypto.randomUUID(), await sha256Hex(revokedTok), now + 60_000, now - 100, now - 5000)
    .run();
  assert.equal((await req('/api/v1/auth/session', { headers: { cookie: `__Host-session=${revokedTok}` } })).status, 401);

  const agentTok = generateOpaqueToken(32);
  await db
    .prepare(
      `INSERT INTO credentials (id, kind, token_hash, scopes_json, name, expires_at, created_at)
       VALUES (?, 'agent', ?, '["library:read"]', 'Agent', ?, ?)`,
    )
    .bind(crypto.randomUUID(), await sha256Hex(agentTok), now + 60_000, now)
    .run();
  assert.equal((await req('/api/v1/library', { headers: { cookie: `__Host-session=${agentTok}` } })).status, 401);

  const sessionTok = generateOpaqueToken(32);
  await db
    .prepare(
      `INSERT INTO credentials (id, kind, token_hash, scopes_json, name, expires_at, created_at)
       VALUES (?, 'session', ?, '["admin"]', 'Session', ?, ?)`,
    )
    .bind(crypto.randomUUID(), await sha256Hex(sessionTok), now + 60_000, now)
    .run();
  assert.equal((await req('/api/v1/library', { headers: { authorization: `Bearer ${sessionTok}` } })).status, 401);
});

test('login rate-limits repeated failed attempts from the same client IP', async () => {
  const { req } = await setupEnv();
  const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
  let saw429 = false;
  for (let i = 0; i < 12; i += 1) {
    const res = await req('/api/v1/auth/login', {
      method: 'POST',
      headers: { origin: ORIGIN, 'cf-connecting-ip': ip },
      json: { recoveryKey: 'wrong-key-value-'.repeat(3) },
    });
    if (res.status === 429) {
      saw429 = true;
      break;
    }
    assert.equal(res.status, 401);
  }
  assert.equal(saw429, true);
});

test('worker enforces JSON content-type, valid JSON, 404 unknown route, and clears cookie on self-revoke', async () => {
  const { req, loginOwner } = await setupEnv();
  const owner = await loginOwner();

  const wrongCt = await req('/api/v1/playlists', {
    method: 'POST',
    headers: { ...owner.headers, 'content-type': 'text/plain' },
    body: '{"name":"Nope"}',
  });
  assert.equal(wrongCt.status, 415);

  const badJson = await req('/api/v1/playlists', {
    method: 'POST',
    headers: { ...owner.headers, 'content-type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(badJson.status, 400);

  const unknown = await req('/api/v1/does-not-exist', { headers: owner.headers });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get('x-frame-options'), 'DENY');

  const selfRevoke = await req(`/api/v1/devices/${owner.sessionId}`, {
    method: 'DELETE',
    headers: owner.headers,
  });
  assert.equal(selfRevoke.status, 200);
  assert.match(selfRevoke.headers.get('set-cookie') || '', /Max-Age=0/);
});

test('worker serves track/playlist reads, artwork HEAD/GET, media errors, and /sw.js headers', async () => {
  const swEnv = await setupEnv({
    ASSETS: {
      async fetch(request) {
        if (new URL(request.url).pathname === '/sw.js') {
          return new Response('// sw', { status: 200, headers: { 'content-type': 'text/javascript' } });
        }
        return new Response('missing', { status: 404 });
      },
    },
  });
  const owner = await swEnv.loginOwner();

  const swRes = await swEnv.req('/sw.js');
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get('cache-control'), 'no-cache, must-revalidate');
  assert.equal(swRes.headers.get('service-worker-allowed'), '/');

  assert.equal((await swEnv.req('/api/v1/media/!invalid', { headers: owner.headers })).status, 400);
  assert.equal((await swEnv.req(`/api/v1/media/${crypto.randomUUID()}`, { headers: owner.headers })).status, 404);
  assert.equal((await swEnv.req(`/api/v1/artwork/${crypto.randomUUID()}`, { headers: owner.headers })).status, 404);
  assert.equal((await swEnv.req('/api/v1/tracks/not-a-uuid', { headers: owner.headers })).status, 400);
  assert.equal((await swEnv.req(`/api/v1/tracks/${crypto.randomUUID()}`, { headers: owner.headers })).status, 404);
  assert.equal((await swEnv.req('/api/v1/playlists', { headers: owner.headers })).status, 200);

  const noStorage = await setupEnv({ AUDIO_BUCKET: undefined });
  const noStorageOwner = await noStorage.loginOwner();
  assert.equal(
    (await noStorage.req(`/api/v1/media/${crypto.randomUUID()}`, { headers: noStorageOwner.headers })).status,
    503,
  );
});

test('POST /api/v1/uploads blocks new uploads with 507 when monthly write budget is exhausted', async () => {
  const { db, req, loginOwner } = await setupEnv({ MONTHLY_WRITE_LIMIT: '5' });
  const owner = await loginOwner();
  const period = new Date().toISOString().slice(0, 7);
  await db
    .prepare(`INSERT INTO usage (period, metric, quantity) VALUES (?, 'write_ops', 5)`)
    .bind(period)
    .run();

  const blocked = await req('/api/v1/uploads', {
    method: 'POST',
    headers: owner.headers,
    json: { sha256: 'd'.repeat(64), bytes: 1024 },
  });
  assert.equal(blocked.status, 507);
  assert.equal(blocked.data.error.code, 'QUOTA_EXCEEDED');
});

// ── Browser Upload E2E ────────────────────────────────────────────────────────

test('uploadTrackFromBrowser uploads audio, deduplicates repeat files, and cleans up on abort', async () => {
  const { env, r2, req, loginOwner } = await setupEnv();
  const owner = await loginOwner();
  const fetchFn = (url, init) => {
    const headers = new Headers(init?.headers || {});
    headers.set('cookie', owner.cookie);
    headers.set('origin', ORIGIN);
    return worker.fetch(new Request(`${ORIGIN}${url}`, { ...init, headers }), env);
  };

  const plRes = await req('/api/v1/playlists', {
    method: 'POST',
    headers: owner.headers,
    json: { name: 'Browser Uploads' },
  });
  const playlistId = plRes.data.playlist.id;

  const audioBytes = new Uint8Array(256).map((_, i) => (i * 13) & 0xff);
  const file = makeFakeFile({ name: 'Late_Night_Demo.mp3', type: 'audio/mpeg', bytes: audioBytes });
  const stages = [];

  const first = await uploadTrackFromBrowser({
    file,
    title: '',
    playlistId,
    durationMs: 42000,
    csrfToken: owner.csrfToken,
    onStage: (s) => stages.push(s),
    fetchFn,
  });
  assert.equal(first.ok, true);
  assert.equal(first.dedupReusedMedia, false);
  assert.equal(first.track.title, 'Late Night Demo');
  assert.equal(first.track.sourceProvider, 'web_upload');
  assert.ok(stages.includes('Uploading audio…'));
  assert.ok(stages.includes('Saving track to library…'));
  assert.equal(r2.objects.size, 1);

  const trackRes = await req(`/api/v1/tracks/${first.track.id}`, { headers: owner.headers });
  assert.equal(trackRes.status, 200);
  assert.equal(trackRes.data.track.title, 'Late Night Demo');

  const second = await uploadTrackFromBrowser({
    file,
    title: 'Late Night Demo Copy',
    durationMs: 42000,
    csrfToken: owner.csrfToken,
    fetchFn,
  });
  assert.equal(second.ok, true);
  assert.equal(second.dedupReusedMedia, true);
  assert.equal(r2.objects.size, 1);

  let deleteCalled = false;
  const aborted = await uploadTrackFromBrowser({
    file: makeFakeFile({ name: 'cancel.mp3', type: 'audio/mpeg', bytes: new Uint8Array([9, 8, 7, 6]) }),
    title: 'Cancel Me',
    durationMs: 1000,
    csrfToken: owner.csrfToken,
    fetchFn: async (url, init) => {
      if (init?.method === 'PUT') {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      if (init?.method === 'DELETE') deleteCalled = true;
      return fetchFn(url, init);
    },
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.aborted, true);
  assert.equal(deleteCalled, true);

  let networkCalled = false;
  const bad = await uploadTrackFromBrowser({
    file: makeFakeFile({ name: 'notes.txt', type: 'text/plain', bytes: new Uint8Array([1, 2, 3]) }),
    csrfToken: owner.csrfToken,
    fetchFn: async () => {
      networkCalled = true;
      return new Response(null, { status: 500 });
    },
  });
  assert.equal(bad.ok, false);
  assert.equal(networkCalled, false);
});

// ── Manifest PNG Binary Integrity ─────────────────────────────────────────────

test('manifest PNG icons match their declared dimensions', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8'));
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const appleMatch = html.match(/<link [^>]*rel="apple-touch-icon"[^>]*href="([^"]+)"/);
  assert.ok(appleMatch, 'index.html should declare apple-touch-icon');

  const icons = [{ src: appleMatch[1], sizes: '180x180' }, ...manifest.icons];
  for (const size of ['192x192', '512x512']) {
    assert.ok(manifest.icons.some((icon) => icon.sizes === size && icon.type === 'image/png'));
  }
  for (const { src, sizes } of icons) {
    const png = fs.readFileSync(path.join(PUBLIC_DIR, src.slice(1)));
    assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a', `${src} must be valid PNG`);
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, sizes, `${src} size mismatch`);
  }
});

// ── Service Worker Runtime E2E ────────────────────────────────────────────────

test('service worker caches shell, isolates media/artwork caches on activate, serves 206 Range, and falls back offline', async (t) => {
  const listeners = new Map();
  const fakeCaches = createFakeCaches();
  const origSelf = globalThis.self;
  const origCaches = globalThis.caches;
  const origFetch = globalThis.fetch;

  const mediaBytes = new Uint8Array(2048).map((_, i) => (i * 19 + 5) & 0xff);
  let offline = false;
  let networkCalls = 0;

  const swSelf = {
    location: { origin: ORIGIN },
    clients: {
      claim: async () => {},
      matchAll: async () => [],
    },
    skipWaiting: async () => {},
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  t.after(() => {
    globalThis.self = origSelf;
    globalThis.caches = origCaches;
    globalThis.fetch = origFetch;
  });

  globalThis.self = swSelf;
  globalThis.caches = fakeCaches.api;
  globalThis.fetch = async (input, init = {}) => {
    networkCalls++;
    const rawUrl = input instanceof Request ? input.url : String(input);
    const resolvedUrl = new URL(rawUrl, ORIGIN).href;
    const req = input instanceof Request ? input : new Request(resolvedUrl, init);
    const pathname = new URL(resolvedUrl).pathname;

    if (offline) throw new TypeError('Offline');

    if (pathname.startsWith('/api/v1/media/')) {
      const range = req.headers.get('range');
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        const start = Number.parseInt(m[1], 10);
        const end = m[2] ? Math.min(mediaBytes.byteLength - 1, Number.parseInt(m[2], 10)) : mediaBytes.byteLength - 1;
        const slice = mediaBytes.subarray(start, end + 1).slice();
        return new Response(slice, {
          status: 206,
          headers: {
            'content-type': 'audio/mp4',
            'content-length': String(slice.byteLength),
            'content-range': `bytes ${start}-${end}/${mediaBytes.byteLength}`,
          },
        });
      }
      return new Response(mediaBytes.slice(), {
        status: 200,
        headers: { 'content-type': 'audio/mp4', 'content-length': String(mediaBytes.byteLength) },
      });
    }

    if (pathname.startsWith('/api/v1/artwork/')) {
      return new Response(VALID_WEBP, { status: 200, headers: { 'content-type': 'image/webp' } });
    }

    const filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname.slice(1));
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return new Response(fs.readFileSync(filePath), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const swUrl = `${pathToFileURL(path.join(PUBLIC_DIR, 'sw.js')).href}?t=${Date.now()}`;
  await import(swUrl);

  // 1. Install precaches shell assets and excludes private routes
  const installTasks = [];
  listeners.get('install')({ waitUntil: (p) => installTasks.push(p) });
  await Promise.all(installTasks);

  const shellCacheName = [...fakeCaches.cachesByName.keys()].find((k) => k.startsWith('localify-shell-'));
  assert.ok(shellCacheName);
  const cachedPaths = [...fakeCaches.cachesByName.get(shellCacheName).keys()];
  assert.ok(cachedPaths.includes('/'));
  assert.ok(cachedPaths.includes('/app.js'));
  assert.ok(cachedPaths.includes('/ui/kit/index.js'));
  assert.ok(cachedPaths.includes('/ui/components/navigation.js'));
  assert.ok(cachedPaths.includes('/ui/components/dialogs.js'));
  assert.ok(cachedPaths.includes('/ui/features/library/view.js'));
  assert.ok(cachedPaths.includes('/ui/features/player/view.js'));
  assert.ok(cachedPaths.includes('/ui/features/settings/view.js'));
  assert.ok(cachedPaths.includes('/ui/features/upload/helpers.js'));
  assert.ok(cachedPaths.includes('/platform/media-session.js'));
  assert.ok(cachedPaths.includes('/platform/audio-resume.js'));
  assert.ok(cachedPaths.includes('/platform/viewport.js'));
  assert.ok(cachedPaths.every((p) => !p.startsWith('/api/') && !p.startsWith('/local-media/')));

  // 2. Activate removes old shell caches but preserves media & artwork caches
  await fakeCaches.api.open('localify-shell-old');
  await (await fakeCaches.api.open('localify-media-v1')).put('/lib/m1/part-0', new Response('audio'));
  await (await fakeCaches.api.open('localify-artwork-v1')).put('/api/v1/artwork/a1', new Response('art'));

  const activateTasks = [];
  listeners.get('activate')({ waitUntil: (p) => activateTasks.push(p) });
  await Promise.all(activateTasks);

  const remainingCaches = await fakeCaches.api.keys();
  assert.equal(remainingCaches.includes('localify-shell-old'), false);
  assert.equal(remainingCaches.includes(shellCacheName), true);
  assert.equal(remainingCaches.includes('localify-media-v1'), true);
  assert.equal(remainingCaches.includes('localify-artwork-v1'), true);

  // 3. Fetch intercepts /local-media/* as synthetic 206 Range and /api/v1/artwork/* into artwork cache
  async function swFetch(p, init) {
    let resPromise = null;
    const background = [];
    listeners.get('fetch')({
      waitUntil: task => background.push(task),
      request: new Request(`${ORIGIN}${p}`, init),
      respondWith: (pRes) => {
        resPromise = pRes;
      },
    });
    assert.ok(resPromise, `SW should handle ${p}`);
    const response = await resPromise;
    await Promise.all(background);
    return response;
  }

  networkCalls = 0;
  for (const path of ['/', '/?pair=TEST', '/app.js', '/ui/kit/base.css']) {
    assert.equal((await swFetch(path)).status, 200);
  }
  assert.equal(networkCalls, 0, 'an installed launch should never wait for the network');
  await (await fakeCaches.api.open(shellCacheName)).delete('/app.js');
  assert.equal((await swFetch('/app.js')).status, 200);
  assert.equal((await swFetch('/app.js')).status, 200);
  assert.equal(networkCalls, 1, 'repair an evicted asset once');

  const rangeRes = await swFetch('/local-media/lib1/track1.m4a', { headers: { range: 'bytes=0-127' } });
  assert.equal(rangeRes.status, 206);
  assert.deepEqual(new Uint8Array(await rangeRes.arrayBuffer()), mediaBytes.subarray(0, 128));

  const artOnline = await swFetch('/api/v1/artwork/cover-99');
  assert.equal(artOnline.status, 200);
  assert.equal(artOnline.headers.get('content-type'), 'image/webp');

  // 4. Offline: cached shell and cached artwork still respond 200
  offline = true;
  const artOffline = await swFetch('/api/v1/artwork/cover-99');
  assert.equal(artOffline.status, 200);
  assert.deepEqual(new Uint8Array(await artOffline.arrayBuffer()), VALID_WEBP);

  const shellOffline = await swFetch('/');
  assert.equal(shellOffline.status, 200);

  // 5. Message RPC: SET_OFFLINE_ONLY and CLEAR_ARTWORK_CACHE
  async function sendMsg(data) {
    return new Promise((resolve) => {
      const waitTasks = [];
      listeners.get('message')({
        data,
        ports: [{ postMessage: (reply) => resolve(reply) }],
        waitUntil: (p) => waitTasks.push(p),
      });
    });
  }
  assert.equal((await sendMsg({ type: 'SET_OFFLINE_ONLY', value: true })).offlineOnly, true);
  assert.equal((await sendMsg({ type: 'CLEAR_ARTWORK_CACHE' })).deleted, true);
  assert.equal((await sendMsg({ type: 'UNKNOWN_CMD' })).ok, false);
});

// ── Full Cross-Feature Application E2E Lifecycle ──────────────────────────────

test('full lifecycle E2E: upload, pair agent, tag & art, playlist sync, export, GC, and restore', async () => {
  const src = await setupEnv();
  const owner = await src.loginOwner('Owner Desktop');

  const srcFetch = (url, init) => {
    const headers = new Headers(init?.headers || {});
    headers.set('cookie', owner.cookie);
    headers.set('origin', ORIGIN);
    return worker.fetch(new Request(`${ORIGIN}${url}`, { ...init, headers }), src.env);
  };

  // 1. Owner uploads a raw song from the browser
  const audioPayload = new Uint8Array(512).map((_, i) => (i * 7) & 0xff);
  const uploaded = await uploadTrackFromBrowser({
    file: makeFakeFile({ name: 'raw_demo.mp3', type: 'audio/mpeg', bytes: audioPayload }),
    durationMs: 30000,
    csrfToken: owner.csrfToken,
    fetchFn: srcFetch,
  });
  assert.equal(uploaded.ok, true);
  const trackId = uploaded.track.id;

  // 2. Pair a scoped agent and exchange token
  const pairStart = await src.req('/api/v1/pairings', {
    method: 'POST',
    json: { deviceName: 'Library Agent', requestedScopes: [...DEFAULT_AGENT_SCOPES] },
  });
  assert.equal(pairStart.status, 201);
  const approve = await src.req(`/api/v1/pairings/${pairStart.data.pairingId}/approve`, {
    method: 'POST',
    headers: owner.headers,
    json: { approve: true, approvedScopes: [...DEFAULT_AGENT_SCOPES] },
  });
  assert.equal(approve.status, 200);
  const exchange = await src.req(`/api/v1/pairings/${pairStart.data.pairingId}/exchange`, {
    method: 'POST',
    json: { deviceSecret: pairStart.data.deviceSecret },
  });
  assert.equal(exchange.status, 200);
  const agentHeaders = { authorization: `Bearer ${exchange.data.token}` };

  // 3. Agent tags the uploaded track and attaches WebP cover art
  const patched = await src.req(`/api/v1/tracks/${trackId}`, {
    method: 'PATCH',
    headers: agentHeaders,
    json: { baseRevision: 1, title: 'Midnight Echoes', artist: 'Localify Band', genre: 'Ambient' },
  });
  assert.equal(patched.status, 200);

  const art = await src.req(`/api/v1/tracks/${trackId}/artwork`, {
    method: 'PUT',
    headers: { ...agentHeaders, 'content-type': 'image/webp' },
    body: VALID_WEBP,
  });
  assert.equal(art.status, 200);

  // 4. Sync client pulls library & creates playlist
  const store = createMemorySyncStore();
  const syncEngine = createSyncEngine({
    store,
    baseUrl: ORIGIN,
    getAuthHeaders: (opts = {}) =>
      (opts.method || 'GET').toUpperCase() === 'GET' ? { cookie: owner.cookie } : owner.headers,
    fetchFn: (url, init) => worker.fetch(new Request(url, init), src.env),
  });
  await syncEngine.sync();
  const createdPl = await syncEngine.createPlaylist({ name: 'Favorites' });
  await syncEngine.addTrackToPlaylist(createdPl.playlist.id, trackId);
  await syncEngine.sync();

  const syncedTrack = await store.getTrack(trackId);
  assert.equal(syncedTrack.title, 'Midnight Echoes');
  assert.equal(syncedTrack.artwork_id, art.data.artworkId);

  // 5. Stream audio bytes via Range 206
  const streamRes = await src.req(`/api/v1/media/${syncedTrack.media_id}`, {
    headers: { cookie: owner.cookie, range: 'bytes=100-199' },
  });
  assert.equal(streamRes.status, 206);
  assert.deepEqual(new Uint8Array(streamRes.data), audioPayload.subarray(100, 200));

  // 6. Export backup -> run GC -> restore into fresh instance
  const exported = await src.req('/api/v1/export', { headers: owner.headers });
  assert.equal(exported.status, 200);
  const gc = await src.req('/api/v1/admin/gc', { method: 'POST', headers: owner.headers });
  assert.equal(gc.status, 200);

  const dst = await setupEnv();
  const dstOwner = await dst.loginOwner('Restored Instance');
  const restored = await dst.req('/api/v1/admin/restore', {
    method: 'POST',
    headers: dstOwner.headers,
    json: exported.data,
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.restored.tracks, 1);
  assert.equal(restored.data.restored.artwork, 1);
  assert.equal(restored.data.restored.playlists, 1);

  const dstLib = await dst.req('/api/v1/library', { headers: dstOwner.headers });
  assert.equal(dstLib.status, 200);
  assert.equal(dstLib.data.tracks[0].title, 'Midnight Echoes');
  assert.equal(dstLib.data.playlists[0].name, 'Favorites');
  assert.equal(dstLib.data.playlistItems[0].track_id, trackId);
});
