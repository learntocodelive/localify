import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSliceEngine,
  parseRangeHeader,
  parseVirtualMediaPath,
} from '../public/range-core.js';

/** Minimal in-memory Cache Storage mock. */
function createMemoryCache() {
  const store = new Map();
  const norm = (req) => new URL(typeof req === 'string' ? req : req.url, 'https://local.test').pathname;
  return {
    async match(req) {
      const entry = store.get(norm(req));
      return entry ? entry.clone() : undefined;
    },
    async put(req, res) {
      store.set(norm(req), res.clone());
    },
    async delete(req) {
      return store.delete(norm(req));
    },
    async keys() {
      return [...store.keys()].map((p) => new Request(`https://local.test${p}`));
    },
  };
}

/** Range-capable upstream fetch mock serving deterministic bytes. */
function createUpstream(data, { delayMs = 0, ignoreRange = false, contentType = 'audio/mp4' } = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const range = new Headers(init.headers).get('range');
    calls.push({ url, range });
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));

    if (ignoreRange || !range) {
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': contentType,
          'content-length': String(data.byteLength),
          'accept-ranges': 'bytes',
        },
      });
    }

    const parsed = parseRangeHeader(range, data.byteLength);
    if (parsed.kind === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: { 'content-range': `bytes */${data.byteLength}` },
      });
    }
    const { start, end } = parsed;
    const chunk = data.subarray(start, end + 1);
    return new Response(chunk, {
      status: 206,
      headers: {
        'content-type': contentType,
        'content-length': String(chunk.byteLength),
        'content-range': `bytes ${start}-${end}/${data.byteLength}`,
        'accept-ranges': 'bytes',
      },
    });
  };
  return { fetchFn, calls };
}

function makeBytes(len) {
  const buf = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    buf[i] = (i * 31 + 17) & 0xff;
  }
  return buf;
}

test('parseVirtualMediaPath parses valid paths and rejects invalid ones', () => {
  assert.deepEqual(parseVirtualMediaPath('/local-media/lib1/track-abc.m4a'), {
    libraryId: 'lib1',
    mediaId: 'track-abc',
    ext: 'm4a',
  });
  assert.equal(parseVirtualMediaPath('/api/v0/media/track-abc'), null);
  assert.equal(parseVirtualMediaPath('/local-media/lib1/../escape.m4a'), null);
});

test('parseRangeHeader handles full, bounded, open-ended, suffix, and invalid ranges', () => {
  assert.deepEqual(parseRangeHeader(null, 100), { kind: 'full' });
  assert.deepEqual(parseRangeHeader('bytes=0-9', 100), { kind: 'partial', start: 0, end: 9 });
  assert.deepEqual(parseRangeHeader('bytes=90-999', 100), { kind: 'partial', start: 90, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=50-', 100), { kind: 'partial', start: 50, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=-10', 100), { kind: 'partial', start: 90, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=-500', 100), { kind: 'partial', start: 0, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=100-110', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRangeHeader('bytes=20-10', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRangeHeader('bytes=-0', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRangeHeader('bytes=-', 100), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRangeHeader('bytes=0-1', 0), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRangeHeader('bytes=0-1, 4-5', 100), { kind: 'full' });
});

test('serves progressive 206 across multiple slices and caches with zero upstream requests on replay', async () => {
  const sliceSize = 1024;
  const data = makeBytes(sliceSize * 2 + 300); // 3 slices (2348 bytes)
  const cache = createMemoryCache();
  const upstream = createUpstream(data);
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn: upstream.fetchFn, sliceSize });

  // 1. Open-ended play request (Chrome style)
  const r1 = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/t1.m4a', { headers: { range: 'bytes=0-' } }),
  );
  assert.equal(r1.status, 206);
  assert.equal(r1.headers.get('content-range'), `bytes 0-${data.byteLength - 1}/${data.byteLength}`);
  assert.equal(r1.headers.get('accept-ranges'), 'bytes');
  const got1 = new Uint8Array(await r1.arrayBuffer());
  assert.deepEqual(got1, data);
  assert.equal(upstream.calls.length, 3); // Exactly 1 fetch per slice
  assert.equal(engine.getStats().upstreamBytes, data.byteLength); // 0% redundant bytes

  // 2. Full replay & boundary-crossing seek must make ZERO upstream requests
  const upstreamCallsBefore = upstream.calls.length;
  const rCross = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/t1.m4a', {
      headers: { range: `bytes=${sliceSize - 25}-${sliceSize + 40}` },
    }),
  );
  assert.equal(rCross.status, 206);
  assert.equal(rCross.headers.get('content-range'), `bytes ${sliceSize - 25}-${sliceSize + 40}/${data.byteLength}`);
  const crossGot = new Uint8Array(await rCross.arrayBuffer());
  assert.deepEqual(crossGot, data.subarray(sliceSize - 25, sliceSize + 41));

  const rSuffix = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/t1.m4a', { headers: { range: 'bytes=-50' } }),
  );
  assert.equal(rSuffix.status, 206);
  assert.deepEqual(new Uint8Array(await rSuffix.arrayBuffer()), data.subarray(data.byteLength - 50));

  const rHead = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/t1.m4a', { method: 'HEAD' }),
  );
  assert.equal(rHead.status, 200);
  assert.equal(rHead.headers.get('content-length'), String(data.byteLength));
  assert.equal((await rHead.arrayBuffer()).byteLength, 0);

  const r416 = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/t1.m4a', { headers: { range: `bytes=${data.byteLength + 10}-` } }),
  );
  assert.equal(r416.status, 416);
  assert.equal(r416.headers.get('content-range'), `bytes */${data.byteLength}`);

  assert.equal(upstream.calls.length, upstreamCallsBefore); // ZERO cloud requests!

  // 3. Offline-only mode still serves cached slices cleanly
  engine.setOfflineOnly(true);
  const rOffline = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/t1.m4a', { headers: { range: 'bytes=10-500' } }),
  );
  assert.equal(rOffline.status, 206);
  assert.deepEqual(new Uint8Array(await rOffline.arrayBuffer()), data.subarray(10, 501));
});

test('coalesces concurrent requests for the same missing slice', async () => {
  const sliceSize = 512;
  const data = makeBytes(1200);
  const cache = createMemoryCache();
  const upstream = createUpstream(data, { delayMs: 25 });
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn: upstream.fetchFn, sliceSize });

  // Prefetch metadata + slice 0 first? Even colder: two simultaneous requests on cold cache!
  const [a, b] = await Promise.all([
    engine.handleMediaRequest(
      new Request('https://local.test/local-media/default/c1.m4a', { headers: { range: 'bytes=0-1' } }),
    ),
    engine.handleMediaRequest(
      new Request('https://local.test/local-media/default/c1.m4a', { headers: { range: 'bytes=0-100' } }),
    ),
  ]);
  assert.equal(a.status, 206);
  assert.equal(b.status, 206);
  assert.deepEqual(new Uint8Array(await a.arrayBuffer()), data.subarray(0, 2));
  assert.deepEqual(new Uint8Array(await b.arrayBuffer()), data.subarray(0, 101));
  assert.equal(upstream.calls.length, 1); // Coalesced into a single upstream request!
  assert.equal(engine.getStats().coalescedRequests, 1);
});

test('returns 503 for uncached slice when offline-only mode is enabled', async () => {
  const sliceSize = 512;
  const data = makeBytes(1500);
  const cache = createMemoryCache();
  const upstream = createUpstream(data);
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn: upstream.fetchFn, sliceSize });

  // Cache only slice 0
  await engine.prefetchTrack({ libraryId: 'default', mediaId: 'p1', maxSlices: 1 });
  engine.setOfflineOnly(true);

  const okRes = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/p1.m4a', { headers: { range: 'bytes=0-100' } }),
  );
  assert.equal(okRes.status, 206);

  const missRes = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/p1.m4a', { headers: { range: 'bytes=700-800' } }),
  );
  assert.equal(missRes.status, 503);
});

test('cancelling a multi-slice stream stops fetching remaining slices', async () => {
  const sliceSize = 1024;
  const data = makeBytes(sliceSize * 5);
  const cache = createMemoryCache();
  const upstream = createUpstream(data);
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn: upstream.fetchFn, sliceSize });

  const res = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/s1.m4a', { headers: { range: 'bytes=0-' } }),
  );
  assert.equal(res.status, 206);
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await reader.cancel();
  assert.ok(upstream.calls.length < 5, `Expected fewer than 5 fetches after cancel, got ${upstream.calls.length}`);
  assert.equal(engine.getStats().abortedStreams, 1);
});

test('handles upstream that ignores Range and returns 200 OK by splitting into slices', async () => {
  const sliceSize = 512;
  const data = makeBytes(1300);
  const cache = createMemoryCache();
  const upstream = createUpstream(data, { ignoreRange: true });
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn: upstream.fetchFn, sliceSize });

  const res = await engine.handleMediaRequest(
    new Request('https://local.test/local-media/default/full.m4a', { headers: { range: 'bytes=600-900' } }),
  );
  assert.equal(res.status, 206);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), data.subarray(600, 901));

  const status = await engine.getCachedSliceIndexes('default', 'full');
  assert.equal(status.state, 'COMPLETE');
  assert.equal(status.cachedSlices.length, 3);
});
