/**
 * Pure, dependency-free HTTP Range parser & 1 MiB Cache Storage slice engine
 * used by Localify's Milestone 0 Service Worker and Node.js test suite.
 */

export const DEFAULT_SLICE_SIZE = 1024 * 1024; // 1 MiB
export const MEDIA_CACHE_NAME = 'localify-media-v0';
export const SHELL_CACHE_NAME = 'localify-shell-v0';
export const VIRTUAL_MEDIA_PREFIX = '/local-media/';

/**
 * Parses `/local-media/{libraryId}/{mediaId}.m4a` (or any audio extension).
 * @param {string} pathname
 * @returns {{ libraryId: string, mediaId: string, ext: string } | null}
 */
export function parseVirtualMediaPath(pathname) {
  if (!pathname.startsWith(VIRTUAL_MEDIA_PREFIX)) return null;
  const rest = pathname.slice(VIRTUAL_MEDIA_PREFIX.length);
  const match = rest.match(/^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\.([a-zA-Z0-9]+)$/);
  if (!match) return null;
  return { libraryId: match[1], mediaId: match[2], ext: match[3].toLowerCase() };
}

/**
 * Parses a single HTTP byte-range header per RFC 9110 §14.2.
 * Returns:
 *   - { kind: 'full' }                  when no Range header or unsupported multi-range
 *   - { kind: 'partial', start, end }   inclusive byte offsets (0 <= start <= end < totalBytes)
 *   - { kind: 'unsatisfiable' }         when Range cannot be satisfied (respond 416)
 *
 * @param {string | null | undefined} header
 * @param {number} totalBytes
 */
export function parseRangeHeader(header, totalBytes) {
  if (!header || !header.trim()) {
    return { kind: 'full' };
  }
  if (!Number.isInteger(totalBytes) || totalBytes < 0) {
    throw new TypeError(`Invalid totalBytes: ${totalBytes}`);
  }
  const trimmed = header.trim();
  const unitMatch = trimmed.match(/^bytes\s*=\s*(.+)$/i);
  if (!unitMatch) {
    return { kind: 'full' };
  }
  const spec = unitMatch[1].trim();
  // Multi-range requests fall back to full 200 per RFC 9110
  if (spec.includes(',')) {
    return { kind: 'full' };
  }
  if (totalBytes === 0) {
    return { kind: 'unsatisfiable' };
  }

  const m = spec.match(/^(\d*)-(\d*)$/);
  if (!m) {
    return { kind: 'unsatisfiable' };
  }
  const [, startStr, endStr] = m;
  if (startStr === '' && endStr === '') {
    return { kind: 'unsatisfiable' };
  }

  // Suffix range: bytes=-N
  if (startStr === '') {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return { kind: 'unsatisfiable' };
    }
    const start = Math.max(0, totalBytes - suffix);
    return { kind: 'partial', start, end: totalBytes - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalBytes) {
    return { kind: 'unsatisfiable' };
  }

  // Open-ended range: bytes=start-
  if (endStr === '') {
    return { kind: 'partial', start, end: totalBytes - 1 };
  }

  const rawEnd = Number.parseInt(endStr, 10);
  if (!Number.isFinite(rawEnd) || rawEnd < start) {
    return { kind: 'unsatisfiable' };
  }
  return { kind: 'partial', start, end: Math.min(rawEnd, totalBytes - 1) };
}

/**
 * Extracts total byte length from an upstream Response's Content-Range or Content-Length.
 * @param {Response} response
 * @returns {number | null}
 */
export function parseUpstreamTotalBytes(response) {
  const cr = response.headers.get('content-range');
  if (cr) {
    const match = cr.match(/^bytes\s+\d+-\d+\/(\d+)$/i);
    if (match) return Number.parseInt(match[1], 10);
  }
  if (response.status === 200) {
    const cl = response.headers.get('content-length');
    if (cl && /^\d+$/.test(cl.trim())) {
      return Number.parseInt(cl.trim(), 10);
    }
  }
  return null;
}

/**
 * Maps an inclusive byte range to the inclusive slice index span.
 * @param {number} start
 * @param {number} end
 * @param {number} sliceSize
 */
export function getSliceSpan(start, end, sliceSize = DEFAULT_SLICE_SIZE) {
  const firstSlice = Math.floor(start / sliceSize);
  const lastSlice = Math.floor(end / sliceSize);
  return { firstSlice, lastSlice };
}

export function getSliceCount(totalBytes, sliceSize = DEFAULT_SLICE_SIZE) {
  if (totalBytes <= 0) return 0;
  return Math.ceil(totalBytes / sliceSize);
}

export function getSliceBounds(sliceIndex, totalBytes, sliceSize = DEFAULT_SLICE_SIZE) {
  const start = sliceIndex * sliceSize;
  const end = Math.min(totalBytes - 1, start + sliceSize - 1);
  return { start, end, length: end - start + 1 };
}

export function sliceCacheKey(libraryId, mediaId, sliceIndex) {
  return `/__localify-slice__/${encodeURIComponent(libraryId)}/${encodeURIComponent(mediaId)}/part-${sliceIndex}`;
}

export function metaCacheKey(libraryId, mediaId) {
  return `/__localify-meta__/${encodeURIComponent(libraryId)}/${encodeURIComponent(mediaId)}`;
}

/**
 * Creates a Range-capable Cache Storage slice engine with:
 * - 1 MiB immutable 200 OK slice caching
 * - RFC-compliant 200 / 206 / 416 / HEAD responses
 * - Request coalescing (deduping concurrent fetches for the same missing slice)
 * - Stream cancel safety (cancelling one stream never corrupts shared slice fetches)
 * - Offline-only simulation toggle
 * - Detailed telemetry counters (cache hits/misses, upstream bytes, redundant bytes)
 */
export function createSliceEngine({
  openCache,
  fetchFn = (...args) => fetch(...args),
  sliceSize = DEFAULT_SLICE_SIZE,
  resolveUpstreamUrl = (mediaId) => `/api/v0/media/${encodeURIComponent(mediaId)}`,
  onEvent = () => {},
} = {}) {
  /** @type {Map<string, Promise<Uint8Array>>} */
  const inFlightSlices = new Map();
  let offlineOnly = false;

  const stats = {
    requests: 0,
    headRequests: 0,
    responses200: 0,
    responses206: 0,
    responses416: 0,
    responses503: 0,
    cacheHitSlices: 0,
    cacheMissSlices: 0,
    coalescedRequests: 0,
    upstreamRequests: 0,
    upstreamBytes: 0,
    servedBytes: 0,
    abortedStreams: 0,
    perMedia: {},
  };

  function mediaStats(mediaId) {
    if (!stats.perMedia[mediaId]) {
      stats.perMedia[mediaId] = {
        requests: 0,
        cacheHitSlices: 0,
        cacheMissSlices: 0,
        coalescedRequests: 0,
        upstreamRequests: 0,
        upstreamBytes: 0,
        servedBytes: 0,
        abortedStreams: 0,
        totalBytes: null,
        cachedSliceCount: 0,
        sliceCount: null,
        upstreamUrl: null,
      };
    }
    return stats.perMedia[mediaId];
  }

  function emit(type, detail) {
    try {
      onEvent({ type, ts: Date.now(), ...detail });
    } catch {
      // Telemetry listeners must never break playback
    }
  }

  async function readMeta(cache, libraryId, mediaId) {
    const res = await cache.match(metaCacheKey(libraryId, mediaId));
    if (!res) return null;
    try {
      return await res.json();
    } catch {
      return null;
    }
  }

  async function writeMeta(cache, meta) {
    const key = metaCacheKey(meta.libraryId, meta.mediaId);
    const body = JSON.stringify({ ...meta, updatedAt: Date.now() });
    await cache.put(
      key,
      new Response(body, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
      }),
    );
    const ms = mediaStats(meta.mediaId);
    ms.totalBytes = meta.totalBytes;
    ms.sliceCount = getSliceCount(meta.totalBytes, meta.sliceSize || sliceSize);
    ms.upstreamUrl = meta.upstreamUrl;
  }

  async function getCachedSliceIndexes(libraryId, mediaId) {
    const cache = await openCache();
    const meta = await readMeta(cache, libraryId, mediaId);
    const prefix = `/__localify-slice__/${encodeURIComponent(libraryId)}/${encodeURIComponent(mediaId)}/part-`;
    const keys = await cache.keys();
    const indexes = [];
    for (const req of keys) {
      const url = new URL(req.url, 'https://local.invalid');
      if (url.pathname.startsWith(prefix)) {
        const idx = Number.parseInt(url.pathname.slice(prefix.length), 10);
        if (Number.isInteger(idx) && idx >= 0) indexes.push(idx);
      }
    }
    indexes.sort((a, b) => a - b);
    const effectiveSliceSize = meta?.sliceSize || sliceSize;
    const totalSlices = meta ? getSliceCount(meta.totalBytes, effectiveSliceSize) : null;
    const state =
      indexes.length === 0
        ? 'ABSENT'
        : totalSlices !== null && indexes.length >= totalSlices
          ? 'COMPLETE'
          : 'PARTIAL';
    const ms = mediaStats(mediaId);
    ms.cachedSliceCount = indexes.length;
    if (totalSlices !== null) ms.sliceCount = totalSlices;
    if (meta?.totalBytes !== undefined) ms.totalBytes = meta.totalBytes;

    return {
      libraryId,
      mediaId,
      meta,
      sliceSize: effectiveSliceSize,
      cachedSlices: indexes,
      totalSlices,
      state,
    };
  }

  /**
   * Fetches a single slice from upstream (always stored as 200 OK in Cache Storage).
   * Coalesces concurrent requests for the exact same slice key.
   */
  async function loadSlice({ cache, libraryId, mediaId, sliceIndex, upstreamUrl, totalBytes, knownSliceSize }) {
    const key = sliceCacheKey(libraryId, mediaId, sliceIndex);
    const ms = mediaStats(mediaId);

    // 1. Check Cache Storage first
    const cached = await cache.match(key);
    if (cached) {
      const buf = new Uint8Array(await cached.arrayBuffer());
      stats.cacheHitSlices += 1;
      ms.cacheHitSlices += 1;
      emit('slice-hit', { mediaId, sliceIndex, bytes: buf.byteLength });
      return buf;
    }

    // 2. Coalesce concurrent requests for the same missing slice
    const existing = inFlightSlices.get(key);
    if (existing) {
      stats.coalescedRequests += 1;
      ms.coalescedRequests += 1;
      emit('slice-coalesced', { mediaId, sliceIndex });
      return existing;
    }

    if (offlineOnly) {
      const err = new Error(`Offline mode enabled and slice ${sliceIndex} is not cached`);
      err.code = 'OFFLINE_SLICE_MISS';
      throw err;
    }

    const activeSliceSize = knownSliceSize || sliceSize;
    const rangeStart = sliceIndex * activeSliceSize;
    const rangeEnd =
      totalBytes !== null && totalBytes !== undefined
        ? Math.min(totalBytes - 1, rangeStart + activeSliceSize - 1)
        : rangeStart + activeSliceSize - 1;

    const promise = (async () => {
      stats.cacheMissSlices += 1;
      ms.cacheMissSlices += 1;
      stats.upstreamRequests += 1;
      ms.upstreamRequests += 1;
      emit('upstream-fetch', { mediaId, sliceIndex, range: `bytes=${rangeStart}-${rangeEnd}` });

      const upstreamRes = await fetchFn(upstreamUrl, {
        method: 'GET',
        headers: { range: `bytes=${rangeStart}-${rangeEnd}` },
        credentials: 'same-origin',
      });

      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        const err = new Error(`Upstream HTTP ${upstreamRes.status} for ${mediaId} slice ${sliceIndex}`);
        err.status = upstreamRes.status;
        throw err;
      }

      const detectedTotal = parseUpstreamTotalBytes(upstreamRes);
      const contentType = upstreamRes.headers.get('content-type') || 'audio/mp4';

      const fullBuf = new Uint8Array(await upstreamRes.arrayBuffer());
      stats.upstreamBytes += fullBuf.byteLength;
      ms.upstreamBytes += fullBuf.byteLength;

      let sliceBytes = fullBuf;
      // If upstream ignored Range and returned 200 OK with the whole file, split and cache every slice
      if (upstreamRes.status === 200 && fullBuf.byteLength > activeSliceSize) {
        const effectiveTotal = detectedTotal ?? fullBuf.byteLength;
        const totalSliceCount = getSliceCount(effectiveTotal, activeSliceSize);
        for (let i = 0; i < totalSliceCount; i += 1) {
          const b = getSliceBounds(i, effectiveTotal, activeSliceSize);
          const part = fullBuf.subarray(b.start, b.end + 1);
          await cache.put(
            sliceCacheKey(libraryId, mediaId, i),
            new Response(part, {
              status: 200,
              headers: {
                'content-type': 'application/octet-stream',
                'content-length': String(part.byteLength),
              },
            }),
          );
        }
        await writeMeta(cache, {
          libraryId,
          mediaId,
          totalBytes: effectiveTotal,
          contentType,
          sliceSize: activeSliceSize,
          upstreamUrl,
        });
        const own = getSliceBounds(sliceIndex, effectiveTotal, activeSliceSize);
        sliceBytes = fullBuf.subarray(own.start, own.end + 1);
      } else {
        await cache.put(
          key,
          new Response(sliceBytes, {
            status: 200,
            headers: {
              'content-type': 'application/octet-stream',
              'content-length': String(sliceBytes.byteLength),
            },
          }),
        );
        if (detectedTotal !== null && (totalBytes === null || totalBytes === undefined)) {
          await writeMeta(cache, {
            libraryId,
            mediaId,
            totalBytes: detectedTotal,
            contentType,
            sliceSize: activeSliceSize,
            upstreamUrl,
          });
        }
      }

      ms.cachedSliceCount = (await getCachedSliceIndexes(libraryId, mediaId)).cachedSlices.length;
      emit('slice-cached', { mediaId, sliceIndex, bytes: sliceBytes.byteLength, status: upstreamRes.status });
      return sliceBytes;
    })();

    inFlightSlices.set(key, promise);
    try {
      return await promise;
    } finally {
      inFlightSlices.delete(key);
    }
  }

  /**
   * Handles GET / HEAD for `/local-media/{libraryId}/{mediaId}.m4a`.
   * @param {Request} request
   * @param {{ upstreamUrl?: string }} [options]
   */
  async function handleMediaRequest(request, options = {}) {
    const url = new URL(request.url);
    const parsed = parseVirtualMediaPath(url.pathname);
    if (!parsed) {
      return new Response('Invalid virtual media path', { status: 400 });
    }

    const { libraryId, mediaId } = parsed;
    const method = request.method.toUpperCase();
    const rangeHeader = request.headers.get('range');
    const ms = mediaStats(mediaId);
    stats.requests += 1;
    ms.requests += 1;
    if (method === 'HEAD') stats.headRequests += 1;

    const cache = await openCache();
    let meta = await readMeta(cache, libraryId, mediaId);
    const upstreamUrl =
      options.upstreamUrl || url.searchParams.get('src') || meta?.upstreamUrl || resolveUpstreamUrl(mediaId);
    const activeSliceSize = meta?.sliceSize || sliceSize;

    // Ensure metadata (especially totalBytes) is known before computing 206/416
    if (!meta) {
      const requestedInitialSlice = (() => {
        const m = rangeHeader?.trim().match(/^bytes\s*=\s*(\d+)-/i);
        if (!m) return 0;
        return Math.floor(Number.parseInt(m[1], 10) / activeSliceSize);
      })();

      try {
        await loadSlice({
          cache,
          libraryId,
          mediaId,
          sliceIndex: requestedInitialSlice,
          upstreamUrl,
          totalBytes: null,
          knownSliceSize: activeSliceSize,
        });
        meta = await readMeta(cache, libraryId, mediaId);
      } catch (err) {
        if (err.code === 'OFFLINE_SLICE_MISS') {
          stats.responses503 += 1;
          return new Response(JSON.stringify({ error: 'OFFLINE_NOT_CACHED', mediaId }), {
            status: 503,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          });
        }
        return new Response(JSON.stringify({ error: err.message || 'UPSTREAM_ERROR' }), {
          status: err.status === 404 ? 404 : 502,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        });
      }

      if (!meta) {
        return new Response(JSON.stringify({ error: 'MISSING_TOTAL_BYTES' }), {
          status: 502,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        });
      }
    }

    const totalBytes = meta.totalBytes;
    const contentType = meta.contentType || 'audio/mp4';
    const parsedRange = parseRangeHeader(rangeHeader, totalBytes);

    if (parsedRange.kind === 'unsatisfiable') {
      stats.responses416 += 1;
      emit('range-416', { mediaId, rangeHeader, totalBytes });
      return new Response(null, {
        status: 416,
        headers: {
          'accept-ranges': 'bytes',
          'content-range': `bytes */${totalBytes}`,
          'cache-control': 'no-store',
        },
      });
    }

    const isPartial = parsedRange.kind === 'partial';
    const start = isPartial ? parsedRange.start : 0;
    const end = isPartial ? parsedRange.end : totalBytes - 1;
    const contentLength = end - start + 1;

    const headers = new Headers({
      'accept-ranges': 'bytes',
      'content-type': contentType,
      'content-length': String(contentLength),
      'cache-control': 'no-store',
      'x-localify-slice-size': String(activeSliceSize),
    });
    if (isPartial) {
      headers.set('content-range', `bytes ${start}-${end}/${totalBytes}`);
    }

    if (method === 'HEAD') {
      if (isPartial) stats.responses206 += 1;
      else stats.responses200 += 1;
      return new Response(null, { status: isPartial ? 206 : 200, headers });
    }

    const { firstSlice, lastSlice } = getSliceSpan(start, end, activeSliceSize);

    // Pre-flight first slice so we can return a real HTTP 503 if offline & uncached,
    // rather than opening a 206 stream that immediately errors.
    let firstSliceBytes;
    try {
      firstSliceBytes = await loadSlice({
        cache,
        libraryId,
        mediaId,
        sliceIndex: firstSlice,
        upstreamUrl: meta.upstreamUrl || upstreamUrl,
        totalBytes,
        knownSliceSize: activeSliceSize,
      });
    } catch (err) {
      if (err.code === 'OFFLINE_SLICE_MISS') {
        stats.responses503 += 1;
        emit('offline-miss', { mediaId, sliceIndex: firstSlice, rangeHeader });
        return new Response(JSON.stringify({ error: 'OFFLINE_NOT_CACHED', mediaId, sliceIndex: firstSlice }), {
          status: 503,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        });
      }
      return new Response(JSON.stringify({ error: err.message || 'UPSTREAM_ERROR' }), {
        status: err.status === 404 ? 404 : 502,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }

    // Fast path: single-slice read (most small seeks, Safari bytes=0-1 probe, <=1 MiB chunks)
    if (firstSlice === lastSlice) {
      const sliceBase = firstSlice * activeSliceSize;
      const chunk = firstSliceBytes.subarray(start - sliceBase, end - sliceBase + 1);
      stats.servedBytes += chunk.byteLength;
      ms.servedBytes += chunk.byteLength;
      if (isPartial) stats.responses206 += 1;
      else stats.responses200 += 1;
      emit('served', { mediaId, status: isPartial ? 206 : 200, start, end, bytes: chunk.byteLength });
      return new Response(chunk, { status: isPartial ? 206 : 200, headers });
    }

    // Streaming path: multi-slice read pulled lazily on demand (backpressure & abort safe)
    let nextSlice = firstSlice;
    let cancelled = false;

    const stream = new ReadableStream({
      async pull(controller) {
        if (cancelled || nextSlice > lastSlice) {
          if (!cancelled) controller.close();
          return;
        }
        const idx = nextSlice;
        nextSlice += 1;
        try {
          const buf =
            idx === firstSlice
              ? firstSliceBytes
              : await loadSlice({
                  cache,
                  libraryId,
                  mediaId,
                  sliceIndex: idx,
                  upstreamUrl: meta.upstreamUrl || upstreamUrl,
                  totalBytes,
                  knownSliceSize: activeSliceSize,
                });
          if (cancelled) return;
          const sliceBase = idx * activeSliceSize;
          const localStart = Math.max(0, start - sliceBase);
          const localEnd = Math.min(buf.byteLength - 1, end - sliceBase);
          const chunk = buf.subarray(localStart, localEnd + 1);
          // Copy slice view so controller always owns detached memory
          const copy = new Uint8Array(chunk.byteLength);
          copy.set(chunk);
          stats.servedBytes += copy.byteLength;
          ms.servedBytes += copy.byteLength;
          controller.enqueue(copy);
          if (nextSlice > lastSlice) {
            controller.close();
          }
        } catch (err) {
          if (!cancelled) {
            emit('stream-error', { mediaId, sliceIndex: idx, message: err.message });
            controller.error(err);
          }
        }
      },
      cancel() {
        cancelled = true;
        stats.abortedStreams += 1;
        ms.abortedStreams += 1;
        emit('stream-cancelled', { mediaId, atSlice: nextSlice });
      },
    });

    if (isPartial) stats.responses206 += 1;
    else stats.responses200 += 1;
    emit('served-stream', { mediaId, status: isPartial ? 206 : 200, start, end, firstSlice, lastSlice });
    return new Response(stream, { status: isPartial ? 206 : 200, headers });
  }

  /**
   * Prefetches slices sequentially (e.g. remaining slices of active track, or slice 0 of next track).
   */
  async function prefetchTrack({ libraryId, mediaId, upstreamUrl, maxSlices = Infinity }) {
    if (offlineOnly) {
      return { ok: false, skipped: 'offline-only', mediaId };
    }
    const cache = await openCache();
    let meta = await readMeta(cache, libraryId, mediaId);
    const activeSliceSize = meta?.sliceSize || sliceSize;

    // Always ensure slice 0 (and metadata) is fetched first
    if (!meta || !(await cache.match(sliceCacheKey(libraryId, mediaId, 0)))) {
      await loadSlice({
        cache,
        libraryId,
        mediaId,
        sliceIndex: 0,
        upstreamUrl: meta?.upstreamUrl || upstreamUrl || resolveUpstreamUrl(mediaId),
        totalBytes: meta?.totalBytes ?? null,
        knownSliceSize: activeSliceSize,
      });
      meta = await readMeta(cache, libraryId, mediaId);
    }

    if (!meta) return { ok: false, error: 'missing-meta', mediaId };
    const totalSlices = getSliceCount(meta.totalBytes, activeSliceSize);
    const limit = Math.min(totalSlices, maxSlices);
    for (let i = 1; i < limit; i += 1) {
      if (offlineOnly) break;
      await loadSlice({
        cache,
        libraryId,
        mediaId,
        sliceIndex: i,
        upstreamUrl: meta.upstreamUrl || upstreamUrl || resolveUpstreamUrl(mediaId),
        totalBytes: meta.totalBytes,
        knownSliceSize: activeSliceSize,
      });
    }
    const status = await getCachedSliceIndexes(libraryId, mediaId);
    return { ok: true, ...status };
  }

  /**
   * Assembles a Blob from fully cached slices (optional fallback for browsers with SW Range quirks).
   */
  async function assembleCachedTrack(libraryId, mediaId) {
    const cache = await openCache();
    const meta = await readMeta(cache, libraryId, mediaId);
    if (!meta) return null;
    const totalSlices = getSliceCount(meta.totalBytes, meta.sliceSize || sliceSize);
    const parts = [];
    for (let i = 0; i < totalSlices; i += 1) {
      const res = await cache.match(sliceCacheKey(libraryId, mediaId, i));
      if (!res) return null;
      parts.push(await res.arrayBuffer());
    }
    return { blobParts: parts, contentType: meta.contentType || 'audio/mp4', totalBytes: meta.totalBytes };
  }

  async function clearMediaCache(mediaId = null) {
    const cache = await openCache();
    if (!mediaId) {
      const keys = await cache.keys();
      await Promise.all(keys.map((k) => cache.delete(k)));
      stats.perMedia = {};
      return { cleared: keys.length };
    }
    const targetSegment = `/${encodeURIComponent(mediaId)}/`;
    const metaSuffix = `/${encodeURIComponent(mediaId)}`;
    const keys = await cache.keys();
    let count = 0;
    for (const req of keys) {
      const p = new URL(req.url, 'https://local.invalid').pathname;
      if (p.includes(targetSegment) || p.endsWith(metaSuffix)) {
        await cache.delete(req);
        count += 1;
      }
    }
    delete stats.perMedia[mediaId];
    return { cleared: count };
  }

  function setOfflineOnly(value) {
    offlineOnly = Boolean(value);
    emit('offline-toggle', { offlineOnly });
    return offlineOnly;
  }

  function getStats() {
    return {
      offlineOnly,
      sliceSize,
      ...stats,
      redundantRatio:
        stats.upstreamBytes > 0 && stats.servedBytes > 0
          ? Math.max(0, (stats.upstreamBytes - stats.servedBytes) / stats.upstreamBytes)
          : 0,
    };
  }

  function resetStats() {
    stats.requests = 0;
    stats.headRequests = 0;
    stats.responses200 = 0;
    stats.responses206 = 0;
    stats.responses416 = 0;
    stats.responses503 = 0;
    stats.cacheHitSlices = 0;
    stats.cacheMissSlices = 0;
    stats.coalescedRequests = 0;
    stats.upstreamRequests = 0;
    stats.upstreamBytes = 0;
    stats.servedBytes = 0;
    stats.abortedStreams = 0;
    stats.perMedia = {};
  }

  return {
    handleMediaRequest,
    prefetchTrack,
    getCachedSliceIndexes,
    assembleCachedTrack,
    clearMediaCache,
    setOfflineOnly,
    getStats,
    resetStats,
  };
}
