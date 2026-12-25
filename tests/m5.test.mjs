import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
  SENSITIVE_SCOPES,
  formatUserCode,
  normalizeUserCode,
  validateApprovePairingPayload,
  validateCreatePairingPayload,
  validateExchangePairingPayload,
} from '../packages/contracts/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CLI_PATH = path.join(ROOT_DIR, 'apps', 'cli', 'src', 'index.js');
const MIGRATION_1 = fs.readFileSync(path.join(ROOT_DIR, 'migrations', '0001_initial.sql'), 'utf8');
const MIGRATION_2 = fs.readFileSync(path.join(ROOT_DIR, 'migrations', '0002_upload_details.sql'), 'utf8');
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
    INSTANCE_NAME: 'localify-m5-test',
    ...(insecureDevCookie ? { ALLOW_INSECURE_DEV_COOKIE: 'true' } : {}),
  };

  async function req(p, opts = {}) {
    const headers = new Headers(opts.headers || {});
    const method = (opts.method || 'GET').toUpperCase();
    let body;
    if (opts.body !== undefined) {
      if (opts.body instanceof Uint8Array || Buffer.isBuffer(opts.body)) {
        body = opts.body;
      } else {
        headers.set('content-type', 'application/json');
        body = JSON.stringify(opts.body);
      }
    }
    const res = await worker.fetch(new Request(`${origin}${p}`, { method, headers, body }), env);
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, headers: res.headers };
  }

  async function loginOwner() {
    const res = await req('/api/v1/auth/login', {
      method: 'POST',
      headers: { origin },
      body: { recoveryKey, deviceName: 'Owner Browser' },
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return {
      cookie,
      csrf: res.data.csrfToken,
      headers: (mut = false) => ({
        cookie,
        ...(mut ? { origin, 'x-csrf-token': res.data.csrfToken } : {}),
      }),
    };
  }

  return { db, r2, env, recoveryKey, req, loginOwner };
}

async function startNodeWorkerServer(env) {
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const host = req.headers.host || '127.0.0.1';
      const url = `http://${host}${req.url}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      }
      const method = (req.method || 'GET').toUpperCase();
      const webReq = new Request(url, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : bodyBuf,
      });
      const webRes = await worker.fetch(webReq, env);
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => res.setHeader(k, v));
      const outBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(outBuf);
    } catch (err) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: err.message } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function runCliAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('close', (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

function generateTestWav(destPath, { freq = 440, durationSec = 1 } = {}) {
  const res = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi',
      '-i', `sine=frequency=${freq}:duration=${durationSec}`,
      '-ar', '44100',
      '-ac', '1',
      '-metadata', 'title=CLI Test Sine',
      '-metadata', 'artist=Localify Lab',
      '-metadata', 'album=Synth Checks',
      '-metadata', 'genre=Electronic',
      destPath,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(res.status, 0, `ffmpeg failed: ${res.stderr}`);
}

// ── Unit Tests: Contracts ─────────────────────────────────────────────────────

test('Pairing contracts: SENSITIVE_SCOPES, user code formatting, and validators', () => {
  assert.deepEqual(
    [...SENSITIVE_SCOPES],
    [SCOPES.MEDIA_READ, SCOPES.TRACKS_DELETE, SCOPES.PLAYLISTS_DELETE, SCOPES.ADMIN],
  );

  assert.equal(normalizeUserCode('abcd-ef23'), 'ABCDEF23');
  assert.equal(normalizeUserCode('  ab cd 2345  '), 'ABCD2345');
  assert.equal(normalizeUserCode('0000-1111'), ''); // ambiguous chars rejected
  assert.equal(normalizeUserCode('IIII-OOOO'), ''); // ambiguous chars rejected
  assert.equal(formatUserCode('abcdef23'), 'ABCD-EF23');
  assert.equal(formatUserCode('short'), '');

  const okCreate = validateCreatePairingPayload({
    deviceName: 'My Laptop',
    requestedScopes: [SCOPES.LIBRARY_READ, SCOPES.TRACKS_WRITE, SCOPES.LIBRARY_READ],
  });
  assert.equal(okCreate.ok, true);
  assert.deepEqual(okCreate.value.requestedScopes, [SCOPES.LIBRARY_READ, SCOPES.TRACKS_WRITE]);

  assert.equal(validateCreatePairingPayload({ requestedScopes: ['bogus:scope'] }).ok, false);
  assert.equal(validateCreatePairingPayload({ requestedScopes: [] }).ok, false);

  assert.equal(validateApprovePairingPayload({ approve: false }).ok, true);
  assert.equal(validateApprovePairingPayload({ approve: true, approvedScopes: [] }).ok, false);
  assert.equal(validateApprovePairingPayload({ approve: true, approvedScopes: ['admin', 'nope'] }).ok, false);
  assert.equal(validateApprovePairingPayload({ approve: true, approvedScopes: [SCOPES.LIBRARY_READ] }).ok, true);

  assert.equal(validateExchangePairingPayload({ deviceSecret: 'short' }).ok, false);
  assert.equal(validateExchangePairingPayload({ deviceSecret: generateOpaqueToken(32) }).ok, true);
});

// ── Worker Pairing Lifecycle & Security Tests ─────────────────────────────────

test('Pairing lifecycle: create, hashed storage, lookup, least-privilege approve, one-time atomic exchange, revoke', async () => {
  const h = await setupHarness();
  const owner = await h.loginOwner();

  // Health reports milestone 5+
  const health = await h.req('/api/v1/health');
  assert.equal(health.status, 200);
  assert.ok(health.data.milestone >= 5);

  // 1. Create pairing requesting default + sensitive scopes
  const requestedScopes = [...DEFAULT_AGENT_SCOPES, SCOPES.TRACKS_DELETE, SCOPES.ADMIN];
  const created = await h.req('/api/v1/pairings', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.10' },
    body: { deviceName: 'Test Agent', requestedScopes },
  });
  assert.equal(created.status, 201);
  assert.match(created.data.userCode, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
  assert.ok(created.data.deviceSecret.length >= 32);
  assert.ok(created.data.verificationUrl.includes(`?pair=${encodeURIComponent(created.data.userCode)}`));

  // Raw secret & userCode are NOT stored in D1
  const dbRow = await h.db.prepare(`SELECT * FROM pairings WHERE id = ?`).bind(created.data.pairingId).first();
  assert.notEqual(dbRow.device_secret_hash, created.data.deviceSecret);
  assert.notEqual(dbRow.user_code_hash, normalizeUserCode(created.data.userCode));
  assert.equal(dbRow.device_secret_hash, await sha256Hex(created.data.deviceSecret));
  assert.equal(dbRow.user_code_hash, await sha256Hex(normalizeUserCode(created.data.userCode)));

  // 2. Unauth lookup -> 401
  const unauthLookup = await h.req(`/api/v1/pairings/lookup?code=${created.data.userCode}`);
  assert.equal(unauthLookup.status, 401);

  // 3. Exchange while pending -> 202
  const pendingEx = await h.req(`/api/v1/pairings/${created.data.pairingId}/exchange`, {
    method: 'POST',
    body: { deviceSecret: created.data.deviceSecret },
  });
  assert.equal(pendingEx.status, 202);
  assert.equal(pendingEx.data.status, 'pending');

  // 4. Wrong deviceSecret -> 401
  const wrongEx = await h.req(`/api/v1/pairings/${created.data.pairingId}/exchange`, {
    method: 'POST',
    body: { deviceSecret: generateOpaqueToken(32) },
  });
  assert.equal(wrongEx.status, 401);

  // 5. Owner lookup (case-insensitive, without hyphen)
  const lookup = await h.req(
    `/api/v1/pairings/lookup?code=${normalizeUserCode(created.data.userCode).toLowerCase()}`,
    { headers: owner.headers(false) },
  );
  assert.equal(lookup.status, 200);
  assert.equal(lookup.data.pairing.deviceName, 'Test Agent');
  assert.deepEqual(lookup.data.pairing.sensitiveScopes, [SCOPES.TRACKS_DELETE, SCOPES.ADMIN]);

  // 6. Approve without CSRF -> 403
  const noCsrf = await h.req(`/api/v1/pairings/${created.data.pairingId}/approve`, {
    method: 'POST',
    headers: owner.headers(false),
    body: { approve: true, approvedScopes: [...DEFAULT_AGENT_SCOPES] },
  });
  assert.equal(noCsrf.status, 403);

  // 7. Approve with invalid scope -> 400
  const badScope = await h.req(`/api/v1/pairings/${created.data.pairingId}/approve`, {
    method: 'POST',
    headers: owner.headers(true),
    body: { approve: true, approvedScopes: ['library:read', 'super:root'] },
  });
  assert.equal(badScope.status, 400);

  // 8. Approve with least-privilege scopes (exclude tracks:delete & admin)
  const approved = await h.req(`/api/v1/pairings/${created.data.pairingId}/approve`, {
    method: 'POST',
    headers: owner.headers(true),
    body: { approve: true, approvedScopes: [...DEFAULT_AGENT_SCOPES] },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.state, 'approved');

  // Re-approving -> 409
  const reApprove = await h.req(`/api/v1/pairings/${created.data.pairingId}/approve`, {
    method: 'POST',
    headers: owner.headers(true),
    body: { approve: false },
  });
  assert.equal(reApprove.status, 409);

  // 9. Concurrent double exchange -> strictly ONE succeeds (200), other gets 410
  const [ex1, ex2] = await Promise.all([
    h.req(`/api/v1/pairings/${created.data.pairingId}/exchange`, {
      method: 'POST',
      body: { deviceSecret: created.data.deviceSecret },
    }),
    h.req(`/api/v1/pairings/${created.data.pairingId}/exchange`, {
      method: 'POST',
      body: { deviceSecret: created.data.deviceSecret },
    }),
  ]);
  const statuses = [ex1.status, ex2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 410]);
  const okEx = ex1.status === 200 ? ex1 : ex2;
  assert.equal(okEx.data.status, 'approved');
  assert.ok(okEx.data.token.length >= 32);
  assert.deepEqual(okEx.data.credential.scopes, [...DEFAULT_AGENT_SCOPES]);

  // 10. Replay exchange -> 410
  const replay = await h.req(`/api/v1/pairings/${created.data.pairingId}/exchange`, {
    method: 'POST',
    body: { deviceSecret: created.data.deviceSecret },
  });
  assert.equal(replay.status, 410);

  // 11. Scoped Bearer token enforcement
  const agentHeaders = { authorization: `Bearer ${okEx.data.token}` };
  assert.equal((await h.req('/api/v1/library', { headers: agentHeaders })).status, 200);
  const plCreate = await h.req('/api/v1/playlists', {
    method: 'POST',
    headers: agentHeaders,
    body: { name: 'Agent Playlist' },
  });
  assert.equal(plCreate.status, 201);
  // Forbidden scopes
  assert.equal((await h.req(`/api/v1/playlists/${plCreate.data.playlist.id}`, { method: 'DELETE', headers: agentHeaders })).status, 403);
  assert.equal((await h.req(`/api/v1/tracks/${crypto.randomUUID()}`, { method: 'DELETE', headers: agentHeaders })).status, 403);
  assert.equal((await h.req('/api/v1/usage', { headers: agentHeaders })).status, 403);
  assert.equal((await h.req('/api/v1/devices', { headers: agentHeaders })).status, 403);
  assert.equal((await h.req('/api/v1/pairings/lookup?code=ABCD-EF23', { headers: agentHeaders })).status, 403);

  // Even an agent token WITH admin scope cannot lookup/approve new pairings (owner session only)
  const adminAgentToken = generateOpaqueToken(32);
  await h.db
    .prepare(
      `INSERT INTO credentials (id, kind, token_hash, scopes_json, name, expires_at, created_at)
       VALUES (?, 'agent', ?, ?, 'Admin Agent', ?, ?)`,
    )
    .bind(crypto.randomUUID(), await sha256Hex(adminAgentToken), JSON.stringify([SCOPES.ADMIN]), Date.now() + 60_000, Date.now())
    .run();
  const adminAgentLookup = await h.req('/api/v1/pairings/lookup?code=ABCD-EF23', {
    headers: { authorization: `Bearer ${adminAgentToken}` },
  });
  assert.equal(adminAgentLookup.status, 403);

  // 12. Revoke agent via DELETE /api/v1/devices/:id
  const revoke = await h.req(`/api/v1/devices/${okEx.data.credential.id}`, {
    method: 'DELETE',
    headers: owner.headers(true),
  });
  assert.equal(revoke.status, 200);
  assert.equal((await h.req('/api/v1/library', { headers: agentHeaders })).status, 401);
});

test('Pairing deny flow, expiration (410), and rate limiting (429)', async () => {
  const h = await setupHarness();
  const owner = await h.loginOwner();

  // Deny flow
  const p1 = await h.req('/api/v1/pairings', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.20' },
    body: { deviceName: 'Denied CLI' },
  });
  assert.equal(p1.status, 201);
  const deny = await h.req(`/api/v1/pairings/${p1.data.pairingId}/approve`, {
    method: 'POST',
    headers: owner.headers(true),
    body: { approve: false },
  });
  assert.equal(deny.status, 200);
  assert.equal(deny.data.state, 'denied');
  const exDenied = await h.req(`/api/v1/pairings/${p1.data.pairingId}/exchange`, {
    method: 'POST',
    body: { deviceSecret: p1.data.deviceSecret },
  });
  assert.equal(exDenied.status, 403);

  // Expired pairing
  const p2 = await h.req('/api/v1/pairings', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.21' },
    body: { deviceName: 'Expired CLI' },
  });
  await h.db.prepare(`UPDATE pairings SET expires_at = ? WHERE id = ?`).bind(Date.now() - 1000, p2.data.pairingId).run();
  assert.equal((await h.req(`/api/v1/pairings/lookup?code=${p2.data.userCode}`, { headers: owner.headers(false) })).status, 410);
  assert.equal(
    (
      await h.req(`/api/v1/pairings/${p2.data.pairingId}/approve`, {
        method: 'POST',
        headers: owner.headers(true),
        body: { approve: true, approvedScopes: [SCOPES.LIBRARY_READ] },
      })
    ).status,
    410,
  );
  assert.equal(
    (
      await h.req(`/api/v1/pairings/${p2.data.pairingId}/exchange`, {
        method: 'POST',
        body: { deviceSecret: p2.data.deviceSecret },
      })
    ).status,
    410,
  );

  // Rate limit on POST /api/v1/pairings (10 / 5 min per IP)
  let got429 = false;
  for (let i = 0; i < 12; i += 1) {
    const r = await h.req('/api/v1/pairings', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '198.51.100.77' },
      body: { deviceName: `Burst ${i}` },
    });
    if (r.status === 429) {
      got429 = true;
      break;
    }
  }
  assert.equal(got429, true, 'expected 429 rate limit on repeated pairing creation');
});

// ── Real `music-cli` Subprocess E2E ───────────────────────────────────────────

test('music-cli end-to-end subprocess workflow against live Worker + node:sqlite + mock R2', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localify-m5-cli-'));
  const configDir = path.join(tmpDir, 'cfg');
  const cliEnv = { LOCALIFY_CONFIG_DIR: configDir };

  const wav1 = path.join(tmpDir, 'sample1.wav');
  const wav2 = path.join(tmpDir, 'sample2.wav');
  generateTestWav(wav1, { freq: 440, durationSec: 1 });
  generateTestWav(wav2, { freq: 660, durationSec: 1 });

  const h = await setupHarness({ insecureDevCookie: true });
  const srv = await startNodeWorkerServer(h.env);

  try {
    // 1. Login owner against HTTP server
    const loginRes = await fetch(`${srv.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: srv.baseUrl },
      body: JSON.stringify({ recoveryKey: h.recoveryKey, deviceName: 'Owner Test Browser' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    const ownerCookie = loginRes.headers.get('set-cookie').split(';')[0];
    const ownerCsrf = loginJson.csrfToken;

    // 2. Pair via real `music-cli pair` subprocess while approving concurrently
    const pairPromise = runCliAsync(
      ['pair', srv.baseUrl, '--name', 'CLI E2E', '--timeout-sec', '20', '--json'],
      cliEnv,
    );

    // Wait for pairing row to appear in D1, then approve it as owner
    let pairingRow = null;
    for (let i = 0; i < 40; i += 1) {
      pairingRow = await h.db.prepare(`SELECT * FROM pairings WHERE device_name = 'CLI E2E' LIMIT 1`).first();
      if (pairingRow) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(pairingRow, 'CLI did not create pairing row');

    const approveRes = await fetch(`${srv.baseUrl}/api/v1/pairings/${pairingRow.id}/approve`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: ownerCookie,
        origin: srv.baseUrl,
        'x-csrf-token': ownerCsrf,
      },
      body: JSON.stringify({ approve: true, approvedScopes: [...DEFAULT_AGENT_SCOPES] }),
    });
    assert.equal(approveRes.status, 200);

    const pairResult = await pairPromise;
    assert.equal(pairResult.status, 0, `pair failed: ${pairResult.stdout}\n${pairResult.stderr}`);
    const pairJson = JSON.parse(pairResult.stdout);
    assert.equal(pairJson.ok, true);
    assert.equal(pairJson.paired, true);
    assert.equal(pairJson.token, undefined, 'pair output must never print raw token');

    // Verify chmod 0700 dir / 0600 credentials file
    const credsPath = path.join(configDir, 'credentials.json');
    const dirMode = fs.statSync(configDir).mode & 0o777;
    const fileMode = fs.statSync(credsPath).mode & 0o777;
    assert.equal(dirMode, 0o700, `expected config dir 0700, got 0${dirMode.toString(8)}`);
    assert.equal(fileMode, 0o600, `expected creds file 0600, got 0${fileMode.toString(8)}`);

    // 3. doctor --json
    const doctor = await runCliAsync(['doctor', '--json'], cliEnv);
    assert.equal(doctor.status, 0, doctor.stdout);
    const doctorJson = JSON.parse(doctor.stdout);
    assert.equal(doctorJson.ok, true);
    assert.equal(doctorJson.paired, true);
    assert.equal(doctorJson.credentialsFile.secure, true);
    assert.deepEqual(doctorJson.session.scopes, [...DEFAULT_AGENT_SCOPES]);

    // 4. import --dry-run --json
    const dryRun = await runCliAsync(['import', wav1, '--dry-run', '--json'], cliEnv);
    assert.equal(dryRun.status, 0, dryRun.stdout);
    const dryJson = JSON.parse(dryRun.stdout);
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.results[0].metadata.title, 'CLI Test Sine');

    // 5. YouTube URL -> SOURCE_REQUIRES_AUTHORIZED_AUDIO (exit 4)
    const yt = await runCliAsync(['import', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ', '--json'], cliEnv);
    assert.equal(yt.status, 4, `expected exit 4, got ${yt.status}: ${yt.stdout}`);
    const ytJson = JSON.parse(yt.stdout);
    assert.equal(ytJson.error.code, 'SOURCE_REQUIRES_AUTHORIZED_AUDIO');

    // 6. Real import of wav1 & wav2
    const imp1 = await runCliAsync(
      ['import', wav1, '--title', 'Night Pulse', '--genre', 'Synthwave', '--moods', 'night,focus', '--energy', '0.8', '--json'],
      cliEnv,
    );
    assert.equal(imp1.status, 0, imp1.stdout);
    const track1Id = JSON.parse(imp1.stdout).results[0].track.id;

    const imp2 = await runCliAsync(
      ['import', wav2, '--title', 'Morning Mist', '--genre', 'Ambient', '--moods', 'calm', '--energy', '0.3', '--json'],
      cliEnv,
    );
    assert.equal(imp2.status, 0, imp2.stdout);
    const track2Id = JSON.parse(imp2.stdout).results[0].track.id;

    // 7. search
    const search = await runCliAsync(['search', 'Synthwave', '--json'], cliEnv);
    assert.equal(search.status, 0, search.stdout);
    const searchJson = JSON.parse(search.stdout);
    assert.equal(searchJson.count, 1);
    assert.equal(searchJson.tracks[0].id, track1Id);

    // 8. Simulate a direct web UI upload (minimal metadata, source_provider='web_upload'),
    // then verify the agent can discover it with `track list --source web_upload --untagged`
    // and set title/artist/album/album-artist/genre/artwork via `track edit`.
    const webBytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);
    const webSha = await sha256Hex(webBytes);
    const webAuthHeaders = { origin: srv.baseUrl, cookie: ownerCookie, 'x-csrf-token': ownerCsrf };
    const webResvRes = await fetch(`${srv.baseUrl}/api/v1/uploads`, {
      method: 'POST',
      headers: { ...webAuthHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        sha256: webSha,
        bytes: webBytes.byteLength,
        mime: 'audio/mpeg',
        codec: 'mp3',
        title: 'raw upload demo',
        durationMs: 0,
        sourceProvider: 'web_upload',
      }),
    });
    assert.equal(webResvRes.status, 201);
    const webUploadId = (await webResvRes.json()).upload.id;

    const webPutRes = await fetch(`${srv.baseUrl}/api/v1/uploads/${webUploadId}/audio`, {
      method: 'PUT',
      headers: { ...webAuthHeaders, 'content-type': 'audio/mpeg' },
      body: webBytes,
    });
    assert.equal(webPutRes.status, 200);

    const webCommitRes = await fetch(`${srv.baseUrl}/api/v1/uploads/${webUploadId}/commit`, {
      method: 'POST',
      headers: { ...webAuthHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'raw upload demo', durationMs: 0, sourceProvider: 'web_upload' }),
    });
    assert.equal(webCommitRes.status, 201);
    const webTrackId = (await webCommitRes.json()).track.id;

    const untagged = await runCliAsync(['track', 'list', '--source', 'web_upload', '--untagged', '--json'], cliEnv);
    assert.equal(untagged.status, 0, untagged.stdout);
    const untaggedJson = JSON.parse(untagged.stdout);
    assert.equal(untaggedJson.count, 1);
    assert.equal(untaggedJson.tracks[0].id, webTrackId);

    // Bad --artwork path fails before PATCH so metadata/revision stay untouched
    const badArtEdit = await runCliAsync(
      ['track', 'edit', webTrackId, '--title', 'Should Not Apply', '--artwork', path.join(tmpDir, 'missing.webp'), '--json'],
      cliEnv,
    );
    assert.equal(badArtEdit.status, 1, badArtEdit.stdout);
    const stillOld = await fetch(`${srv.baseUrl}/api/v1/tracks/${webTrackId}`, {
      headers: { cookie: ownerCookie },
    });
    const stillOldJson = await stillOld.json();
    assert.equal(stillOldJson.track.title, 'raw upload demo');
    assert.equal(stillOldJson.track.revision, 1);

    const webpPath = path.join(tmpDir, 'cover.webp');
    fs.writeFileSync(
      webpPath,
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00,
        0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
      ]),
    );
    const webEdit = await runCliAsync(
      [
        'track', 'edit', webTrackId,
        '--title', 'Proper Song Title',
        '--artist', 'Neon Artist',
        '--album', 'Midnight Tape',
        '--album-artist', 'Neon Artist',
        '--genre', 'Indie',
        '--artwork', webpPath,
        '--json',
      ],
      cliEnv,
    );
    assert.equal(webEdit.status, 0, webEdit.stdout);
    const webEditJson = JSON.parse(webEdit.stdout);
    assert.equal(webEditJson.track.title, 'Proper Song Title');
    assert.equal(webEditJson.track.artist, 'Neon Artist');
    assert.equal(webEditJson.track.album, 'Midnight Tape');
    assert.equal(webEditJson.track.album_artist, 'Neon Artist');
    assert.equal(webEditJson.track.genre, 'Indie');
    assert.equal(webEditJson.artworkUpdated, true);
    assert.equal(webEditJson.track.artwork_id, webEditJson.artworkId);
    assert.equal(webEditJson.track.revision, 3);

    const untaggedAfter = await runCliAsync(['track', 'list', '--source', 'web_upload', '--untagged', '--json'], cliEnv);
    assert.equal(untaggedAfter.status, 0, untaggedAfter.stdout);
    assert.equal(JSON.parse(untaggedAfter.stdout).count, 0);

    // Existing track1 edit (used by playlist curate below)
    const edit = await runCliAsync(['track', 'edit', track1Id, '--bpm', '118', '--moods', 'night,drive', '--json'], cliEnv);
    assert.equal(edit.status, 0, edit.stdout);
    const editJson = JSON.parse(edit.stdout);
    assert.equal(editJson.track.bpm, 118);
    assert.equal(editJson.track.revision, 2);

    // 9. track delete without tracks:delete scope -> exit 3
    const delDenied = await runCliAsync(['track', 'delete', track1Id, '--json'], cliEnv);
    assert.equal(delDenied.status, 3, `expected exit 3, got ${delDenied.status}: ${delDenied.stdout}`);

    // 10. playlist create / add / reorder / curate / remove
    const plCreate = await runCliAsync(['playlist', 'create', 'CLI Mix', '--description', 'Test mix', '--json'], cliEnv);
    assert.equal(plCreate.status, 0, plCreate.stdout);
    const plId = JSON.parse(plCreate.stdout).playlist.id;

    const add1 = await runCliAsync(['playlist', 'add', 'CLI Mix', track1Id, '--json'], cliEnv);
    assert.equal(add1.status, 0, add1.stdout);
    const item1Id = JSON.parse(add1.stdout).item.id;

    const add2 = await runCliAsync(['playlist', 'add', plId, track2Id, '--json'], cliEnv);
    assert.equal(add2.status, 0, add2.stdout);
    const item2Id = JSON.parse(add2.stdout).item.id;

    const reorder = await runCliAsync(['playlist', 'reorder', 'CLI Mix', item2Id, '--before', item1Id, '--json'], cliEnv);
    assert.equal(reorder.status, 0, reorder.stdout);
    const reorderJson = JSON.parse(reorder.stdout);
    assert.ok(Number(reorderJson.item.sort_key) < 1000);

    const curate = await runCliAsync(
      ['playlist', 'curate', 'High Energy Nights', '--mood', 'night', '--energy-min', '0.6', '--limit', '10', '--json'],
      cliEnv,
    );
    assert.equal(curate.status, 0, curate.stdout);
    const curateJson = JSON.parse(curate.stdout);
    assert.equal(curateJson.addedCount, 1);
    assert.equal(curateJson.added[0].trackId, track1Id);

    const rm = await runCliAsync(['playlist', 'remove', 'CLI Mix', item2Id, '--json'], cliEnv);
    assert.equal(rm.status, 0, rm.stdout);

    // 11. export --out
    const exportPath = path.join(tmpDir, 'export.json');
    const exp = await runCliAsync(['export', '--out', exportPath, '--json'], cliEnv);
    assert.equal(exp.status, 0, exp.stdout);
    const expData = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    assert.equal(expData.tracks.length, 3);
    assert.equal(expData.playlists.length, 2);

    // 12. uploads resume (seed pending journal entry pointing to wav1 -> resumes via dedup & clears)
    const journalPath = path.join(configDir, 'uploads-journal.json');
    fs.writeFileSync(
      journalPath,
      JSON.stringify({
        updatedAt: Date.now(),
        entries: [{ id: 'j-1', source: wav1, overrides: { title: 'Resumed Pulse' }, state: 'failed' }],
      }),
      { mode: 0o600 },
    );
    const resume = await runCliAsync(['uploads', 'resume', '--json'], cliEnv);
    assert.equal(resume.status, 0, resume.stdout);
    const resumeJson = JSON.parse(resume.stdout);
    assert.equal(resumeJson.resumed, 1);
    assert.equal(resumeJson.remaining, 0);
    assert.equal(fs.existsSync(journalPath), false);

    // 13. logout revokes server token AND deletes local credentials
    const storedToken = JSON.parse(fs.readFileSync(credsPath, 'utf8')).token;
    const logout = await runCliAsync(['logout', '--json'], cliEnv);
    assert.equal(logout.status, 0, logout.stdout);
    const logoutJson = JSON.parse(logout.stdout);
    assert.equal(logoutJson.serverRevoked, true);
    assert.equal(logoutJson.localRemoved, true);
    assert.equal(fs.existsSync(credsPath), false);

    // Token is now revoked on the server
    const afterLogout = await fetch(`${srv.baseUrl}/api/v1/library`, {
      headers: { authorization: `Bearer ${storedToken}` },
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
