import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import worker from '../apps/worker/src/index.js';
import { generateOpaqueToken, sha256Hex } from '../packages/auth/index.js';
import {
  assertPublicHttpsUrl,
  collectLocalAudioFiles,
  importSingleTrack,
  resolveSourceInput,
} from '../packages/ingestion/index.js';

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
      const buf = body instanceof Uint8Array ? new Uint8Array(body) : new Uint8Array(body.slice ? body.slice(0) : body);
      objects.set(key, { buf, contentType: opts.httpMetadata?.contentType || 'application/octet-stream' });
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
          const end = m[2] ? Math.min(entry.buf.byteLength - 1, Number.parseInt(m[2], 10)) : entry.buf.byteLength - 1;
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
      return { size: entry.buf.byteLength, httpEtag: '"etag-1"', httpMetadata: { contentType: entry.contentType } };
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

async function setupEnv(overrides = {}) {
  const recoveryKey = generateOpaqueToken(32);
  const env = {
    INSTANCE_NAME: 'localify-m2-test',
    STORAGE_PROFILE: 'r2',
    STORAGE_HARD_CAP_MIB: '50',
    MONTHLY_WRITE_LIMIT: '1000',
    MONTHLY_READ_LIMIT: '10000',
    OWNER_KEY_HASH: await sha256Hex(recoveryKey),
    DB: createD1Sqlite(),
    AUDIO_BUCKET: createMockR2(),
    ...overrides,
  };
  const loginRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/auth/login`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryKey, deviceName: 'M2 Test' }),
    }),
    env,
  );
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const { csrfToken } = await loginRes.json();
  return { env, cookie, csrfToken };
}

function makeSampleWithCover(dir) {
  const wav = path.join(dir, 'tone.wav');
  const jpg = path.join(dir, 'cover.jpg');
  const mp3 = path.join(dir, 'sample.mp3');
  assert.equal(
    spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-ac', '2', wav], { stdio: 'ignore' }).status,
    0,
  );
  assert.equal(
    spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=0x0ea5e9:s=800x600:d=1', '-frames:v', '1', jpg], { stdio: 'ignore' }).status,
    0,
  );
  assert.equal(
    spawnSync(
      'ffmpeg',
      [
        '-y', '-i', wav, '-i', jpg,
        '-map', '0:a', '-map', '1:v',
        '-c:a', 'libmp3lame', '-b:a', '128k',
        '-c:v', 'mjpeg', '-disposition:v:0', 'attached_pic',
        '-metadata', 'title=Morning Run',
        '-metadata', 'artist=Localify Synth',
        '-metadata', 'album=M2 Album',
        '-metadata', 'date=2026',
        mp3,
      ],
      { stdio: 'ignore' },
    ).status,
    0,
  );
  return mp3;
}

test('source adapter canonicalizes YouTube/YT Music URLs and blocks private SSRF hosts', async () => {
  const yt = resolveSourceInput('https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD');
  assert.equal(yt.kind, 'provider_reference');
  assert.equal(yt.code, 'SOURCE_REQUIRES_AUTHORIZED_AUDIO');
  assert.equal(yt.canonical.provider, 'youtube_music');
  assert.equal(yt.canonical.sourceId, 'dQw4w9WgXcQ');

  const short = resolveSourceInput('https://youtu.be/abcDEF12345');
  assert.equal(short.kind, 'provider_reference');
  assert.equal(short.canonical.sourceId, 'abcDEF12345');

  const insecure = resolveSourceInput('http://example.com/song.mp3');
  assert.equal(insecure.kind, 'invalid');
  assert.equal(insecure.code, 'HTTPS_REQUIRED');

  await assert.rejects(() => assertPublicHttpsUrl('https://127.0.0.1/a.mp3'), { code: 'PRIVATE_NETWORK_BLOCKED' });
  await assert.rejects(() => assertPublicHttpsUrl('https://10.0.0.5/a.mp3'), { code: 'PRIVATE_NETWORK_BLOCKED' });
  await assert.rejects(() => assertPublicHttpsUrl('https://169.254.169.254/latest/meta-data'), { code: 'PRIVATE_NETWORK_BLOCKED' });
  await assert.rejects(() => assertPublicHttpsUrl('https://localhost/a.mp3'), { code: 'PRIVATE_NETWORK_BLOCKED' });
  await assert.rejects(
    () => assertPublicHttpsUrl('https://evil.test/a.mp3', async () => [{ address: '192.168.1.10' }]),
    { code: 'PRIVATE_NETWORK_BLOCKED' },
  );
});

test('folder scanner finds supported audio files and ignores non-audio files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'localify-scan-'));
  try {
    fs.mkdirSync(path.join(tmp, 'nested'));
    fs.writeFileSync(path.join(tmp, 'a.mp3'), 'x');
    fs.writeFileSync(path.join(tmp, 'nested', 'b.m4a'), 'x');
    fs.writeFileSync(path.join(tmp, 'notes.txt'), 'x');
    const found = collectLocalAudioFiles(tmp);
    assert.equal(found.length, 2);
    assert.ok(found[0].endsWith('a.mp3'));
    assert.ok(found[1].endsWith('b.m4a'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('full M2 ingestion pipeline: FFmpeg 2-pass loudnorm + cover WebP + upload + playlist + dedup + patch + delete + GC', async () => {
  const { env, cookie, csrfToken } = await setupEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'localify-m2-'));
  try {
    const sampleMp3 = makeSampleWithCover(tmp);
    const localFetch = (url, init) => worker.fetch(new Request(url, init), env);
    const auth = { origin: ORIGIN, cookie, csrfToken };

    // 1. Create playlist
    const plRes = await localFetch(`${ORIGIN}/api/v1/playlists`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'x-csrf-token': csrfToken },
      body: JSON.stringify({ name: 'Gym Mix', description: 'High energy' }),
    });
    assert.equal(plRes.status, 201);
    const { playlist } = await plRes.json();

    // 2. Dry run verifies transcode + 512x512 WebP cover extraction without uploading
    const dry = await importSingleTrack({ source: sampleMp3, baseUrl: ORIGIN, auth, dryRun: true, fetchFn: localFetch });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.hasArtwork, true);
    assert.equal(dry.metadata.title, 'Morning Run');
    assert.equal(dry.metadata.artist, 'Localify Synth');
    assert.equal(dry.normalized, true);

    // 3. Real import into playlist
    const imp1 = await importSingleTrack({
      source: sampleMp3,
      baseUrl: ORIGIN,
      auth,
      playlistId: playlist.id,
      overrides: { sourceProvider: 'local', sourceId: 'sample-1' },
      fetchFn: localFetch,
    });
    assert.equal(imp1.ok, true);
    assert.equal(imp1.dedupReusedMedia, false);
    assert.ok(imp1.track.mediaId);
    assert.ok(imp1.track.artworkId);
    assert.equal(imp1.playlistItem.playlistId, playlist.id);
    assert.equal(env.AUDIO_BUCKET.objects.size, 2); // 1 audio + 1 artwork

    // Verify Range GET works on uploaded audio and artwork returns WebP
    const mediaRange = await localFetch(`${ORIGIN}/api/v1/media/${imp1.track.mediaId}`, {
      headers: { cookie, range: 'bytes=0-127' },
    });
    assert.equal(mediaRange.status, 206);
    assert.equal((await mediaRange.arrayBuffer()).byteLength, 128);

    const artRes = await localFetch(`${ORIGIN}/api/v1/artwork/${imp1.track.artworkId}`, {
      headers: { cookie },
    });
    assert.equal(artRes.status, 200);
    assert.equal(artRes.headers.get('content-type'), 'image/webp');

    // 4. Re-import same exact file -> exact SHA-256 dedup reuses media & emits warnings
    const imp2 = await importSingleTrack({
      source: sampleMp3,
      baseUrl: ORIGIN,
      auth,
      overrides: { sourceProvider: 'local', sourceId: 'sample-1' },
      fetchFn: localFetch,
    });
    assert.equal(imp2.ok, true);
    assert.equal(imp2.dedupReusedMedia, true);
    assert.equal(imp2.track.mediaId, imp1.track.mediaId);
    assert.equal(imp2.track.artworkId, imp1.track.artworkId);
    assert.ok(imp2.warnings.some((w) => w.code === 'DUPLICATE_SOURCE_ID'));
    assert.ok(imp2.warnings.some((w) => w.code === 'POSSIBLE_DUPLICATE_METADATA'));
    assert.equal(env.AUDIO_BUCKET.objects.size, 2); // NO duplicate object uploaded!

    // 5. PATCH optimistic concurrency (stale baseRevision -> 409, valid -> 200)
    const stale = await localFetch(`${ORIGIN}/api/v1/tracks/${imp1.track.id}`, {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json', 'x-csrf-token': csrfToken },
      body: JSON.stringify({ baseRevision: 99, title: 'Nope' }),
    });
    assert.equal(stale.status, 409);

    const patched = await localFetch(`${ORIGIN}/api/v1/tracks/${imp1.track.id}`, {
      method: 'PATCH',
      headers: { ...auth, 'content-type': 'application/json', 'x-csrf-token': csrfToken },
      body: JSON.stringify({ baseRevision: 1, title: 'Morning Run (Edit)' }),
    });
    assert.equal(patched.status, 200);
    const { track: patchedTrack } = await patched.json();
    assert.equal(patchedTrack.title, 'Morning Run (Edit)');
    assert.equal(patchedTrack.revision, 2);

    // 6. Delete track 1 -> media STILL referenced by track 2, so GC is NOT queued
    const del1 = await localFetch(`${ORIGIN}/api/v1/tracks/${imp1.track.id}`, {
      method: 'DELETE',
      headers: { ...auth, 'x-csrf-token': csrfToken },
    });
    assert.equal(del1.status, 200);
    assert.equal((await del1.json()).gcQueued, false);

    // 7. Delete track 2 -> no active tracks left referencing media -> GC queued and removes object!
    const del2 = await localFetch(`${ORIGIN}/api/v1/tracks/${imp2.track.id}`, {
      method: 'DELETE',
      headers: { ...auth, 'x-csrf-token': csrfToken },
    });
    assert.equal(del2.status, 200);
    assert.equal((await del2.json()).gcQueued, true);

    const gcRes = await localFetch(`${ORIGIN}/api/v1/admin/gc`, {
      method: 'POST',
      headers: { ...auth, 'x-csrf-token': csrfToken },
    });
    assert.equal(gcRes.status, 200);
    const gcJson = await gcRes.json();
    assert.equal(gcJson.deletedObjects, 1);
    assert.equal(env.AUDIO_BUCKET.objects.size, 1); // Only artwork remains; audio blob deleted!
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('upload validation rejects >25 MiB (413), bad checksum (422), bad size (422), and aborts cleanly', async () => {
  const { env, cookie, csrfToken } = await setupEnv();
  const h = { origin: ORIGIN, cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' };

  // >25 MiB -> 413
  const big = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/uploads`, {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ sha256: 'c'.repeat(64), bytes: 26 * 1024 * 1024 }),
    }),
    env,
  );
  assert.equal(big.status, 413);

  // Reserve small upload
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const realHash = await sha256Hex(payload);
  const resv = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/uploads`, {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ sha256: realHash, bytes: payload.byteLength }),
    }),
    env,
  );
  assert.equal(resv.status, 201);
  const { upload } = await resv.json();

  // Bad size -> 422
  const badSize = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/uploads/${upload.id}/audio`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'x-csrf-token': csrfToken, 'content-type': 'audio/mp4' },
      body: new Uint8Array([1, 2, 3]),
    }),
    env,
  );
  assert.equal(badSize.status, 422);

  // Bad checksum -> 422
  const badHash = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/uploads/${upload.id}/audio`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'x-csrf-token': csrfToken, 'content-type': 'audio/mp4' },
      body: new Uint8Array([9, 2, 3, 4, 5, 6, 7, 8]),
    }),
    env,
  );
  assert.equal(badHash.status, 422);

  // Upload valid audio then abort -> GC deletes object from R2
  const okPut = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/uploads/${upload.id}/audio`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'x-csrf-token': csrfToken, 'content-type': 'audio/mp4' },
      body: payload,
    }),
    env,
  );
  assert.equal(okPut.status, 200);
  assert.equal(env.AUDIO_BUCKET.objects.size, 1);

  const abortRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/uploads/${upload.id}`, {
      method: 'DELETE',
      headers: { origin: ORIGIN, cookie, 'x-csrf-token': csrfToken },
    }),
    env,
  );
  assert.equal(abortRes.status, 200);

  const gcRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/admin/gc`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-csrf-token': csrfToken },
    }),
    env,
  );
  assert.equal(gcRes.status, 200);
  assert.equal((await gcRes.json()).deletedObjects, 1);
  assert.equal(env.AUDIO_BUCKET.objects.size, 0);
});

test('direct web_upload supports extra audio MIMEs and PUT /tracks/:id/artwork sets & deduplicates cover art', async () => {
  const { env, cookie, csrfToken } = await setupEnv();
  const authHeaders = { origin: ORIGIN, cookie, 'x-csrf-token': csrfToken };

  const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);
  const mp3Hash = await sha256Hex(mp3Bytes);

  // Reserve an MP3 upload with minimal metadata (no artist/album/genre/artwork)
  const resv = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/uploads`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        sha256: mp3Hash,
        bytes: mp3Bytes.byteLength,
        mime: 'audio/mpeg',
        codec: 'mp3',
        title: 'Voice Memo Song',
        durationMs: 0,
        sourceProvider: 'web_upload',
      }),
    }),
    env,
  );
  assert.equal(resv.status, 201);
  const { upload } = await resv.json();

  const putAudio = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/uploads/${upload.id}/audio`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'audio/mpeg' },
      body: mp3Bytes,
    }),
    env,
  );
  assert.equal(putAudio.status, 200);

  // Object key preserves .mp3 extension
  const storedKeys = [...env.AUDIO_BUCKET.objects.keys()];
  assert.equal(storedKeys.length, 1);
  assert.ok(storedKeys[0].endsWith('.mp3'), `expected .mp3 key, got ${storedKeys[0]}`);

  const commit = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/uploads/${upload.id}/commit`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Voice Memo Song',
        durationMs: 0,
        sourceProvider: 'web_upload',
      }),
    }),
    env,
  );
  assert.equal(commit.status, 201);
  const { track } = await commit.json();
  assert.equal(track.sourceProvider, 'web_upload');
  assert.equal(track.artist, null);
  assert.equal(track.artworkId, null);

  // Later: agent attaches cover art to the existing track via PUT /api/v1/tracks/:id/artwork
  const webpBytes = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  ]);
  // Validation & auth error paths on PUT /tracks/:id/artwork
  const badCt = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/${track.id}/artwork`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'image/png' },
      body: webpBytes,
    }),
    env,
  );
  assert.equal(badCt.status, 415);

  const sneakyCt = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/${track.id}/artwork`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'text/plain; x=image/webp' },
      body: webpBytes,
    }),
    env,
  );
  assert.equal(sneakyCt.status, 415);

  const emptyArt = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/${track.id}/artwork`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'image/webp' },
      body: new Uint8Array(0),
    }),
    env,
  );
  assert.equal(emptyArt.status, 422);
  assert.equal((await emptyArt.json()).error.code, 'UNPROCESSABLE');

  const badHeader = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/${track.id}/artwork`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'image/webp' },
      body: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
    }),
    env,
  );
  assert.equal(badHeader.status, 422);

  const bigArt = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/${track.id}/artwork`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'image/webp', 'content-length': String(2 * 1024 * 1024 + 1) },
      body: webpBytes,
    }),
    env,
  );
  assert.equal(bigArt.status, 413);

  const noCsrf = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/${track.id}/artwork`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'image/webp' },
      body: webpBytes,
    }),
    env,
  );
  assert.equal(noCsrf.status, 403);

  const badId = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/not-a-uuid/artwork`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'image/webp' },
      body: webpBytes,
    }),
    env,
  );
  assert.equal(badId.status, 400);

  const missingTrack = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/${crypto.randomUUID()}/artwork`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'image/webp' },
      body: webpBytes,
    }),
    env,
  );
  assert.equal(missingTrack.status, 404);

  const setArt1 = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/${track.id}/artwork`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'image/webp' },
      body: webpBytes,
    }),
    env,
  );
  assert.equal(setArt1.status, 200);
  const art1Json = await setArt1.json();
  assert.equal(art1Json.dedupReusedArtwork, false);
  assert.equal(art1Json.track.artwork_id, art1Json.artworkId);
  assert.equal(art1Json.track.revision, 2);

  // Re-uploading identical artwork deduplicates cleanly
  const setArt2 = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/tracks/${track.id}/artwork`, {
      method: 'PUT',
      headers: { ...authHeaders, 'content-type': 'image/webp' },
      body: webpBytes,
    }),
    env,
  );
  assert.equal(setArt2.status, 200);
  const art2Json = await setArt2.json();
  assert.equal(art2Json.dedupReusedArtwork, true);
  assert.equal(art2Json.artworkId, art1Json.artworkId);
  assert.equal(art2Json.track.revision, 3);

  // Sync changes feed includes both artwork upsert and track upsert
  const syncRes = await worker.fetch(
    new Request(`${ORIGIN}/api/v1/sync?after=0&include=entities`, { headers: { cookie } }),
    env,
  );
  const syncJson = await syncRes.json();
  assert.ok(syncJson.changes.some((c) => c.entity_type === 'artwork' && c.entity_id === art1Json.artworkId));
  assert.equal(syncJson.entities.tracks[track.id].artwork_id, art1Json.artworkId);
});
