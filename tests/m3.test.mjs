import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DOWNLOAD_STATES,
  assembleBlobFromCache,
  computeCachedBytes,
  createDownloadManager,
  createSliceEngine,
  parseRangeHeader,
  sliceCacheKey,
} from '../packages/media-cache/index.js';
import {
  PLAYER_STATES,
  REPEAT_MODES,
  createMediaSessionController,
  createMemoryStorage,
  createPlayerEngine,
  createSleepTimer,
  pickAutoplayNext,
  resumeAudio,
  shuffleQueue,
} from '../packages/player/index.js';

/** In-memory Cache Storage mock faithful to match/put/delete/keys. */
function createMockCache() {
  const store = new Map();
  return {
    store,
    async match(key) {
      const p = key instanceof Request ? new URL(key.url).pathname : new URL(key, 'https://local.invalid').pathname;
      const entry = store.get(p);
      if (!entry) return undefined;
      return new Response(entry.body.slice(), { status: entry.status, headers: entry.headers });
    },
    async put(key, response) {
      const p = key instanceof Request ? new URL(key.url).pathname : new URL(key, 'https://local.invalid').pathname;
      const body = new Uint8Array(await response.arrayBuffer());
      store.set(p, { body, status: response.status, headers: new Headers(response.headers) });
    },
    async delete(key) {
      const p = key instanceof Request ? new URL(key.url).pathname : new URL(key, 'https://local.invalid').pathname;
      return store.delete(p);
    },
    async keys() {
      return [...store.keys()].map((p) => new Request(`https://local.invalid${p}`));
    },
  };
}

function makePatternBytes(size) {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) buf[i] = (i * 31 + 7) & 0xff;
  return buf;
}

function makeUpstreamFetch(bytes, { contentType = 'audio/mp4', ignoreRange = false, delayMs = 0 } = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const range = new Headers(init.headers).get('range');
    calls.push({ url, range });
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (ignoreRange || !range) {
      return new Response(bytes.slice(), {
        status: 200,
        headers: {
          'content-type': contentType,
          'content-length': String(bytes.byteLength),
        },
      });
    }
    const parsed = parseRangeHeader(range, bytes.byteLength);
    if (parsed.kind === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: { 'content-range': `bytes */${bytes.byteLength}` },
      });
    }
    const start = parsed.kind === 'partial' ? parsed.start : 0;
    const end = parsed.kind === 'partial' ? parsed.end : bytes.byteLength - 1;
    const chunk = bytes.subarray(start, end + 1);
    return new Response(chunk.slice(), {
      status: 206,
      headers: {
        'content-type': contentType,
        'content-length': String(chunk.byteLength),
        'content-range': `bytes ${start}-${end}/${bytes.byteLength}`,
      },
    });
  };
  return { fetchFn, calls };
}

// ── packages/media-cache tests ────────────────────────────────────────────────

test('media-cache: progressive streaming tee yields first chunk before full slice completes', async () => {
  const sliceSize = 1000;
  const totalBytes = 2500;
  const source = makePatternBytes(totalBytes);
  const cache = createMockCache();

  let releaseSecondChunk;
  const secondChunkGate = new Promise((resolve) => {
    releaseSecondChunk = resolve;
  });

  const engine = createSliceEngine({
    openCache: async () => cache,
    sliceSize,
    fetchFn: async (_url, init) => {
      const range = new Headers(init.headers).get('range');
      const parsed = parseRangeHeader(range, totalBytes);
      const start = parsed.start;
      const end = parsed.end;
      const stream = new ReadableStream({
        async start(controller) {
          // Deliver first 100 bytes immediately
          controller.enqueue(source.subarray(start, Math.min(end + 1, start + 100)).slice());
          await secondChunkGate;
          if (start + 100 <= end) {
            controller.enqueue(source.subarray(start + 100, end + 1).slice());
          }
          controller.close();
        },
      });
      return new Response(stream, {
        status: 206,
        headers: {
          'content-type': 'audio/mp4',
          'content-range': `bytes ${start}-${end}/${totalBytes}`,
          'content-length': String(end - start + 1),
        },
      });
    },
  });

  const res = await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/lib1/track1.m4a', {
      headers: { range: 'bytes=0-999' },
    }),
  );
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('x-localify-stream'), 'tee');
  assert.equal(res.headers.get('content-range'), 'bytes 0-999/2500');

  // Read FIRST chunk BEFORE releasing the rest of slice 0!
  const reader = res.body.getReader();
  const firstRead = await reader.read();
  assert.equal(firstRead.done, false);
  assert.deepEqual(firstRead.value, source.subarray(0, 100));
  // Slice 0 must NOT be persisted yet since upstream hasn't delivered bytes 100..999
  assert.equal(cache.store.has('/lib1/track1/part-0'), false);

  // Release rest of slice 0
  releaseSecondChunk();
  const restChunks = [firstRead.value];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    restChunks.push(value);
  }
  const combined = new Uint8Array(restChunks.reduce((n, c) => n + c.byteLength, 0));
  let off = 0;
  for (const c of restChunks) {
    combined.set(c, off);
    off += c.byteLength;
  }
  assert.deepEqual(combined, source.subarray(0, 1000));

  // Wait briefly for cacheBranch write to settle
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cache.store.has('/lib1/track1/part-0'), true);
  assert.equal(engine.getStats().teeStreams, 1);
});

test('media-cache: cross-slice 206, HEAD, 416, and 0 upstream requests when cached', async () => {
  const sliceSize = 1024;
  const source = makePatternBytes(3500);
  const cache = createMockCache();
  const upstream = makeUpstreamFetch(source);
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn: upstream.fetchFn, sliceSize });

  // Prefetch full track
  const pf = await engine.prefetchTrack({ libraryId: 'libA', mediaId: 'm1' });
  assert.equal(pf.ok, true);
  assert.equal(pf.state, DOWNLOAD_STATES.COMPLETE);
  assert.equal(pf.totalSlices, 4);

  const upstreamCountAfterPrefetch = upstream.calls.length;
  assert.equal(upstreamCountAfterPrefetch, 4);

  // Cross-slice 206 (spans slice 0, 1, and 2)
  const cross = await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/libA/m1.m4a', {
      headers: { range: 'bytes=500-2500' },
    }),
  );
  assert.equal(cross.status, 206);
  assert.equal(cross.headers.get('content-range'), 'bytes 500-2500/3500');
  const crossBuf = new Uint8Array(await cross.arrayBuffer());
  assert.deepEqual(crossBuf, source.subarray(500, 2501));

  // HEAD request
  const head = await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/libA/m1.m4a', {
      method: 'HEAD',
      headers: { range: 'bytes=100-199' },
    }),
  );
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-length'), '100');
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  // Unsatisfiable 416
  const r416 = await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/libA/m1.m4a', {
      headers: { range: 'bytes=99999-' },
    }),
  );
  assert.equal(r416.status, 416);
  assert.equal(r416.headers.get('content-range'), 'bytes */3500');

  // Zero additional upstream requests!
  assert.equal(upstream.calls.length, upstreamCountAfterPrefetch);
});

test('media-cache: cold unsatisfiable range returns 416 cleanly', async () => {
  const source = makePatternBytes(1200);
  const cache = createMockCache();
  const upstream = makeUpstreamFetch(source);
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn: upstream.fetchFn, sliceSize: 512 });

  const res = await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/lib1/m2.m4a', {
      headers: { range: 'bytes=5000-6000' },
    }),
  );
  assert.equal(res.status, 416);
  assert.equal(res.headers.get('content-range'), 'bytes */1200');
});

test('media-cache: request coalescing deduplicates concurrent cold slice fetches', async () => {
  const source = makePatternBytes(2048);
  const cache = createMockCache();
  const upstream = makeUpstreamFetch(source, { delayMs: 25 });
  const engine = createSliceEngine({
    openCache: async () => cache,
    fetchFn: upstream.fetchFn,
    sliceSize: 1024,
    enableStreamingTee: false,
  });

  // Prime meta with slice 0 first
  await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/lib1/coal.m4a', {
      headers: { range: 'bytes=0-10' },
    }),
  );
  const before = upstream.calls.length;

  // Fire 3 concurrent requests for uncached slice 1
  const results = await Promise.all([
    engine.handleMediaRequest(new Request('https://localify.test/local-media/lib1/coal.m4a', { headers: { range: 'bytes=1024-1100' } })),
    engine.handleMediaRequest(new Request('https://localify.test/local-media/lib1/coal.m4a', { headers: { range: 'bytes=1100-1200' } })),
    engine.handleMediaRequest(new Request('https://localify.test/local-media/lib1/coal.m4a', { headers: { range: 'bytes=1200-1500' } })),
  ]);
  for (const r of results) assert.equal(r.status, 206);
  assert.equal(upstream.calls.length - before, 1);
  assert.ok(engine.getStats().coalescedRequests >= 2);
});

test('media-cache: offline-only returns 503 on miss and serves cached slices with 0 upstream requests', async () => {
  const source = makePatternBytes(2048);
  const cache = createMockCache();
  const upstream = makeUpstreamFetch(source);
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn: upstream.fetchFn, sliceSize: 1024 });

  // Cache only slice 0
  await engine.prefetchTrack({ libraryId: 'lib1', mediaId: 'off', maxSlices: 1 });
  const callsAfterOneSlice = upstream.calls.length;

  engine.setOfflineOnly(true);

  const hit = await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/lib1/off.m4a', { headers: { range: 'bytes=0-511' } }),
  );
  assert.equal(hit.status, 206);
  assert.deepEqual(new Uint8Array(await hit.arrayBuffer()), source.subarray(0, 512));

  const miss = await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/lib1/off.m4a', { headers: { range: 'bytes=1024-1500' } }),
  );
  assert.equal(miss.status, 503);

  const completelyAbsent = await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/lib1/never.m4a', { headers: { range: 'bytes=0-10' } }),
  );
  assert.equal(completelyAbsent.status, 503);

  assert.equal(upstream.calls.length, callsAfterOneSlice);

  // Blob assembly returns null when PARTIAL
  assert.equal(await assembleBlobFromCache({ openCache: async () => cache, libraryId: 'lib1', mediaId: 'off', sliceSize: 1024 }), null);
});

test('media-cache: 200 OK full-file fallback splits into immutable slices', async () => {
  const source = makePatternBytes(2500);
  const cache = createMockCache();
  const upstream = makeUpstreamFetch(source, { ignoreRange: true });
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn: upstream.fetchFn, sliceSize: 1024 });

  const res = await engine.handleMediaRequest(
    new Request('https://localify.test/local-media/lib1/full.m4a', { headers: { range: 'bytes=0-100' } }),
  );
  assert.equal(res.status, 206);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), source.subarray(0, 101));

  const status = await engine.getCachedSliceIndexes('lib1', 'full');
  assert.equal(status.state, DOWNLOAD_STATES.COMPLETE);
  assert.deepEqual(status.cachedSlices, [0, 1, 2]);
  assert.equal(upstream.calls.length, 1);

  const assembled = await assembleBlobFromCache({ openCache: async () => cache, libraryId: 'lib1', mediaId: 'full', sliceSize: 1024 });
  assert.ok(assembled);
  assert.equal(assembled.totalBytes, 2500);
});

test('media-cache: download manager handles concurrency, COMPLETE, FAILED, progress, and cancel', async () => {
  let activeCount = 0;
  let maxSeenActive = 0;
  const events = [];

  const dm = createDownloadManager({
    concurrency: 2,
    onProgress: (ev) => events.push(ev),
    downloadFn: async ({ mediaId, signal, onProgress }) => {
      activeCount += 1;
      maxSeenActive = Math.max(maxSeenActive, activeCount);
      try {
        onProgress({ cachedSlices: 1, totalSlices: 2, bytesDone: 512, totalBytes: 1024, state: DOWNLOAD_STATES.PARTIAL });
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (signal.aborted) return { ok: false, aborted: true, cachedSlices: [0], totalSlices: 2 };
        if (mediaId === 'bad') return { ok: false, error: 'HTTP 500' };
        return { ok: true, state: DOWNLOAD_STATES.COMPLETE, cachedSlices: [0, 1], totalSlices: 2, totalBytes: 1024 };
      } finally {
        activeCount -= 1;
      }
    },
  });

  dm.downloadAll([
    { libraryId: 'L', mediaId: 't1' },
    { libraryId: 'L', mediaId: 't2' },
    { libraryId: 'L', mediaId: 'bad' },
    { libraryId: 'L', mediaId: 'cancelme' },
  ]);

  assert.equal(dm.cancel('L', 'cancelme'), true);
  await dm.waitForIdle();

  assert.ok(maxSeenActive <= 2);
  assert.equal(dm.getStatus('L', 't1').state, DOWNLOAD_STATES.COMPLETE);
  assert.equal(dm.getStatus('L', 't2').state, DOWNLOAD_STATES.COMPLETE);
  assert.equal(dm.getStatus('L', 'bad').state, DOWNLOAD_STATES.FAILED);
  assert.equal(dm.getStatus('L', 'bad').error, 'HTTP 500');
  assert.equal(dm.getStatus('L', 'cancelme').state, DOWNLOAD_STATES.ABSENT);
  assert.ok(events.some((e) => e.state === DOWNLOAD_STATES.PARTIAL));
});

// ── packages/player tests ─────────────────────────────────────────────────────

const SAMPLE_TRACKS = [
  { id: 't1', media_id: 'm1', title: 'Midnight Drive', artist: 'Nova', genre: 'Synthwave', energy: 0.7, bpm: 118, mood_json: '["chill","night"]', duration_ms: 180000 },
  { id: 't2', media_id: 'm2', title: 'Neon Rain', artist: 'Pulse', genre: 'Synthwave', energy: 0.65, bpm: 120, mood_json: '["night","dreamy"]', duration_ms: 200000 },
  { id: 't3', media_id: 'm3', title: 'Morning Espresso', artist: 'Acoustic Co', genre: 'Folk', energy: 0.3, bpm: 90, mood_json: '["warm","morning"]', duration_ms: 150000 },
  { id: 't4', media_id: 'm4', title: 'High Voltage', artist: 'Volt', genre: 'Rock', energy: 0.95, bpm: 145, mood_json: '["workout"]', duration_ms: 210000 },
];

test('player: state transitions, prev-track >3s restart, repeat modes, and shuffle preserving current', async () => {
  const storage = createMemoryStorage();
  const played = [];
  const seeked = [];

  const engine = createPlayerEngine({
    storage,
    getLibraryTracks: () => SAMPLE_TRACKS,
    loadAndPlay: async (track) => {
      played.push(track.id);
      return { ok: true, duration: track.duration_ms / 1000 };
    },
    seekMedia: (s) => seeked.push(s),
    rng: () => 0.42,
  });

  assert.equal(engine.getState().state, PLAYER_STATES.IDLE);

  await engine.playTrack(SAMPLE_TRACKS[0], { queueTracks: SAMPLE_TRACKS });
  assert.equal(engine.getState().state, PLAYER_STATES.PLAYING);
  assert.equal(engine.getState().currentTrackId, 't1');

  // Prev when > 3s restarts track instead of going back
  engine.setTime(12);
  const prevRestart = await engine.previous();
  assert.equal(prevRestart.restarted, true);
  assert.equal(engine.getState().currentTime, 0);
  assert.equal(seeked.at(-1), 0);

  // Shuffle preserves current track at index 0
  engine.setShuffle(true);
  assert.equal(engine.getState().queue[0], 't1');
  assert.equal(engine.getState().currentIndex, 0);
  assert.equal(engine.getState().queue.length, 4);

  engine.setShuffle(false);
  assert.deepEqual(engine.getState().queue, ['t1', 't2', 't3', 't4']);

  // Prev at <=3s on index 0 with repeat=all wraps to last track
  engine.setRepeat(REPEAT_MODES.ALL);
  engine.setTime(1);
  await engine.previous();
  assert.equal(engine.getState().currentTrackId, 't4');

  // Repeat ONE replays current track on natural end
  engine.setRepeat(REPEAT_MODES.ONE);
  await engine.handleTrackEnded();
  assert.equal(engine.getState().currentTrackId, 't4');

  // Next wraps to t1 under repeat=all
  engine.setRepeat(REPEAT_MODES.ALL);
  await engine.next();
  assert.equal(engine.getState().currentTrackId, 't1');

  // Pause & stop
  engine.pause();
  assert.equal(engine.getState().state, PLAYER_STATES.PAUSED);
  engine.stop();
  assert.equal(engine.getState().state, PLAYER_STATES.IDLE);
  engine.dispose();
});

test('player: Fisher-Yates shuffleQueue preserves pinned item at index 0', () => {
  const arr = ['a', 'b', 'c', 'd', 'e'];
  const out = shuffleQueue(arr, 'c', () => 0.1);
  assert.equal(out[0], 'c');
  assert.deepEqual([...out].sort(), [...arr].sort());
});

test('player: tag-based autoplay picks similar track, excludes recent, and prefers cached offline', () => {
  // Online: seed t1 (Synthwave, night, chill) should prefer t2 (Synthwave, night, energy 0.65)
  const onlinePick = pickAutoplayNext({
    seedTrack: SAMPLE_TRACKS[0],
    libraryTracks: SAMPLE_TRACKS,
    recentTrackIds: ['t1'],
    offlineOnly: false,
    rng: () => 0,
  });
  assert.equal(onlinePick.id, 't2');

  // Excluding t2 skips to another track
  const skipRecent = pickAutoplayNext({
    seedTrack: SAMPLE_TRACKS[0],
    libraryTracks: SAMPLE_TRACKS,
    recentTrackIds: ['t1', 't2'],
    offlineOnly: false,
    rng: () => 0,
  });
  assert.notEqual(skipRecent.id, 't1');
  assert.notEqual(skipRecent.id, 't2');

  // Offline: only t3 is cached, so autoplay MUST pick t3 even though t2 matches tags better!
  const offlinePick = pickAutoplayNext({
    seedTrack: SAMPLE_TRACKS[0],
    libraryTracks: SAMPLE_TRACKS,
    recentTrackIds: ['t1'],
    offlineOnly: true,
    isCachedFn: (t) => t.id === 't3',
    rng: () => 0,
  });
  assert.equal(offlinePick.id, 't3');
});

test('player: sleep timer duration deadline, end-of-track, and restore semantics', () => {
  let now = 1_000_000;
  let expiredReason = null;
  const timer = createSleepTimer({
    nowFn: () => now,
    onExpire: ({ reason }) => {
      expiredReason = reason;
    },
  });

  timer.setMinutes(15);
  assert.equal(timer.getState().active, true);
  assert.equal(timer.getState().deadlineMs, now + 15 * 60 * 1000);

  // Advance past deadline & check
  now += 16 * 60 * 1000;
  assert.equal(timer.check(), true);
  assert.equal(expiredReason, 'deadline-reached');
  assert.equal(timer.getState().active, false);

  // End-of-track mode
  expiredReason = null;
  timer.setEndOfTrack();
  assert.equal(timer.notifyTrackEnded(), true);
  assert.equal(expiredReason, 'end-of-track');
  assert.equal(timer.getState().active, false);

  // Restoring an already-expired deadline clears cleanly
  timer.restore({ mode: 'duration', deadlineMs: now - 5000 });
  assert.equal(timer.getState().active, false);

  // Restoring a future deadline keeps it active
  const future = now + 30 * 60 * 1000;
  timer.restore({ mode: 'duration', deadlineMs: future });
  assert.equal(timer.getState().active, true);
  assert.equal(timer.getState().deadlineMs, future);
  timer.dispose();
});

test('player: persistence restores paused state with queue, position, shuffle, repeat, and sleep deadline', async () => {
  const storage = createMemoryStorage();
  const now = 5_000_000;

  const p1 = createPlayerEngine({
    storage,
    nowFn: () => now,
    getLibraryTracks: () => SAMPLE_TRACKS,
    loadAndPlay: async () => ({ ok: true, duration: 180 }),
  });

  await p1.playTrack(SAMPLE_TRACKS[1], { queueTracks: SAMPLE_TRACKS });
  p1.setTime(42.5, 200);
  p1.setRepeat(REPEAT_MODES.ALL);
  p1.setShuffle(true);
  p1.sleepTimer.setMinutes(30);
  p1.persistState(true);
  p1.dispose();

  let resumedAutomatically = false;
  const p2 = createPlayerEngine({
    storage,
    nowFn: () => now + 1000,
    getLibraryTracks: () => SAMPLE_TRACKS,
    loadAndPlay: async () => {
      resumedAutomatically = true;
      return { ok: true };
    },
  });

  assert.equal(p2.restore(), true);
  const st = p2.getState();
  assert.equal(st.state, PLAYER_STATES.PAUSED); // Always restores paused!
  assert.equal(resumedAutomatically, false);
  assert.equal(st.currentTrackId, 't2');
  assert.equal(st.currentTime, 42.5);
  assert.equal(st.repeat, REPEAT_MODES.ALL);
  assert.equal(st.shuffle, true);
  assert.equal(st.sleepTimer.mode, 'duration');
  assert.equal(st.sleepTimer.deadlineMs, now + 30 * 60 * 1000);
  p2.dispose();
});

test('player: generation-ID cancellation prevents rapid track switch races', async () => {
  const resolvers = new Map();
  const engine = createPlayerEngine({
    getLibraryTracks: () => SAMPLE_TRACKS,
    loadAndPlay: (track) =>
      new Promise((resolve) => {
        resolvers.set(track.id, resolve);
      }),
  });

  const firstPromise = engine.playTrack(SAMPLE_TRACKS[0]);
  const secondPromise = engine.playTrack(SAMPLE_TRACKS[1]);

  // Resolve the SECOND track first, then the STALE first track
  resolvers.get('t2')({ ok: true, duration: 200 });
  const r2 = await secondPromise;
  assert.equal(r2.ok, true);
  assert.equal(engine.getState().currentTrackId, 't2');

  resolvers.get('t1')({ ok: true, duration: 180 });
  const r1 = await firstPromise;
  assert.equal(r1.stale, true);
  assert.equal(engine.getState().currentTrackId, 't2');
  assert.equal(engine.getState().state, PLAYER_STATES.PLAYING);
  engine.dispose();
});

test('player: maps NotAllowedError to NEEDS_USER_GESTURE and 503 to WAITING_FOR_NETWORK', async () => {
  const p1 = createPlayerEngine({
    getLibraryTracks: () => SAMPLE_TRACKS,
    loadAndPlay: async () => {
      const e = new Error('Autoplay blocked');
      e.name = 'NotAllowedError';
      throw e;
    },
  });
  await p1.playTrack(SAMPLE_TRACKS[0]);
  assert.equal(p1.getState().state, PLAYER_STATES.NEEDS_USER_GESTURE);
  p1.dispose();

  const p2 = createPlayerEngine({
    getLibraryTracks: () => SAMPLE_TRACKS,
    loadAndPlay: async () => {
      const e = new Error('Offline miss');
      e.status = 503;
      throw e;
    },
  });
  await p2.playTrack(SAMPLE_TRACKS[0]);
  assert.equal(p2.getState().state, PLAYER_STATES.WAITING_FOR_NETWORK);
  p2.dispose();
});

test('player: media-session wrapper wires handlers and throttles setPositionState', () => {
  const handlers = new Map();
  const posCalls = [];
  const fakeNav = {
    mediaSession: {
      metadata: null,
      playbackState: 'none',
      setActionHandler(name, fn) {
        handlers.set(name, fn);
      },
      setPositionState(state) {
        posCalls.push(state);
      },
    },
  };
  class FakeMeta {
    constructor(init) {
      Object.assign(this, init);
    }
  }

  let paused = false;
  const mockPlayer = {
    play: () => {},
    pause: () => {
      paused = true;
    },
    previous: () => {},
    next: () => {},
    seek: () => {},
    stop: () => {},
    getState: () => ({ currentTime: 20, duration: 100 }),
  };

  const ctrl = createMediaSessionController({
    nav: fakeNav,
    MediaMetadataCtor: FakeMeta,
    player: mockPlayer,
    positionThrottleMs: 5000,
  });

  assert.equal(ctrl.attach(), true);
  assert.ok(handlers.has('play'));
  assert.ok(handlers.has('pause'));
  assert.ok(handlers.has('seekto'));

  handlers.get('pause')();
  assert.equal(paused, true);

  ctrl.updateMetadata({ title: 'Hello', artist: 'World', album: 'Demo', artwork_id: 'art-1' });
  assert.equal(fakeNav.mediaSession.metadata.title, 'Hello');
  assert.equal(fakeNav.mediaSession.metadata.artwork[0].src, '/api/v1/artwork/art-1');

  ctrl.updatePlaybackState('PLAYING');
  assert.equal(fakeNav.mediaSession.playbackState, 'playing');

  ctrl.updatePosition({ currentTime: 10, duration: 100 });
  ctrl.updatePosition({ currentTime: 11, duration: 100 }); // throttled
  assert.equal(posCalls.length, 1);

  ctrl.updatePosition({ currentTime: 12, duration: 100 }, true); // forced
  assert.equal(posCalls.length, 2);
});

test('media session: progress and sync do not republish the same artwork or playback state', () => {
  const metadata = [];
  const states = [];
  const session = {
    set metadata(value) { metadata.push(value); },
    set playbackState(value) { states.push(value); },
  };
  const ctrl = createMediaSessionController({
    nav: { mediaSession: session },
    MediaMetadataCtor: class { constructor(init) { Object.assign(this, init); } },
    resolveArtworkUrl: track => track.artwork_id || '/icon.svg',
  });
  const track = { id: 't1', title: 'Song' };
  for (let i = 0; i < 100; i++) {
    ctrl.updateMetadata({ ...track });
    ctrl.updatePlaybackState(i === 0 ? 'PREPARING' : 'PLAYING');
  }
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].artwork[0].src, '/icon.svg');
  ctrl.updatePlaybackState('PAUSED');
  ctrl.updatePlaybackState('RESUMING');
  ctrl.updatePlaybackState('PLAYING');
  assert.deepEqual(states, ['playing', 'paused', 'playing']);
  ctrl.updateMetadata({ ...track, artwork_id: 'cover' });
  ctrl.updateMetadata({ ...track, artwork_id: 'cover', title: 'Updated' });
  ctrl.updateMetadata(null);
  ctrl.updateMetadata(null);
  assert.equal(metadata.length, 4);
  assert.equal(metadata[1].artwork[0].src, 'cover');
  assert.equal(metadata[2].title, 'Updated');
  assert.equal(metadata[3], null);
});

test('media session: infers artwork MIME types and resolves absolute URLs when location is present', (t) => {
  const metadata = [];
  const origLocation = globalThis.location;
  globalThis.location = { href: 'https://localify.example/library' };
  t.after(() => {
    if (origLocation === undefined) delete globalThis.location;
    else globalThis.location = origLocation;
  });

  const ctrl = createMediaSessionController({
    nav: { mediaSession: { set metadata(value) { metadata.push(value); } } },
    MediaMetadataCtor: class { constructor(init) { Object.assign(this, init); } },
    resolveArtworkUrl: (track) => track.src,
  });

  ctrl.updateMetadata({ id: 't1', title: 'A', src: '/ui/kit/coast-cover.jpg' });
  ctrl.updateMetadata({ id: 't2', title: 'B', src: '/icon-512.png?v=1' });
  ctrl.updateMetadata({ id: 't3', title: 'C', src: '/icon.svg' });
  ctrl.updateMetadata({ id: 't4', title: 'D', src: '/api/v1/artwork/art-1' });

  assert.deepEqual(
    metadata.map((m) => m.artwork[0]),
    [
      { src: 'https://localify.example/ui/kit/coast-cover.jpg', sizes: '512x512', type: 'image/jpeg' },
      { src: 'https://localify.example/icon-512.png?v=1', sizes: '512x512', type: 'image/png' },
      { src: 'https://localify.example/icon.svg', sizes: '512x512', type: 'image/svg+xml' },
      { src: 'https://localify.example/api/v1/artwork/art-1', sizes: '512x512', type: 'image/webp' },
    ],
  );
});

async function pausedPlayer(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const audio = Object.assign(new EventTarget(), {
    currentTime: 12, readyState: 4, paused: true, attempts: 0,
    async play() {
      this.paused = false;
      this.attempts++;
      this.dispatchEvent(new Event('playing'));
    },
    pause() { this.paused = true; },
    advance() {
      this.currentTime += 0.25;
      this.dispatchEvent(new Event('timeupdate'));
    },
  });
  const player = createPlayerEngine({
    getLibraryTracks: () => SAMPLE_TRACKS,
    pauseMedia: () => audio.pause(),
    resumeMedia: signal => resumeAudio(audio, signal),
  });
  t.after(() => player.dispose());
  await player.playTrack('t1', { queueTracks: SAMPLE_TRACKS, startTime: 12 });
  player.pause();
  return { player, audio };
}

test('resume: a resolved play and playing event with a frozen clock need one retry', async t => {
  const { player, audio } = await pausedPlayer(t);
  t.mock.timers.tick(31000);
  const result = player.play();
  await Promise.resolve();
  assert.equal(player.getState().state, PLAYER_STATES.RESUMING);
  assert.equal(audio.attempts, 1);
  t.mock.timers.tick(1500);
  assert.equal(audio.attempts, 2);
  assert.equal(audio.currentTime, 12);
  audio.advance();
  assert.equal((await result).ok, true);
  assert.equal(player.getState().state, PLAYER_STATES.PLAYING);
  t.mock.timers.tick(30000);
  assert.equal(audio.attempts, 2);
  assert.equal(audio.paused, false);
});

test('resume: normal playback and slow buffering do not trigger a retry', async t => {
  const { player, audio } = await pausedPlayer(t);
  const first = player.play();
  audio.advance();
  assert.equal((await first).ok, true);
  player.pause();
  audio.readyState = 2;
  const second = player.play();
  t.mock.timers.tick(5000);
  assert.equal(audio.attempts, 2);
  audio.readyState = 4;
  audio.advance();
  assert.equal((await second).ok, true);
  t.mock.timers.tick(20000);
  assert.equal(audio.attempts, 2);
});

test('resume: pause, stop, and next cancel pending recovery even when play never settles', async t => {
  const { player, audio } = await pausedPlayer(t);
  audio.play = () => {
    audio.attempts++;
    return new Promise(() => {});
  };
  for (const method of ['pause', 'stop', 'next']) {
    if (player.getState().state === PLAYER_STATES.IDLE) await player.playTrack('t1');
    player.pause();
    const result = player.play();
    await player[method]();
    assert.equal((await result).stale, true);
    t.mock.timers.tick(30000);
  }
  assert.equal(audio.attempts, 3);
  assert.equal(player.getState().currentTrackId, 't2');
});

test('resume: persistent stalls return to paused and gesture errors do not retry', async t => {
  const { player, audio } = await pausedPlayer(t);
  const result = player.play();
  t.mock.timers.tick(1500);
  t.mock.timers.tick(1500);
  assert.equal((await result).ok, false);
  assert.equal(audio.paused, true);
  assert.equal(player.getState().state, PLAYER_STATES.PAUSED);
  assert.match(player.getState().error, /stalled/);
  audio.play = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
  assert.equal((await player.play()).status, 'needs-gesture');
  t.mock.timers.tick(30000);
  assert.equal(player.getState().state, PLAYER_STATES.NEEDS_USER_GESTURE);
});

test('resume: ignore a queued old pause but respect a new native interruption', async t => {
  const { player, audio } = await pausedPlayer(t);
  const result = player.play();
  audio.paused = true;
  audio.dispatchEvent(new Event('pause'));
  await Promise.resolve();
  assert.equal(player.getState().state, PLAYER_STATES.RESUMING);
  audio.paused = false;
  audio.dispatchEvent(new Event('play'));
  audio.paused = true;
  audio.dispatchEvent(new Event('pause'));
  assert.equal((await result).status, 'paused');
  t.mock.timers.tick(30000);
  assert.equal(audio.attempts, 1);
  assert.equal(player.getState().state, PLAYER_STATES.PAUSED);
});

test('media-cache: computeCachedBytes handles partial last slice, out-of-order, and duplicate indexes', () => {
  // 2500 bytes with 1000-byte slices => slices: [0: 1000, 1: 1000, 2: 500]
  assert.equal(computeCachedBytes([], 2500, 1000), 0);
  assert.equal(computeCachedBytes([2], 2500, 1000), 500);
  assert.equal(computeCachedBytes([2, 0, 2, 99, -1], 2500, 1000), 1500);
  assert.equal(computeCachedBytes([0, 1, 2], 2500, 1000), 2500);
  assert.equal(computeCachedBytes([0], null, 1000), 0);
});

test('media-cache: prefetchTrack emits live byte progress during slice 0 and skips cached slices', async () => {
  const sliceSize = 160 * 1024;
  const totalBytes = 400 * 1024;
  const source = makePatternBytes(totalBytes);
  const cache = createMockCache();
  const calls = [];

  const fetchFn = async (_url, init = {}) => {
    const range = new Headers(init.headers).get('range');
    calls.push(range);
    const parsed = parseRangeHeader(range, totalBytes);
    const start = parsed.start;
    const end = parsed.end;
    const mid = start + Math.min(64 * 1024, Math.floor((end - start + 1) / 2));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(source.subarray(start, mid).slice());
        controller.enqueue(source.subarray(mid, end + 1).slice());
        controller.close();
      },
    });
    return new Response(stream, {
      status: 206,
      headers: {
        'content-type': 'audio/mp4',
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/${totalBytes}`,
      },
    });
  };

  const engine = createSliceEngine({ openCache: async () => cache, fetchFn, sliceSize });
  const events = [];
  const res = await engine.prefetchTrack({
    libraryId: 'libP',
    mediaId: 'mP',
    onProgress: (p) => events.push({ ...p }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.state, DOWNLOAD_STATES.COMPLETE);
  assert.equal(res.bytesDone, totalBytes);
  assert.equal(res.totalBytes, totalBytes);
  // Should emit intermediate progress before slice 0 finishes
  const firstWithTotal = events.find((e) => e.totalBytes === totalBytes && e.bytesDone === 0);
  const midSlice0 = events.find((e) => e.cachedSlices === 0 && e.bytesDone > 0 && e.bytesDone < sliceSize);
  assert.ok(firstWithTotal, 'expected initial progress event with totalBytes');
  assert.ok(midSlice0, 'expected in-slice byte progress during slice 0');
  assert.equal(events[events.length - 1].bytesDone, totalBytes);
  assert.equal(events[events.length - 1].state, DOWNLOAD_STATES.COMPLETE);

  // Partial resume: delete slice 1 only and re-prefetch => should only fetch slice 1
  calls.length = 0;
  await cache.delete(sliceCacheKey('libP', 'mP', 1));
  const beforeResume = await engine.getCachedSliceIndexes('libP', 'mP');
  assert.equal(beforeResume.bytesDone, 240 * 1024);
  const resumeEvents = [];
  const resumed = await engine.prefetchTrack({
    libraryId: 'libP',
    mediaId: 'mP',
    onProgress: (p) => resumeEvents.push({ ...p }),
  });
  assert.equal(resumed.ok, true);
  assert.deepEqual(calls, [`bytes=${sliceSize}-${sliceSize * 2 - 1}`]);
  assert.equal(resumeEvents[0].bytesDone, 240 * 1024);
  assert.equal(resumeEvents[resumeEvents.length - 1].bytesDone, totalBytes);
});

test('download-manager: preserves totalBytes hint and updates live progress safely', async () => {
  let resolveDownload;
  const manager = createDownloadManager({
    concurrency: 1,
    downloadFn: () =>
      new Promise((resolve) => {
        resolveDownload = resolve;
      }),
  });

  manager.downloadTrack({ libraryId: 'lib1', mediaId: 't1', totalBytes: 4096 });
  manager.downloadTrack({ libraryId: 'lib1', mediaId: 't2', totalBytes: 4096 });
  await Promise.resolve();
  assert.equal(manager.getStatus('lib1', 't1').active, true);
  assert.equal(manager.getStatus('lib1', 't1').totalBytes, 4096);
  assert.equal(manager.getStatus('lib1', 't2').queued, true);

  // Progress message reporting COMPLETE while queued must keep queued=true and state=PARTIAL
  manager.updateProgress('lib1', 't2', {
    cachedSlices: 4,
    totalSlices: 4,
    bytesDone: 4096,
    totalBytes: 4096,
    state: DOWNLOAD_STATES.COMPLETE,
  });
  assert.equal(manager.getStatus('lib1', 't2').queued, true);
  assert.equal(manager.getStatus('lib1', 't2').state, DOWNLOAD_STATES.PARTIAL);

  manager.cancel('lib1', 't2');

  manager.updateProgress('lib1', 't1', {
    cachedSlices: 1,
    totalSlices: 4,
    bytesDone: 1024,
    totalBytes: 4096,
    state: DOWNLOAD_STATES.PARTIAL,
  });
  assert.equal(manager.getStatus('lib1', 't1').active, true);
  assert.equal(manager.getStatus('lib1', 't1').bytesDone, 1024);

  // Progress message reporting COMPLETE before RPC resolves must keep active=true and state=PARTIAL
  manager.updateProgress('lib1', 't1', {
    cachedSlices: 4,
    totalSlices: 4,
    bytesDone: 4096,
    totalBytes: 4096,
    state: DOWNLOAD_STATES.COMPLETE,
  });
  assert.equal(manager.getStatus('lib1', 't1').active, true);
  assert.equal(manager.getStatus('lib1', 't1').state, DOWNLOAD_STATES.PARTIAL);

  resolveDownload({ ok: true, state: DOWNLOAD_STATES.COMPLETE, cachedSlices: [0, 1, 2, 3], totalSlices: 4, totalBytes: 4096 });
  await manager.waitForIdle();
  assert.equal(manager.getStatus('lib1', 't1').active, false);
  assert.equal(manager.getStatus('lib1', 't1').state, DOWNLOAD_STATES.COMPLETE);
  assert.equal(manager.getStatus('lib1', 't1').bytesDone, 4096);
});

test('media inventory enumerates once and individual downloads avoid library scans', async () => {
  const cache = createMockCache();
  let scans = 0;
  const keys = cache.keys;
  cache.keys = () => { scans++; return keys(); };
  const { fetchFn } = makeUpstreamFetch(makePatternBytes(2500));
  const engine = createSliceEngine({ openCache: async () => cache, fetchFn, sliceSize: 1000 });
  for (const mediaId of ['full', 'partial', 'empty']) {
    await engine.prefetchTrack({ libraryId: 'A', mediaId });
  }
  await cache.delete('/A/partial/part-1');
  for (let i = 0; i < 3; i++) await cache.delete('/A/empty/part-' + i);
  await cache.put('/A/orphan/part-2', new Response('orphan'));
  await cache.put('/B/other/part-0', new Response('other'));
  const status = await engine.getCachedSliceIndexes('A', 'partial');
  assert.deepEqual(status.cachedSlices, [0, 2]);
  assert.equal(scans, 0);
  const all = await engine.listCachedMedia('A');
  assert.equal(scans, 1);
  assert.deepEqual(all.partial, status);
  assert.equal(all.partial.bytesDone, 1500);
  assert.equal(all.full.state, DOWNLOAD_STATES.COMPLETE);
  assert.equal(all.empty.state, DOWNLOAD_STATES.ABSENT);
  assert.deepEqual(all.orphan.cachedSlices, [2]);
  assert.equal(all.other, undefined);
});

test('bulk downloads deduplicate, allow requeue after cancellation and retain FIFO order', async () => {
  const order = [];
  const manager = createDownloadManager({
    concurrency: 1,
    downloadFn: async ({ mediaId }) => {
      order.push(mediaId);
      return { ok: true };
    },
  });
  const items = ['a', 'b', 'c', 'b'].map(mediaId => ({ mediaId, libraryId: 'lib' }));
  assert.equal(manager.downloadAll(items).added, 3);
  assert.equal(manager.cancel('lib', 'b'), true);
  assert.equal(manager.downloadAll(items).added, 1);
  await manager.waitForIdle();
  assert.deepEqual(order, ['a', 'c', 'b']);
});

test('player shares read-only play order between ticks and replaces it on shuffle', async () => {
  const tracks = [{ id: 'a' }, { id: 'b' }];
  const player = createPlayerEngine({ getLibraryTracks: () => tracks });
  await player.playTrack('a', { queueTracks: tracks });
  const before = player.getState();
  player.setTime(2);
  const after = player.getState();
  assert.equal(before.queue, after.queue);
  assert.equal(before.originalQueue, after.originalQueue);
  assert.throws(() => after.queue.pop(), TypeError);
  player.toggleShuffle();
  assert.notEqual(player.getState().queue, before.queue);
  assert.deepEqual(before.queue, ['a', 'b']);
});
