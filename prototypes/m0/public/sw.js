import {
  DEFAULT_SLICE_SIZE,
  MEDIA_CACHE_NAME,
  SHELL_CACHE_NAME,
  VIRTUAL_MEDIA_PREFIX,
  createSliceEngine,
} from './range-core.js';

const SHELL_ASSETS = [
  '/',
  '/app.js',
  '/styles.css',
  '/range-core.js',
  '/manifest.webmanifest',
  '/icon.svg',
];

const eventBuffer = [];
const MAX_EVENTS = 120;

function pushEvent(evt) {
  eventBuffer.push(evt);
  if (eventBuffer.length > MAX_EVENTS) eventBuffer.shift();
  self.clients.matchAll({ type: 'window', includeUncontrolled: false }).then((clients) => {
    for (const client of clients) {
      client.postMessage({ type: 'M0_SW_EVENT', event: evt });
    }
  });
}

const engine = createSliceEngine({
  openCache: () => caches.open(MEDIA_CACHE_NAME),
  sliceSize: DEFAULT_SLICE_SIZE,
  resolveUpstreamUrl: (mediaId) => `/api/v0/media/${encodeURIComponent(mediaId)}`,
  onEvent: pushEvent,
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE_NAME);
      await cache.addAll(SHELL_ASSETS).catch(() => {});
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Never delete MEDIA_CACHE_NAME on SW update!
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith('localify-shell-') && k !== SHELL_CACHE_NAME)
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' && request.method !== 'HEAD') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Virtual media URLs -> synthetic HTTP 206 over 1 MiB Cache Storage slices
  if (url.pathname.startsWith(VIRTUAL_MEDIA_PREFIX)) {
    event.respondWith(engine.handleMediaRequest(request));
    return;
  }

  // App shell cache-first fallback so offline reload works
  if (SHELL_ASSETS.includes(url.pathname)) {
    event.respondWith(
      (async () => {
        try {
          const network = await fetch(request);
          if (network.ok) {
            const cache = await caches.open(SHELL_CACHE_NAME);
            cache.put(request, network.clone());
          }
          return network;
        } catch {
          const cached = await caches.match(request, { cacheName: SHELL_CACHE_NAME });
          return cached || new Response('Offline', { status: 503 });
        }
      })(),
    );
  }
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  const port = event.ports?.[0];
  const reply = (payload) => {
    if (port) port.postMessage(payload);
    else if (event.source) event.source.postMessage(payload);
  };

  event.waitUntil(
    (async () => {
      try {
        switch (msg.type) {
          case 'GET_STATS':
            reply({ ok: true, stats: engine.getStats(), events: eventBuffer.slice(-40) });
            break;
          case 'RESET_STATS':
            engine.resetStats();
            eventBuffer.length = 0;
            reply({ ok: true, stats: engine.getStats() });
            break;
          case 'SET_OFFLINE_ONLY': {
            const offlineOnly = engine.setOfflineOnly(msg.value);
            reply({ ok: true, offlineOnly });
            break;
          }
          case 'GET_TRACK_STATUS': {
            const status = await engine.getCachedSliceIndexes(msg.libraryId || 'm0', msg.mediaId);
            reply({ ok: true, status });
            break;
          }
          case 'PREFETCH_TRACK': {
            const result = await engine.prefetchTrack({
              libraryId: msg.libraryId || 'm0',
              mediaId: msg.mediaId,
              upstreamUrl: msg.upstreamUrl,
              maxSlices: msg.maxSlices ?? Infinity,
            });
            reply({ ok: true, result });
            break;
          }
          case 'CLEAR_MEDIA_CACHE': {
            const result = await engine.clearMediaCache(msg.mediaId || null);
            reply({ ok: true, result });
            break;
          }
          case 'ASSEMBLE_BLOB': {
            const data = await engine.assembleCachedTrack(msg.libraryId || 'm0', msg.mediaId);
            if (!data) {
              reply({ ok: false, error: 'Track not fully cached' });
            } else {
              const blob = new Blob(data.blobParts, { type: data.contentType });
              reply({ ok: true, blob, totalBytes: data.totalBytes });
            }
            break;
          }
          default:
            reply({ ok: false, error: `Unknown message type: ${msg.type}` });
        }
      } catch (err) {
        reply({ ok: false, error: err.message || String(err) });
      }
    })(),
  );
});
