/**
 * Localify v1 Service Worker (ES module).
 * - Serves synthetic HTTP 206 over 1 MiB immutable Cache Storage slices for `/local-media/*`.
 * - Caches authenticated cover art under `/api/v1/artwork/*` in a separate artwork cache.
 * - Strictly separates the app-shell cache from music/artwork caches so
 *   app updates never wipe downloaded songs.
 * - Does NOT precache `/index.html` (Cloudflare Static Assets 307-redirects `/index.html` -> `/`).
 */
import {
  ARTWORK_CACHE_NAME,
  MEDIA_CACHE_NAME,
  SLICE_SIZE,
  VIRTUAL_MEDIA_PREFIX,
  createSliceEngine,
} from './vendor/media-cache/index.js';

const SHELL_CACHE_NAME = 'localify-shell-v14';

const SHELL_ASSETS = [
  '/',
  '/platform/audio-resume.js',
  '/platform/media-session.js',
  '/platform/viewport.js',
  '/ui/kit/base.css',
  '/ui/kit/coast.svg',
  '/ui/kit/coast-cover.jpg',
  '/ui/kit/controls.js',
  '/ui/kit/index.js',
  '/ui/components/dialogs.js',
  '/ui/components/navigation.js',
  '/ui/features/library/library.css',
  '/ui/features/library/view.js',
  '/ui/features/player/player.css',
  '/ui/features/player/view.js',
  '/ui/features/settings/view.js',
  '/ui/features/upload/helpers.js',
  '/app.js',
  '/manifest.webmanifest',
  '/apple-touch-icon.png',
  '/icon.svg',
  '/icon-64.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable.png',
  '/vendor/media-cache/index.js',
  '/vendor/media-cache/download-manager.js',
  '/vendor/player/index.js',
  '/vendor/player/autoplay.js',
  '/vendor/player/sleep-timer.js',
  '/vendor/player/media-session.js',
  '/vendor/player/audio-resume.js',
  '/vendor/sync/index.js',
  '/vendor/sync/store.js',
  '/vendor/sync/engine.js',
];

const ARTWORK_PREFIX = '/api/v1/artwork/';
const eventBuffer = [];
const MAX_EVENTS = 120;
const activePrefetches = new Map();

function broadcast(payload) {
  self.clients
    .matchAll({ type: 'window', includeUncontrolled: false })
    .then((clients) => {
      for (const client of clients) {
        client.postMessage(payload);
      }
    })
    .catch(() => {});
}

function pushEvent(evt) {
  eventBuffer.push(evt);
  if (eventBuffer.length > MAX_EVENTS) eventBuffer.shift();
  if (evt.type === 'slice-cached') broadcast({ type: 'LOCALIFY_SW_EVENT', event: evt });
}

const engine = createSliceEngine({
  openCache: () => caches.open(MEDIA_CACHE_NAME),
  sliceSize: SLICE_SIZE,
  resolveUpstreamUrl: (mediaId) => `/api/v1/media/${encodeURIComponent(mediaId)}`,
  enableStreamingTee: true,
  onEvent: pushEvent,
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE_NAME);
      await cache.addAll(SHELL_ASSETS);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Never delete MEDIA_CACHE_NAME or ARTWORK_CACHE_NAME on SW update!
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

async function handleArtworkRequest(event) {
  const { request } = event;
  const cache = await caches.open(ARTWORK_CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const network = await fetch(request, { credentials: 'same-origin' });
    if (network.ok && network.status === 200) {
      event.waitUntil(cache.put(request, network.clone()).catch(() => {}));
    }
    return network;
  } catch {
    return new Response('Artwork unavailable offline', { status: 503 });
  }
}

async function handleShellRequest(request, pathname) {
  // The installed version is complete. A new worker replaces it atomically.
  // Keep pairing codes and other launch parameters out of Cache Storage.
  const cached = await caches.match(pathname, { cacheName: SHELL_CACHE_NAME }).catch(() => null);
  if (cached) return cached;
  try {
    const network = await fetch(request);
    if (network.status === 200) {
      await caches.open(SHELL_CACHE_NAME).then(cache => cache.put(pathname, network.clone())).catch(() => {});
    }
    return network;
  } catch {
    return new Response('Offline', { status: 503 });
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Virtual media paths -> synthetic HTTP 206 over 1 MiB Cache Storage slices
  if (url.pathname.startsWith(VIRTUAL_MEDIA_PREFIX)) {
    event.respondWith(engine.handleMediaRequest(request));
    return;
  }

  // Private cover art -> separate persistent artwork cache
  if (url.pathname.startsWith(ARTWORK_PREFIX) && method === 'GET') {
    event.respondWith(handleArtworkRequest(event));
    return;
  }

  // App shell (versioned precache first; never caches /api/v1/*)
  if (SHELL_ASSETS.includes(url.pathname) && method === 'GET') {
    event.respondWith(handleShellRequest(request, url.pathname));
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
          case 'SKIP_WAITING':
            await self.skipWaiting();
            reply({ ok: true });
            break;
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
            const status = await engine.getCachedSliceIndexes(msg.libraryId, msg.mediaId);
            reply({ ok: true, status });
            break;
          }
          case 'LIST_CACHED_MEDIA': {
            const items = await engine.listCachedMedia(msg.libraryId);
            reply({ ok: true, items });
            break;
          }
          case 'PREFETCH_TRACK': {
            const prefetchKey = `${msg.libraryId}:${msg.mediaId}`;
            const prior = activePrefetches.get(prefetchKey);
            if (prior) prior.abort();
            const controller = new AbortController();
            activePrefetches.set(prefetchKey, controller);
            try {
              const result = await engine.prefetchTrack({
                libraryId: msg.libraryId,
                mediaId: msg.mediaId,
                upstreamUrl: msg.upstreamUrl,
                maxSlices: msg.maxSlices ?? Infinity,
                signal: controller.signal,
                onProgress: (p) => {
                  if (!controller.signal.aborted) {
                    broadcast({ type: 'LOCALIFY_DOWNLOAD_PROGRESS', progress: p });
                  }
                },
              });
              reply({ ok: true, result });
            } finally {
              if (activePrefetches.get(prefetchKey) === controller) {
                activePrefetches.delete(prefetchKey);
              }
            }
            break;
          }
          case 'CANCEL_PREFETCH': {
            const prefetchKey = `${msg.libraryId}:${msg.mediaId}`;
            const controller = activePrefetches.get(prefetchKey);
            if (controller) {
              controller.abort();
              activePrefetches.delete(prefetchKey);
              reply({ ok: true, cancelled: true });
            } else {
              reply({ ok: true, cancelled: false });
            }
            break;
          }
          case 'CLEAR_MEDIA_CACHE': {
            const result = await engine.clearMediaCache(msg.mediaId || null);
            reply({ ok: true, result });
            break;
          }
          case 'CLEAR_ARTWORK_CACHE': {
            const deleted = await caches.delete(ARTWORK_CACHE_NAME);
            reply({ ok: true, deleted });
            break;
          }
          case 'ASSEMBLE_BLOB': {
            const data = await engine.assembleCachedTrack(msg.libraryId, msg.mediaId);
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
        reply({ ok: false, error: err?.message || String(err) });
      }
    })(),
  );
});
