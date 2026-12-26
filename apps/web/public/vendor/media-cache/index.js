/**
 * @localify/media-cache
 * Production HTTP Range & 1 MiB Cache Storage slice engine for Localify.
 *
 * Key properties:
 * - Strictly separate cache namespaces: `localify-media-v1` (immutable 200 OK slices),
 *   `localify-artwork-v1` (cover art), `localify-shell-v1` (app shell).
 * - Slice keys: `/{libraryId}/{mediaId}/part-{n}` (metadata at `/{libraryId}/{mediaId}/meta.json`).
 * - Progressive tee streaming on cold first slice so `<audio>` receives bytes near TTFB
 *   instead of waiting for a full 1 MiB download, with automatic buffered fallback.
 * - RFC 9110 200 / 206 / 416 / HEAD responses, request coalescing, abort safety,
 *   offline-only mode (503), and 200-OK full-file splitting fallback.
 */

import { createDownloadManager, DOWNLOAD_STATES } from './download-manager.js';

export { createDownloadManager, DOWNLOAD_STATES };

export const SLICE_SIZE = 1024 * 1024; // 1 MiB
export const MEDIA_CACHE_NAME = 'localify-media-v1';
export const ARTWORK_CACHE_NAME = 'localify-artwork-v1';
export const SHELL_CACHE_NAME = 'localify-shell-v1';
export const VIRTUAL_MEDIA_PREFIX = '/local-media/';

/**
 * Parses `/local-media/{libraryId}/{mediaId}.{ext}`.
 * @param {string} pathname
 * @returns {{ libraryId: string, mediaId: string, ext: string } | null}
 */
export function parseVirtualMediaPath(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith(VIRTUAL_MEDIA_PREFIX)) return null;
  const rest = pathname.slice(VIRTUAL_MEDIA_PREFIX.length);
  const match = rest.match(/^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\.([a-zA-Z0-9]+)$/);
  if (!match) return null;
  return { libraryId: match[1], mediaId: match[2], ext: match[3].toLowerCase() };
}

/**
 * Builds the canonical virtual media URL served by the Service Worker.
 */
export function buildVirtualMediaUrl(libraryId, mediaId, ext = 'm4a') {
  return `${VIRTUAL_MEDIA_PREFIX}${encodeURIComponent(libraryId)}/${encodeURIComponent(mediaId)}.${ext}`;
}

/**
 * Parses a single HTTP byte-range header per RFC 9110 §14.2.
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
  if (spec.includes(',')) {
    return { kind: 'full' };
  }
  if (totalBytes === 0) {
    return { kind: 'unsatisfiable' };
  }

  const m = spec.match(/^(\d*)-(\d*)$/);
  if (!m || (m[1] === '' && m[2] === '')) {
    return { kind: 'unsatisfiable' };
  }
  const [, startStr, endStr] = m;

  if (startStr === '') {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return { kind: 'unsatisfiable' };
    }
    return { kind: 'partial', start: Math.max(0, totalBytes - suffix), end: totalBytes - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalBytes) {
    return { kind: 'unsatisfiable' };
  }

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
 */
export function parseUpstreamTotalBytes(response) {
  const cr = response.headers.get('content-range');
  if (cr) {
    const match = cr.match(/^bytes\s+(?:\d+-\d+|\*)\/(\d+)$/i);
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

function parseContentRangeStart(response) {
  const cr = response.headers.get('content-range');
  if (!cr) return null;
  const match = cr.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!match) return null;
  return {
    start: Number.parseInt(match[1], 10),
    end: Number.parseInt(match[2], 10),
    total: Number.parseInt(match[3], 10),
  };
}

export function getSliceSpan(start, end, sliceSize = SLICE_SIZE) {
  return {
    firstSlice: Math.floor(start / sliceSize),
    lastSlice: Math.floor(end / sliceSize),
  };
}

export function getSliceCount(totalBytes, sliceSize = SLICE_SIZE) {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  return Math.ceil(totalBytes / sliceSize);
}

export function getSliceBounds(sliceIndex, totalBytes, sliceSize = SLICE_SIZE) {
  const start = sliceIndex * sliceSize;
  const end = Math.min(totalBytes - 1, start + sliceSize - 1);
  return { start, end, length: end - start + 1 };
}

/**
 * Computes exact cached byte count from cached slice indexes (handles last partial
 * slice and out-of-order cached slices accurately).
 */
export function computeCachedBytes(cachedSlices, totalBytes, sliceSize = SLICE_SIZE) {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Array.isArray(cachedSlices)) return 0;
  const totalSlices = getSliceCount(totalBytes, sliceSize);
  const seen = new Set();
  let bytes = 0;
  for (const idx of cachedSlices) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= totalSlices || seen.has(idx)) continue;
    seen.add(idx);
    bytes += getSliceBounds(idx, totalBytes, sliceSize).length;
  }
  return Math.min(totalBytes, bytes);
}

/**
 * Immutable slice Cache Storage key: `/{libraryId}/{mediaId}/part-{n}`
 */
export function sliceCacheKey(libraryId, mediaId, sliceIndex) {
  return `/${encodeURIComponent(libraryId)}/${encodeURIComponent(mediaId)}/part-${sliceIndex}`;
}

export function metaCacheKey(libraryId, mediaId) {
  return `/${encodeURIComponent(libraryId)}/${encodeURIComponent(mediaId)}/meta.json`;
}

function concatChunks(chunks, totalLen) {
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Assembles a Blob from fully cached slices (useful as a fallback when a browser
 * has Service Worker Range quirks). Returns null if any slice is missing.
 */
export async function assembleBlobFromCache({ openCache, libraryId, mediaId, sliceSize = SLICE_SIZE }) {
  const cache = await openCache();
  const metaRes = await cache.match(metaCacheKey(libraryId, mediaId));
  if (!metaRes) return null;
  let meta;
  try {
    meta = await metaRes.json();
  } catch {
    return null;
  }
  const activeSliceSize = meta.sliceSize || sliceSize;
  const totalSlices = getSliceCount(meta.totalBytes, activeSliceSize);
  if (totalSlices <= 0) return null;

  const parts = [];
  for (let i = 0; i < totalSlices; i += 1) {
    const res = await cache.match(sliceCacheKey(libraryId, mediaId, i));
    if (!res) return null;
    parts.push(await res.arrayBuffer());
  }
  return {
    blobParts: parts,
    contentType: meta.contentType || 'audio/mp4',
    totalBytes: meta.totalBytes,
  };
}

/**
 * Helper to create a browser Blob URL for a fully cached track and return `{ url, revoke }`.
 */
export async function createCachedBlobUrl({ openCache, libraryId, mediaId, sliceSize = SLICE_SIZE }) {
  const data = await assembleBlobFromCache({ openCache, libraryId, mediaId, sliceSize });
  if (!data) return null;
  const blob = new Blob(data.blobParts, { type: data.contentType });
  const url = URL.createObjectURL(blob);
  return {
    url,
    totalBytes: data.totalBytes,
    contentType: data.contentType,
    revoke() {
      URL.revokeObjectURL(url);
    },
  };
}

/**
 * Creates a production Range-capable Cache Storage slice engine.
 */
export function createSliceEngine({
  openCache,
  fetchFn = (...args) => fetch(...args),
  sliceSize = SLICE_SIZE,
  resolveUpstreamUrl = (mediaId) => `/api/v1/media/${encodeURIComponent(mediaId)}`,
  enableStreamingTee = true,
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
    teeStreams: 0,
    teeFallbacks: 0,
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
        teeStreams: 0,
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

  async function putSlice(cache, key, bytes) {
    await cache.put(
      key,
      new Response(bytes, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.byteLength),
        },
      }),
    );
  }

  function describeSlices(libraryId, mediaId, meta, indexes) {
    indexes.sort((a, b) => a - b);
    const effectiveSliceSize = meta?.sliceSize || sliceSize;
    const totalSlices = meta ? getSliceCount(meta.totalBytes, effectiveSliceSize) : null;
    const totalBytes = meta?.totalBytes ?? null;
    const bytesDone = totalBytes !== null ? computeCachedBytes(indexes, totalBytes, effectiveSliceSize) : 0;
    const state =
      indexes.length === 0
        ? DOWNLOAD_STATES.ABSENT
        : totalSlices !== null && indexes.length >= totalSlices
          ? DOWNLOAD_STATES.COMPLETE
          : DOWNLOAD_STATES.PARTIAL;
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
      totalBytes,
      bytesDone,
      state,
    };
  }

  // Enumerate once per inventory, irrespective of the number of songs.
  async function groupSliceKeys(cache, libraryId) {
    const prefix = `/${encodeURIComponent(libraryId)}/`;
    const groups = new Map();
    for (const req of await cache.keys()) {
      const path = new URL(req.url, 'https://local.invalid').pathname;
      if (!path.startsWith(prefix)) continue;
      const match = /^([^/]+)\/(?:meta\.json|part-(\d+))$/.exec(path.slice(prefix.length));
      if (!match) continue;
      const mediaId = decodeURIComponent(match[1]);
      if (!groups.has(mediaId)) groups.set(mediaId, []);
      if (match[2] !== undefined) groups.get(mediaId).push(Number(match[2]));
    }
    return groups;
  }

  async function trackStatus(cache, libraryId, mediaId, meta) {
    const count = meta && getSliceCount(meta.totalBytes, meta.sliceSize || sliceSize);
    // Probe only this song's keys, without reading their audio bodies. Bound
    // fan-out for unusually large files and retain orphan-slice reporting.
    if (!count || count > 64) {
      const groups = await groupSliceKeys(cache, libraryId);
      return describeSlices(libraryId, mediaId, meta, groups.get(mediaId) || []);
    }
    const hits = await Promise.all(Array.from({ length: count }, async (_, i) =>
      (await cache.match(sliceCacheKey(libraryId, mediaId, i))) ? i : null));
    return describeSlices(libraryId, mediaId, meta, hits.filter(i => i !== null));
  }

  async function getCachedSliceIndexes(libraryId, mediaId) {
    const cache = await openCache();
    return trackStatus(cache, libraryId, mediaId, await readMeta(cache, libraryId, mediaId));
  }

  async function listCachedMedia(libraryId) {
    const cache = await openCache();
    const groups = await groupSliceKeys(cache, libraryId);
    const entries = [...groups];
    const out = {};
    // Bound outstanding Cache Storage reads even with thousands of songs.
    for (let i = 0; i < entries.length; i += 12) {
      await Promise.all(entries.slice(i, i + 12).map(async ([mediaId, indexes]) => {
        const meta = await readMeta(cache, libraryId, mediaId);
        out[mediaId] = describeSlices(libraryId, mediaId, meta, indexes);
      }));
    }
    return out;
  }

  /**
   * Handles a `200 OK` full-file upstream response by splitting it into immutable 1 MiB slices.
   */
  async function storeFullResponseAsSlices({
    cache,
    libraryId,
    mediaId,
    upstreamUrl,
    contentType,
    activeSliceSize,
    detectedTotal,
    fullBuf,
    sliceIndex,
  }) {
    const effectiveTotal = detectedTotal ?? fullBuf.byteLength;
    const totalSliceCount = getSliceCount(effectiveTotal, activeSliceSize);
    for (let i = 0; i < totalSliceCount; i += 1) {
      const b = getSliceBounds(i, effectiveTotal, activeSliceSize);
      const part = fullBuf.subarray(b.start, b.end + 1);
      await putSlice(cache, sliceCacheKey(libraryId, mediaId, i), part);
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
    return fullBuf.subarray(own.start, own.end + 1);
  }

  /**
   * Buffered single-slice loader with Cache Storage hit check and request coalescing.
   */
  async function loadSlice({
    cache,
    libraryId,
    mediaId,
    sliceIndex,
    upstreamUrl,
    totalBytes,
    knownSliceSize,
    signal,
    onChunk,
  }) {
    const key = sliceCacheKey(libraryId, mediaId, sliceIndex);
    const ms = mediaStats(mediaId);

    const cached = await cache.match(key);
    if (cached) {
      const buf = new Uint8Array(await cached.arrayBuffer());
      stats.cacheHitSlices += 1;
      ms.cacheHitSlices += 1;
      emit('slice-hit', { mediaId, sliceIndex, bytes: buf.byteLength });
      return buf;
    }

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
        signal,
      });

      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        const err = new Error(`Upstream HTTP ${upstreamRes.status} for ${mediaId} slice ${sliceIndex}`);
        err.status = upstreamRes.status;
        err.totalBytes = parseUpstreamTotalBytes(upstreamRes);
        throw err;
      }

      const detectedTotal = parseUpstreamTotalBytes(upstreamRes);
      const contentType = upstreamRes.headers.get('content-type') || 'audio/mp4';
      let fullBuf;
      if (onChunk && upstreamRes.body && typeof upstreamRes.body.getReader === 'function') {
        const isFullResponse = upstreamRes.status === 200;
        const reader = upstreamRes.body.getReader();
        const chunks = [];
        let totalRead = 0;
        try {
          onChunk(0, detectedTotal, isFullResponse);
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const copy = new Uint8Array(value.byteLength);
              copy.set(value);
              chunks.push(copy);
              totalRead += copy.byteLength;
              onChunk(totalRead, detectedTotal, isFullResponse);
            }
          }
        } catch (err) {
          reader.cancel().catch(() => {});
          throw err;
        }
        fullBuf = concatChunks(chunks, totalRead);
      } else {
        fullBuf = new Uint8Array(await upstreamRes.arrayBuffer());
      }
      stats.upstreamBytes += fullBuf.byteLength;
      ms.upstreamBytes += fullBuf.byteLength;

      let sliceBytes = fullBuf;
      if (upstreamRes.status === 200 && fullBuf.byteLength > activeSliceSize) {
        sliceBytes = await storeFullResponseAsSlices({
          cache,
          libraryId,
          mediaId,
          upstreamUrl,
          contentType,
          activeSliceSize,
          detectedTotal,
          fullBuf,
          sliceIndex,
        });
      } else {
        await putSlice(cache, key, sliceBytes);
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
   * Attempts to open an uncached slice using Web Streams `.tee()` so bytes flow to
   * `<audio>` as they arrive from upstream while the full 1 MiB slice is cached in parallel.
   * Returns either:
   *  - `{ mode: 'tee', clientStream, totalBytes, contentType, sliceStart }`
   *  - `{ mode: 'buffered', sliceBytes, totalBytes, contentType }`
   */
  async function fetchFirstSliceProgressive({
    cache,
    libraryId,
    mediaId,
    sliceIndex,
    upstreamUrl,
    totalBytes,
    knownSliceSize,
  }) {
    const key = sliceCacheKey(libraryId, mediaId, sliceIndex);
    const ms = mediaStats(mediaId);

    const cached = await cache.match(key);
    if (cached) {
      const buf = new Uint8Array(await cached.arrayBuffer());
      stats.cacheHitSlices += 1;
      ms.cacheHitSlices += 1;
      emit('slice-hit', { mediaId, sliceIndex, bytes: buf.byteLength });
      return { mode: 'buffered', sliceBytes: buf, totalBytes, contentType: null };
    }

    const existing = inFlightSlices.get(key);
    if (existing) {
      stats.coalescedRequests += 1;
      ms.coalescedRequests += 1;
      emit('slice-coalesced', { mediaId, sliceIndex });
      const buf = await existing;
      return { mode: 'buffered', sliceBytes: buf, totalBytes, contentType: null };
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

    // Register in-flight promise synchronously BEFORE awaiting fetchFn so concurrent
    // callers arriving during TTFB coalesce onto the single upstream request.
    let resolveInFlight;
    let rejectInFlight;
    const inFlightPromise = new Promise((resolve, reject) => {
      resolveInFlight = resolve;
      rejectInFlight = reject;
    });
    inFlightPromise.catch(() => {});
    inFlightSlices.set(key, inFlightPromise);

    let cleanupDeferred = true;
    try {
      stats.cacheMissSlices += 1;
      ms.cacheMissSlices += 1;
      stats.upstreamRequests += 1;
      ms.upstreamRequests += 1;
      emit('upstream-fetch', { mediaId, sliceIndex, range: `bytes=${rangeStart}-${rangeEnd}`, progressive: true });

      const upstreamRes = await fetchFn(upstreamUrl, {
        method: 'GET',
        headers: { range: `bytes=${rangeStart}-${rangeEnd}` },
        credentials: 'same-origin',
      });

      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        const err = new Error(`Upstream HTTP ${upstreamRes.status} for ${mediaId} slice ${sliceIndex}`);
        err.status = upstreamRes.status;
        err.totalBytes = parseUpstreamTotalBytes(upstreamRes);
        throw err;
      }

      const detectedTotal = parseUpstreamTotalBytes(upstreamRes);
      const effectiveTotal = totalBytes ?? detectedTotal;
      const contentType = upstreamRes.headers.get('content-type') || 'audio/mp4';
      const crInfo = parseContentRangeStart(upstreamRes);

      // Check if tee streaming is eligible & supported
      const canTee =
        enableStreamingTee &&
        upstreamRes.status === 206 &&
        effectiveTotal !== null &&
        crInfo !== null &&
        crInfo.start === rangeStart &&
        upstreamRes.body &&
        typeof upstreamRes.body.tee === 'function';

      if (canTee) {
        let clientBranch;
        let cacheBranch;
        try {
          [clientBranch, cacheBranch] = upstreamRes.body.tee();
        } catch {
          stats.teeFallbacks += 1;
          clientBranch = null;
          cacheBranch = null;
        }

        if (clientBranch && cacheBranch) {
          stats.teeStreams += 1;
          ms.teeStreams += 1;

          if (totalBytes === null || totalBytes === undefined) {
            await writeMeta(cache, {
              libraryId,
              mediaId,
              totalBytes: effectiveTotal,
              contentType,
              sliceSize: activeSliceSize,
              upstreamUrl,
            });
          }

          const expectedSliceLen = Math.min(effectiveTotal - rangeStart, crInfo.end - crInfo.start + 1);
          cleanupDeferred = false; // background cache reader now owns cleanup

          (async () => {
            const reader = cacheBranch.getReader();
            const chunks = [];
            let totalRead = 0;
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                  const copy = new Uint8Array(value.byteLength);
                  copy.set(value);
                  chunks.push(copy);
                  totalRead += copy.byteLength;
                }
              }
              const fullSlice = concatChunks(chunks, totalRead);
              stats.upstreamBytes += fullSlice.byteLength;
              ms.upstreamBytes += fullSlice.byteLength;
              // Only cache complete slices to avoid poisoning Cache Storage with truncated bytes
              if (fullSlice.byteLength === expectedSliceLen) {
                await putSlice(cache, key, fullSlice);
                emit('slice-cached', { mediaId, sliceIndex, bytes: fullSlice.byteLength, status: 206, teed: true });
              } else {
                emit('slice-cache-skip-truncated', {
                  mediaId,
                  sliceIndex,
                  got: fullSlice.byteLength,
                  expected: expectedSliceLen,
                });
              }
              resolveInFlight(fullSlice);
            } catch (err) {
              emit('slice-cache-error', { mediaId, sliceIndex, message: err?.message || String(err) });
              rejectInFlight(err);
            } finally {
              inFlightSlices.delete(key);
            }
          })();

          return {
            mode: 'tee',
            clientStream: clientBranch,
            sliceStart: rangeStart,
            sliceEnd: rangeStart + expectedSliceLen - 1,
            totalBytes: effectiveTotal,
            contentType,
          };
        }
      }

      // Buffered fallback (also handles 200 OK full-file responses cleanly)
      const fullBuf = new Uint8Array(await upstreamRes.arrayBuffer());
      stats.upstreamBytes += fullBuf.byteLength;
      ms.upstreamBytes += fullBuf.byteLength;
      let sliceBytes = fullBuf;
      if (upstreamRes.status === 200 && fullBuf.byteLength > activeSliceSize) {
        sliceBytes = await storeFullResponseAsSlices({
          cache,
          libraryId,
          mediaId,
          upstreamUrl,
          contentType,
          activeSliceSize,
          detectedTotal,
          fullBuf,
          sliceIndex,
        });
      } else {
        await putSlice(cache, key, sliceBytes);
        if (effectiveTotal !== null && (totalBytes === null || totalBytes === undefined)) {
          await writeMeta(cache, {
            libraryId,
            mediaId,
            totalBytes: effectiveTotal,
            contentType,
            sliceSize: activeSliceSize,
            upstreamUrl,
          });
        }
      }
      emit('slice-cached', { mediaId, sliceIndex, bytes: sliceBytes.byteLength, status: upstreamRes.status });
      resolveInFlight(sliceBytes);
      return {
        mode: 'buffered',
        sliceBytes,
        totalBytes: effectiveTotal,
        contentType,
      };
    } catch (err) {
      rejectInFlight(err);
      throw err;
    } finally {
      if (cleanupDeferred) {
        inFlightSlices.delete(key);
      }
    }
  }

  function buildErrorResponse(err, mediaId, sliceIndex = undefined) {
    if (err?.code === 'OFFLINE_SLICE_MISS') {
      stats.responses503 += 1;
      emit('offline-miss', { mediaId, sliceIndex });
      return new Response(
        JSON.stringify({ error: 'OFFLINE_NOT_CACHED', mediaId, ...(sliceIndex !== undefined ? { sliceIndex } : {}) }),
        { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
      );
    }
    return new Response(JSON.stringify({ error: err?.message || 'UPSTREAM_ERROR' }), {
      status: err?.status === 404 ? 404 : 502,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }

  function build416Response(mediaId, rangeHeader, totalBytes) {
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

  /**
   * Handles GET / HEAD for `/local-media/{libraryId}/{mediaId}.{ext}`.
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

    // ── Cold start (meta unknown yet) ─────────────────────────────────────────
    if (!meta) {
      if (method === 'HEAD') {
        try {
          await loadSlice({
            cache,
            libraryId,
            mediaId,
            sliceIndex: 0,
            upstreamUrl,
            totalBytes: null,
            knownSliceSize: activeSliceSize,
          });
          meta = await readMeta(cache, libraryId, mediaId);
        } catch (err) {
          return buildErrorResponse(err, mediaId, 0);
        }
        if (!meta) {
          return new Response(JSON.stringify({ error: 'MISSING_TOTAL_BYTES' }), {
            status: 502,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          });
        }
      } else {
        // Determine initial slice to fetch (cold start typically requests slice 0)
        const requestedInitialSlice = (() => {
          const m = rangeHeader?.trim().match(/^bytes\s*=\s*(\d+)-/i);
          if (!m) return 0;
          return Math.floor(Number.parseInt(m[1], 10) / activeSliceSize);
        })();

        let first;
        try {
          first = await fetchFirstSliceProgressive({
            cache,
            libraryId,
            mediaId,
            sliceIndex: requestedInitialSlice,
            upstreamUrl,
            totalBytes: null,
            knownSliceSize: activeSliceSize,
          });
        } catch (err) {
          if (err?.status === 416 && Number.isInteger(err.totalBytes)) {
            return build416Response(mediaId, rangeHeader, err.totalBytes);
          }
          return buildErrorResponse(err, mediaId, requestedInitialSlice);
        }

        meta = await readMeta(cache, libraryId, mediaId);
        const totalBytes = meta?.totalBytes ?? first.totalBytes;
        const contentType = meta?.contentType || first.contentType || 'audio/mp4';
        if (totalBytes === null || totalBytes === undefined) {
          return new Response(JSON.stringify({ error: 'MISSING_TOTAL_BYTES' }), {
            status: 502,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          });
        }

        const parsedRange = parseRangeHeader(rangeHeader, totalBytes);
        if (parsedRange.kind === 'unsatisfiable') {
          if (first.mode === 'tee') first.clientStream.cancel().catch(() => {});
          return build416Response(mediaId, rangeHeader, totalBytes);
        }

        const isPartial = parsedRange.kind === 'partial';
        const start = isPartial ? parsedRange.start : 0;
        const end = isPartial ? parsedRange.end : totalBytes - 1;
        const { firstSlice, lastSlice } = getSliceSpan(start, end, activeSliceSize);

        // If tee is active and matches the first requested slice, stream immediately!
        if (first.mode === 'tee' && firstSlice === requestedInitialSlice) {
          return buildTeeResponse({
            mediaId,
            libraryId,
            upstreamUrl: meta?.upstreamUrl || upstreamUrl,
            cache,
            totalBytes,
            contentType,
            activeSliceSize,
            isPartial,
            start,
            end,
            firstSlice,
            lastSlice,
            firstClientStream: first.clientStream,
            firstSliceStart: first.sliceStart,
          });
        }
        if (first.mode === 'tee') {
          first.clientStream.cancel().catch(() => {});
        }
      }
    }

    // ── Warm path (meta known) ────────────────────────────────────────────────
    const totalBytes = meta.totalBytes;
    const contentType = meta.contentType || 'audio/mp4';
    const parsedRange = parseRangeHeader(rangeHeader, totalBytes);

    if (parsedRange.kind === 'unsatisfiable') {
      return build416Response(mediaId, rangeHeader, totalBytes);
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

    // Pre-flight first slice (uses progressive tee if uncached and eligible!)
    let first;
    try {
      first = await fetchFirstSliceProgressive({
        cache,
        libraryId,
        mediaId,
        sliceIndex: firstSlice,
        upstreamUrl: meta.upstreamUrl || upstreamUrl,
        totalBytes,
        knownSliceSize: activeSliceSize,
      });
    } catch (err) {
      return buildErrorResponse(err, mediaId, firstSlice);
    }

    if (first.mode === 'tee') {
      return buildTeeResponse({
        mediaId,
        libraryId,
        upstreamUrl: meta.upstreamUrl || upstreamUrl,
        cache,
        totalBytes,
        contentType,
        activeSliceSize,
        isPartial,
        start,
        end,
        firstSlice,
        lastSlice,
        firstClientStream: first.clientStream,
        firstSliceStart: first.sliceStart,
      });
    }

    const firstSliceBytes = first.sliceBytes;

    // Fast path: single cached/buffered slice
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

    // Streaming path across multiple slices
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
            emit('stream-error', { mediaId, sliceIndex: idx, message: err?.message || String(err) });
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
   * Streams the teed first slice byte-by-byte as it arrives, then seamlessly pulls
   * subsequent slices (`firstSlice + 1 .. lastSlice`) from Cache Storage / upstream.
   */
  function buildTeeResponse({
    mediaId,
    libraryId,
    upstreamUrl,
    cache,
    totalBytes,
    contentType,
    activeSliceSize,
    isPartial,
    start,
    end,
    firstSlice,
    lastSlice,
    firstClientStream,
    firstSliceStart,
  }) {
    const ms = mediaStats(mediaId);
    const contentLength = end - start + 1;
    const headers = new Headers({
      'accept-ranges': 'bytes',
      'content-type': contentType,
      'content-length': String(contentLength),
      'cache-control': 'no-store',
      'x-localify-slice-size': String(activeSliceSize),
      'x-localify-stream': 'tee',
    });
    if (isPartial) {
      headers.set('content-range', `bytes ${start}-${end}/${totalBytes}`);
    }

    const firstTargetEnd = Math.min(end, firstSliceStart + activeSliceSize - 1, totalBytes - 1);
    const reader = firstClientStream.getReader();
    let pos = firstSliceStart;
    let firstDone = false;
    let nextSlice = firstSlice + 1;
    let cancelled = false;

    const stream = new ReadableStream({
      async pull(controller) {
        if (cancelled) return;
        try {
          // 1. Drain overlapping bytes from the teed first slice as chunks arrive
          while (!firstDone) {
            const { done, value } = await reader.read();
            if (cancelled) {
              reader.cancel().catch(() => {});
              return;
            }
            if (done) {
              firstDone = true;
              break;
            }
            if (!value || value.byteLength === 0) continue;

            const chunkStart = pos;
            const chunkEnd = pos + value.byteLength - 1;
            pos += value.byteLength;

            const overlapStart = Math.max(chunkStart, start);
            const overlapEnd = Math.min(chunkEnd, firstTargetEnd);
            if (overlapStart <= overlapEnd) {
              const slice = value.subarray(overlapStart - chunkStart, overlapEnd - chunkStart + 1);
              const copy = new Uint8Array(slice.byteLength);
              copy.set(slice);
              stats.servedBytes += copy.byteLength;
              ms.servedBytes += copy.byteLength;
              controller.enqueue(copy);
              if (pos > firstTargetEnd) {
                firstDone = true;
                reader.cancel().catch(() => {});
                if (firstSlice === lastSlice) {
                  controller.close();
                }
              }
              return;
            }
            if (pos > firstTargetEnd) {
              firstDone = true;
              reader.cancel().catch(() => {});
              break;
            }
          }

          // 2. Subsequent slices after the teed first slice
          if (nextSlice > lastSlice) {
            controller.close();
            return;
          }
          const idx = nextSlice;
          nextSlice += 1;
          const buf = await loadSlice({
            cache,
            libraryId,
            mediaId,
            sliceIndex: idx,
            upstreamUrl,
            totalBytes,
            knownSliceSize: activeSliceSize,
          });
          if (cancelled) return;
          const sliceBase = idx * activeSliceSize;
          const localStart = Math.max(0, start - sliceBase);
          const localEnd = Math.min(buf.byteLength - 1, end - sliceBase);
          const chunk = buf.subarray(localStart, localEnd + 1);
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
            reader.cancel().catch(() => {});
            emit('stream-error', { mediaId, message: err?.message || String(err) });
            controller.error(err);
          }
        }
      },
      cancel() {
        cancelled = true;
        stats.abortedStreams += 1;
        ms.abortedStreams += 1;
        reader.cancel().catch(() => {});
        emit('stream-cancelled', { mediaId, atSlice: firstDone ? nextSlice : firstSlice, teed: true });
      },
    });

    if (isPartial) stats.responses206 += 1;
    else stats.responses200 += 1;
    emit('served-tee', { mediaId, status: isPartial ? 206 : 200, start, end, firstSlice, lastSlice });
    return new Response(stream, { status: isPartial ? 206 : 200, headers });
  }

  /**
   * Prefetches slices sequentially with optional abort signal & per-slice progress callback.
   */
  async function prefetchTrack({
    libraryId,
    mediaId,
    upstreamUrl,
    maxSlices = Infinity,
    signal,
    onProgress,
  }) {
    if (offlineOnly) {
      return { ok: false, skipped: 'offline-only', mediaId, state: DOWNLOAD_STATES.PARTIAL };
    }
    if (signal?.aborted) {
      return { ok: false, aborted: true, mediaId };
    }
    const cache = await openCache();
    let meta = await readMeta(cache, libraryId, mediaId);
    const activeSliceSize = meta?.sliceSize || sliceSize;
    const targetUrl = meta?.upstreamUrl || upstreamUrl || resolveUpstreamUrl(mediaId);

    let lastEmitAt = 0;
    let lastEmitBytes = -1;
    let lastEmitTotal = null;

    function emitProgress(payload, { force = false } = {}) {
      if (!onProgress) return;
      const now = Date.now();
      const totalChanged = payload.totalBytes !== lastEmitTotal && payload.totalBytes !== null;
      const byteDelta = payload.bytesDone - lastEmitBytes;
      if (!force && !totalChanged && now - lastEmitAt < 100 && byteDelta < 64 * 1024) return;
      lastEmitAt = now;
      lastEmitBytes = payload.bytesDone;
      lastEmitTotal = payload.totalBytes;
      onProgress(payload);
    }

    let baseCached = meta
      ? await trackStatus(cache, libraryId, mediaId, meta)
      : describeSlices(libraryId, mediaId, null, []);

    const makeChunkReporter = (cachedSliceCount, cachedBytesBefore, knownTotal, sliceCount) => (received, detectedTotal, isFullResponse) => {
      const effectiveTotal = knownTotal ?? detectedTotal ?? null;
      const effectiveTotalSlices = sliceCount ?? (effectiveTotal !== null ? getSliceCount(effectiveTotal, activeSliceSize) : null);
      const rawDone = isFullResponse ? Math.max(cachedBytesBefore, received) : cachedBytesBefore + received;
      const bytesDone = effectiveTotal !== null ? Math.min(effectiveTotal, rawDone) : rawDone;
      emitProgress({
        mediaId,
        cachedSlices: cachedSliceCount,
        totalSlices: effectiveTotalSlices,
        totalBytes: effectiveTotal,
        bytesDone,
        state: DOWNLOAD_STATES.PARTIAL,
      });
    };

    // Ensure metadata + slice 0 exist first
    if (!meta || !baseCached.cachedSlices.includes(0)) {
      await loadSlice({
        cache,
        libraryId,
        mediaId,
        sliceIndex: 0,
        upstreamUrl: targetUrl,
        totalBytes: meta?.totalBytes ?? null,
        knownSliceSize: activeSliceSize,
        signal,
        onChunk: onProgress
          ? makeChunkReporter(
              baseCached.cachedSlices.length,
              baseCached.bytesDone,
              meta?.totalBytes ?? null,
              meta ? getSliceCount(meta.totalBytes, activeSliceSize) : null,
            )
          : undefined,
      });
      meta = await readMeta(cache, libraryId, mediaId);
      if (meta) baseCached = await trackStatus(cache, libraryId, mediaId, meta);
    }

    if (!meta) return { ok: false, error: 'missing-meta', mediaId, state: DOWNLOAD_STATES.FAILED };

    const totalSlices = getSliceCount(meta.totalBytes, activeSliceSize);
    const limit = Math.min(totalSlices, maxSlices);
    emitProgress(
      {
        mediaId,
        cachedSlices: baseCached.cachedSlices.length,
        totalSlices,
        totalBytes: meta.totalBytes,
        bytesDone: baseCached.bytesDone,
        state: baseCached.state,
      },
      { force: true },
    );

    if (baseCached.state === DOWNLOAD_STATES.COMPLETE || limit <= 1) return { ok: true, ...baseCached };
    const cachedSet = new Set(baseCached.cachedSlices);
    let bytesDone = baseCached.bytesDone;
    for (let i = 1; i < limit; i += 1) {
      if (offlineOnly || signal?.aborted) {
        const current = await getCachedSliceIndexes(libraryId, mediaId);
        return {
          ok: false,
          aborted: Boolean(signal?.aborted),
          skipped: offlineOnly ? 'offline-only' : undefined,
          ...current,
        };
      }
      if (cachedSet.has(i)) continue;
      await loadSlice({
        cache,
        libraryId,
        mediaId,
        sliceIndex: i,
        upstreamUrl: meta.upstreamUrl || targetUrl,
        totalBytes: meta.totalBytes,
        knownSliceSize: activeSliceSize,
        signal,
        onChunk: onProgress
          ? makeChunkReporter(cachedSet.size, bytesDone, meta.totalBytes, totalSlices)
          : undefined,
      });
      cachedSet.add(i);
      bytesDone += getSliceBounds(i, meta.totalBytes, activeSliceSize).length;
      emitProgress(
        {
          mediaId,
          cachedSlices: cachedSet.size,
          totalSlices,
          totalBytes: meta.totalBytes,
          bytesDone,
          state: cachedSet.size === totalSlices ? DOWNLOAD_STATES.COMPLETE : DOWNLOAD_STATES.PARTIAL,
        },
        { force: true },
      );
    }

    const status = await getCachedSliceIndexes(libraryId, mediaId);
    return { ok: true, ...status };
  }

  async function assembleCachedTrack(libraryId, mediaId) {
    return assembleBlobFromCache({ openCache, libraryId, mediaId, sliceSize });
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
    const keys = await cache.keys();
    let count = 0;
    for (const req of keys) {
      const p = new URL(req.url, 'https://local.invalid').pathname;
      if (p.includes(targetSegment)) {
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
    stats.teeStreams = 0;
    stats.teeFallbacks = 0;
    stats.perMedia = {};
  }

  return {
    handleMediaRequest,
    prefetchTrack,
    getCachedSliceIndexes,
    listCachedMedia,
    assembleCachedTrack,
    clearMediaCache,
    setOfflineOnly,
    getStats,
    resetStats,
  };
}
