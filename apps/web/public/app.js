/**
 * Localify v1 Web App (PWA frontend — zero build step, pure ESM).
 */
import {
  ARTWORK_CACHE_NAME,
  DOWNLOAD_STATES,
  MEDIA_CACHE_NAME,
  buildVirtualMediaUrl,
  createCachedBlobUrl,
  createDownloadManager,
} from './vendor/media-cache/index.js';
import {
  PLAYER_STATES,
  createPlayerEngine,
} from './vendor/player/index.js';
import { createMediaSessionController } from './platform/media-session.js';
import { resumeAudio } from './platform/audio-resume.js';
import {
  SYNC_STATES,
  createIndexedDbSyncStore,
  createMemorySyncStore,
  createSyncEngine,
} from './vendor/sync/index.js';

import { $, artworkUrl, fmtTime, showToast, status, mount, showView, selectTab, renderSyncStatus, bindNavigation } from './ui/kit/index.js';
import {
  renderOffline, renderPersistence, fmtBytes, renderStats, renderDevices, renderPairing, setSwBadge, renderHealth, renderSession,
  renderStorageMeter, renderDownloadSummary, renderDownloads, selectedScopes,
} from './ui/features/settings/view.js';
import { confirmAction, renderConflicts, showActions, showTrackEditor, showPlaylistEditor, showUploadModal } from './ui/components/dialogs.js';
import { inferAudioUploadInfo, probeAudioDurationMs, titleFromFilename, uploadTrackFromBrowser } from './ui/features/upload/helpers.js';
import { renderLibrary, renderPlaylists as drawPlaylists, showPlaylistChoices, updateDownload } from './ui/features/library/view.js';
import { bindSleepPresets, isPlaying, paintRange, renderPlayer as drawPlayer, renderSleepStatus, renderVolume, updateCacheBadge } from './ui/features/player/view.js';

mount();

const SESSION_EXPIRY_KEY = 'localify.session.expiry';
const SETTINGS_KEY = 'localify.settings.v1';
const CACHE_KEY_PREFIX = 'localify.library.cache.v1';

// ── State ─────────────────────────────────────────────────────────────────────
let csrfToken = null;
let libraryId = 'default';
let sessionInfo = null;
let tracks = [];
let playlists = [];
let playlistItems = [];
let activePlaylistId = null;
let searchQuery = '';
let swReg = null;
let swActive = Boolean(navigator.serviceWorker?.controller);
let activeBlobHandle = null;
let loadGeneration = 0;
let isSeeking = false;
let downloadFrame = null;
let sleepTickTimer = null;
let editingPlaylistId = null;
let editingTrackId = null;
let addToPlaylistTrackId = null;
let uploadFile = null;
let uploadProbedDurationMs = null;
let uploadAbortController = null;
let uploadBusy = false;
let replicaVisibleRows = []; // [{ track, item? }]
let currentConflicts = [];
let pendingPairCode = new URLSearchParams(window.location.search).get('pair')?.trim() || null;
let activePairing = null;

const SENSITIVE_SCOPE_SET = new Set(['media:read', 'tracks:delete', 'playlists:delete', 'admin']);
const SCOPE_DESCRIPTIONS = Object.freeze({
  'library:read': 'Read tracks, playlists, and sync feed.',
  'media:read': 'Download private audio & artwork bytes from storage.',
  'tracks:upload': 'Upload and import new audio tracks.',
  'tracks:write': 'Edit track metadata (title, artist, moods, BPM, etc.).',
  'tracks:delete': 'Soft-delete tracks and queue media garbage collection.',
  'playlists:write': 'Create, edit, and reorder playlists.',
  'playlists:delete': 'Delete entire playlists.',
  admin: 'Full owner administration, usage, pairing, and device revocation.',
});

const settings = loadSettings();

// ── Sync Engine & IndexedDB Replica ───────────────────────────────────────────
function createSafeSyncStore() {
  if (typeof indexedDB !== 'undefined') {
    try {
      return createIndexedDbSyncStore();
    } catch {
      return createMemorySyncStore();
    }
  }
  return createMemorySyncStore();
}

const syncStore = createSafeSyncStore();
const syncEngine = createSyncEngine({
  store: syncStore,
  baseUrl: '',
  getAuthHeaders: (opts = {}) => {
    const headers = {};
    const method = (opts.method || 'GET').toUpperCase();
    if (csrfToken && method !== 'GET' && method !== 'HEAD') {
      headers['x-csrf-token'] = csrfToken;
    }
    return headers;
  },
  isOnline: () => navigator.onLine !== false,
  onChange: (snap) => {
    renderSyncStatus(snap);
  },
});

const audio = $('audio-el');

// ── Utility & Security Helpers ────────────────────────────────────────────────
function trackExt(track) {
  const mime = String(track?.media_mime || '').toLowerCase();
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  if (mime.includes('aac')) return 'aac';
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('flac')) return 'flac';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('opus')) return 'opus';
  if (mime.includes('webm')) return 'webm';
  return 'm4a';
}

function parseMoodList(track) {
  if (Array.isArray(track?.moods)) return track.moods;
  if (typeof track?.mood_json === 'string' && track.mood_json.trim()) {
    try {
      const parsed = JSON.parse(track.mood_json);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        offlineOnly: Boolean(parsed.offlineOnly),
        blobFallback: Boolean(parsed.blobFallback),
      };
    }
  } catch {
    // ignore
  }
  return { offlineOnly: false, blobFallback: false };
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

function readCachedLibrarySnapshot() {
  try {
    const raw = localStorage.getItem(CACHE_KEY_PREFIX);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function clearCachedLibrarySnapshot() {
  try {
    localStorage.removeItem(CACHE_KEY_PREFIX);
  } catch {
    // ignore
  }
}

function revokeActiveBlob() {
  if (activeBlobHandle) {
    activeBlobHandle.revoke();
    activeBlobHandle = null;
  }
}

// ── API Helper (same-origin cookies + CSRF) ───────────────────────────────────
async function api(path, opts = {}) {
  const headers = new Headers(opts.headers || {});
  const method = (opts.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && !csrfToken && sessionRequest) await sessionRequest;
  if (opts.body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  if (csrfToken && method !== 'GET' && method !== 'HEAD') {
    headers.set('x-csrf-token', csrfToken);
  }
  try {
    const res = await fetch(`/api/v1${path}`, {
      ...opts,
      method,
      headers,
      credentials: 'same-origin',
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { error: { message: err?.message || 'Network unavailable' } } };
  }
}

// /auth/session rotates CSRF. Share the request between boot, sync and uploads.
let sessionRequest;
function checkSession() {
  sessionRequest ??= api('/auth/session').then(sess => {
    if (sess.ok) {
      csrfToken = sess.data.csrfToken;
      sessionInfo = sess.data.session;
      try { localStorage.setItem(SESSION_EXPIRY_KEY, String(sessionInfo.expiresAt)); } catch {}
    }
    return sess;
  }).finally(() => { sessionRequest = null; });
  return sessionRequest;
}

function canOpenReplica() {
  if (navigator.onLine === false) return true;
  try { return Number(localStorage.getItem(SESSION_EXPIRY_KEY)) > Date.now(); } catch { return false; }
}

function requireLogin() {
  try { localStorage.removeItem(SESSION_EXPIRY_KEY); } catch {}
  csrfToken = null;
  sessionInfo = null;
  if (isPlaying(player.getState())) player.pause();
  mediaSession.detach();
  showView(false);
  loadHealth();
}

// ── Service Worker Messaging ──────────────────────────────────────────────────
async function sendSwMessage(payload) {
  const target = navigator.serviceWorker?.controller || swReg?.active;
  if (!target) return { ok: false, error: 'Service Worker not active' };
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve({ ok: false, error: 'SW timeout' }), 15000);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data || { ok: false });
    };
    target.postMessage(payload, [channel.port2]);
  });
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    setSwBadge('SW: unsupported', 'warn');
    return;
  }
  try {
    if (swActive) sendSwMessage({ type: 'SET_OFFLINE_ONLY', value: settings.offlineOnly }).catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      swActive = true;
      setSwBadge('SW: active', 'ok');
      sendSwMessage({ type: 'SET_OFFLINE_ONLY', value: settings.offlineOnly }).catch(() => {});
      refreshAllCacheStatuses().catch(() => {});
    });

    navigator.serviceWorker.addEventListener('message', (event) => {
      const msg = event.data || {};
      if (msg.type === 'LOCALIFY_DOWNLOAD_PROGRESS' && msg.progress) {
        const p = msg.progress;
        // Keep the manager's active/queued state until the prefetch completes.
        if (getStatus(p.mediaId).active || getStatus(p.mediaId).queued) {
          downloadManager.updateProgress(libraryId, p.mediaId, p);
          return;
        }
        downloadManager.setStatus(libraryId, p.mediaId, {
          state: p.state,
          cachedSlices: p.cachedSlices,
          totalSlices: p.totalSlices,
          bytesDone: p.bytesDone,
          totalBytes: p.totalBytes,
        });
      } else if (msg.type === 'LOCALIFY_SW_EVENT' && msg.event?.type === 'slice-cached' && msg.event.mediaId) {
        const st = getStatus(msg.event.mediaId);
        if (!st.active && !st.queued) refreshTrackCacheStatus(msg.event.mediaId).catch(() => {});
      }
    });

    swReg = await navigator.serviceWorker.register('/sw.js', { type: 'module', scope: '/' });
    swActive = Boolean(navigator.serviceWorker.controller || swReg.active);
    setSwBadge(navigator.serviceWorker.controller ? 'SW: active' : 'SW: ready', navigator.serviceWorker.controller ? 'ok' : 'accent');
  } catch (err) {
    setSwBadge('SW: error', 'err');
    console.warn('SW registration failed:', err);
  }
}

// ── Download Manager ──────────────────────────────────────────────────────────
const changedMedia = new Set();
const downloadBatch = new Map();
let storageTimer;
const getStatus = id => downloadManager.getStatus(libraryId, id);
const trackDownloadItem = track => {
  const bytes = Number(track.media_bytes);
  return Number.isFinite(bytes) && bytes > 0
    ? { libraryId, mediaId: track.media_id, totalBytes: bytes }
    : { libraryId, mediaId: track.media_id };
};
const downloadManager = createDownloadManager({
  concurrency: 2,
  downloadFn: async ({ libraryId: libId, mediaId, upstreamUrl, signal, onProgress }) => {
    if (signal?.aborted) return { ok: false, aborted: true };
    if (!swActive && !navigator.serviceWorker?.controller) {
      return { ok: false, error: 'Service Worker not active yet — reload the page once.' };
    }
    const onAbort = () => {
      sendSwMessage({ type: 'CANCEL_PREFETCH', libraryId: libId, mediaId }).catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let res;
    try {
      res = await sendSwMessage({
        type: 'PREFETCH_TRACK',
        libraryId: libId,
        mediaId,
        upstreamUrl,
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) return { ok: false, aborted: true };
    if (!res.ok) return { ok: false, error: res.error || 'Prefetch failed' };
    const r = res.result || {};
    if (r.ok) {
      onProgress?.({
        cachedSlices: r.cachedSlices?.length ?? 0,
        totalSlices: r.totalSlices ?? null,
        totalBytes: r.totalBytes ?? r.meta?.totalBytes ?? null,
        bytesDone: r.totalBytes ?? r.meta?.totalBytes ?? 0,
        state: r.state || DOWNLOAD_STATES.COMPLETE,
      });
      return { ok: true, ...r };
    }
    return { ok: false, error: r.error || r.skipped || 'Prefetch incomplete' };
  },
  getStatusFn: async (libId, mediaId) => {
    const res = await sendSwMessage({ type: 'GET_TRACK_STATUS', libraryId: libId, mediaId });
    return res.ok ? res.status : null;
  },
  onProgress: entry => {
    const { mediaId, active, queued } = entry;
    if (active || queued || downloadBatch.has(mediaId)) downloadBatch.set(mediaId, entry);
    changedMedia.add(mediaId);
    downloadFrame ??= requestAnimationFrame(() => {
      downloadFrame = null;
      for (const id of changedMedia) updateDownload(getStatus(id));
      changedMedia.clear();
      renderQueueBanner();
      renderSheetCacheBadge();
      if (!$('tab-offline').hidden && !storageTimer) {
        storageTimer = setTimeout(() => {
          storageTimer = null;
          if (!$('tab-offline').hidden) updateStorageSummary();
        }, 250);
      }
    });
  },
});

async function refreshTrackCacheStatus(mediaId) {
  if (!swActive && !navigator.serviceWorker?.controller) return;
  const res = await sendSwMessage({ type: 'GET_TRACK_STATUS', libraryId, mediaId });
  if (res.ok && res.status && !getStatus(mediaId).active && !getStatus(mediaId).queued) {
    downloadManager.setStatus(libraryId, mediaId, res.status);
  }
}

async function refreshAllCacheStatuses() {
  if (!swActive && !navigator.serviceWorker?.controller) return;
  const requestedLibrary = libraryId;
  const res = await sendSwMessage({ type: 'LIST_CACHED_MEDIA', libraryId });
  if (libraryId !== requestedLibrary || !res.ok || !res.items) return;
  const seen = new Set();
  for (const [mediaId, status] of Object.entries(res.items)) {
    seen.add(mediaId);
    const cur = getStatus(mediaId);
    if (!cur.active && !cur.queued && (cur.state !== status.state || cur.bytesDone !== status.bytesDone ||
        cur.totalBytes !== status.totalBytes)) downloadManager.setStatus(libraryId, mediaId, status);
  }
  for (const t of tracks) {
    if (!seen.has(t.media_id)) {
      const cur = downloadManager.getStatus(libraryId, t.media_id);
      if ((cur.state === DOWNLOAD_STATES.COMPLETE || cur.state === DOWNLOAD_STATES.PARTIAL) && !cur.active && !cur.queued) {
        downloadManager.setStatus(libraryId, t.media_id, { state: DOWNLOAD_STATES.ABSENT, cachedSlices: 0 });
      }
    }
  }
  renderSheetCacheBadge();
}

function isTrackCached(track) {
  if (!track?.media_id) return false;
  const st = downloadManager.getStatus(libraryId, track.media_id);
  return st.state === DOWNLOAD_STATES.COMPLETE;
}

// ── Player Engine + Media Session ─────────────────────────────────────────────
const player = createPlayerEngine({
  storage: localStorage,
  getLibraryTracks: () => tracks,
  isOfflineOnly: () => settings.offlineOnly,
  isTrackCached,
  loadAndPlay: async (track, { generation, startTime }) => {
    loadGeneration = generation;
    revokeActiveBlob();

    const mediaId = track.media_id;
    const cacheStatus = downloadManager.getStatus(libraryId, mediaId);

    // Optional Blob URL fallback for fully cached tracks
    let srcUrl = null;
    if (settings.blobFallback && cacheStatus.state === DOWNLOAD_STATES.COMPLETE && 'caches' in window) {
      const handle = await createCachedBlobUrl({
        openCache: () => caches.open(MEDIA_CACHE_NAME),
        libraryId,
        mediaId,
      }).catch(() => null);
      if (generation !== loadGeneration) {
        handle?.revoke();
        return { ok: false, stale: true };
      }
      if (handle) {
        activeBlobHandle = handle;
        srcUrl = handle.url;
      }
    }

    if (!srcUrl) {
      if (swActive && navigator.serviceWorker?.controller) {
        srcUrl = buildVirtualMediaUrl(libraryId, mediaId, trackExt(track));
      } else if (settings.offlineOnly) {
        return { ok: false, status: 'offline', error: 'Offline mode enabled and track is not cached.' };
      } else {
        srcUrl = `/api/v1/media/${encodeURIComponent(mediaId)}`;
      }
    }

    if (audio.src !== new URL(srcUrl, location.origin).href) {
      audio.src = srcUrl;
    }

    if (startTime > 0) {
      const seekOnce = () => {
        try {
          audio.currentTime = startTime;
        } catch {
          // ignore until metadata loaded
        }
      };
      if (audio.readyState >= 1) seekOnce();
      else audio.addEventListener('loadedmetadata', seekOnce, { once: true });
    }

    try {
      await audio.play();
      if (generation !== loadGeneration) {
        return { ok: false, stale: true };
      }
      return { ok: true, duration: Number.isFinite(audio.duration) ? audio.duration : undefined };
    } catch (err) {
      if (generation !== loadGeneration) {
        return { ok: false, stale: true };
      }
      if (err?.name === 'NotAllowedError') {
        return { ok: false, status: 'needs-gesture' };
      }
      if (err?.name === 'AbortError') {
        return { ok: false, stale: true };
      }
      if (settings.offlineOnly && cacheStatus.state !== DOWNLOAD_STATES.COMPLETE) {
        return { ok: false, status: 'offline', error: 'Track is not cached for offline playback.' };
      }
      return { ok: false, error: err?.message || 'Unable to play track.' };
    }
  },
  pauseMedia: () => {
    loadGeneration = 0;
    audio.pause();
  },
  resumeMedia: async (signal) => {
    const st = player.getState();
    if (!audio.src && st.currentTrack) {
      const res = await player.playTrack(st.currentTrack, { startTime: st.currentTime });
      if (!res.ok && res.status === 'needs-gesture') {
        const e = new Error('User gesture required');
        e.name = 'NotAllowedError';
        throw e;
      }
      return;
    }
    await resumeAudio(audio, signal);
  },
  seekMedia: (sec) => {
    if (audio.readyState >= 1 && Number.isFinite(sec)) {
      audio.currentTime = sec;
    }
  },
  stopMedia: () => {
    loadGeneration = 0;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    revokeActiveBlob();
  },
  onChange: (snap) => {
    renderPlayer(snap);
    mediaSession.updatePlaybackState(snap.state);
    mediaSession.updateMetadata(snap.state === PLAYER_STATES.IDLE ? null : snap.currentTrack);
  },
  onSleepExpire: ({ reason }) => {
    showToast(reason === 'end-of-track' ? 'Sleep timer: paused at end of track' : 'Sleep timer expired — paused');
  },
});

const mediaSession = createMediaSessionController({
  player,
  // iOS Now Playing mishandles landscape SVG artwork (rendering it tiny inside a white card).
  resolveArtworkUrl: (track) => {
    const url = artworkUrl(track);
    return url.endsWith('.svg') ? '/ui/kit/coast-cover.jpg' : url;
  },
});

// Wire HTML5 <audio> events -> player state machine
audio.addEventListener('timeupdate', () => {
  if (isSeeking) return;
  const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : undefined;
  player.setTime(audio.currentTime, dur);
  mediaSession.updatePosition({
    currentTime: audio.currentTime,
    duration: dur ?? player.getState().duration,
    playbackRate: audio.playbackRate || 1,
  });
});

audio.addEventListener('loadedmetadata', () => {
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    player.setTime(audio.currentTime, audio.duration);
    mediaSession.updatePosition({ currentTime: audio.currentTime, duration: audio.duration }, true);
  }
});

audio.addEventListener('waiting', () => player.notifyBuffering(true));
audio.addEventListener('playing', () => player.notifyBuffering(false));
audio.addEventListener('pause', () => {
  // Native interruptions can bypass the Media Session pause handler. Ignore
  // queued pause events from a source change, a recovery cycle or natural end.
  if (!audio.paused || audio.ended || audio.error) return;
  const state = player.getState().state;
  if (state === PLAYER_STATES.PLAYING || state === PLAYER_STATES.BUFFERING) {
    player.pause();
  }
});
audio.addEventListener('ended', () => {
  player.handleTrackEnded().catch(() => {});
});
audio.addEventListener('error', () => {
  const st = player.getState();
  if (st.state === PLAYER_STATES.IDLE) return;
  const cached = st.currentTrack ? isTrackCached(st.currentTrack) : false;
  if (settings.offlineOnly && !cached) {
    player.notifyError({ code: 'OFFLINE_SLICE_MISS', message: 'Not cached for offline playback.' });
  } else {
    player.notifyError({ message: audio.error?.message || 'Audio playback failed.' });
  }
});

document.addEventListener('visibilitychange', () => {
  player.onVisibilityChange(document.hidden);
});

// ── Rendering ─────────────────────────────────────────────────────────────────
let collectionRows;
let tracksById;
const searchText = new WeakMap();

async function hydrateFromReplica({ init = false, playlistsOnly = false } = {}) {
  const [nextTracks, nextPlaylists, nextItems, conflicts] = await Promise.all([
    !playlistsOnly && syncEngine.getTracks(),
    syncEngine.getPlaylists(),
    syncEngine.getPlaylistItems(),
    syncEngine.getConflicts(),
    init && syncEngine.init(),
  ]);
  if (init) libraryId = syncEngine.getState().libraryId || libraryId;
  playlists = nextPlaylists;
  playlistItems = nextItems;
  currentConflicts = conflicts;
  collectionRows = null;
  if (!playlistsOnly) {
    tracks = nextTracks;
    tracksById = null;
    player.setTracks(tracks);
  }
  if (!playlists.some(p => p.id === activePlaylistId)) activePlaylistId = null;
  renderSyncStatus(syncEngine.getState());
  renderPlaylists();
  renderTracks();
  if ($('conflicts-modal').open) {
    renderConflictsModal();
  }
}

async function triggerSync({ manual = false } = {}) {
  // If we booted offline from the IndexedDB replica, re-hydrate CSRF token on reconnect before mutating
  if (!csrfToken && navigator.onLine !== false) {
    const sess = await checkSession();
    if (!sess.ok) {
      if (sess.status === 401) requireLogin();
      else if (manual) showToast('Could not connect. Changes are saved locally.');
      return sess;
    }
    libraryId = sess.data.libraryId || libraryId;
  }

  const before = syncEngine.getState();
  const res = await syncEngine.sync();
  if (res.status === 401) {
    requireLogin();
    return res;
  }
  // A no-op pull should leave the DOM, scroll position and local indexes intact.
  const changed = res.cursor !== before.cursor || res.conflictCount !== before.conflictCount ||
    res.pull1?.reset || res.pull2?.reset || res.pull1?.pulled || res.pull2?.pulled ||
    res.push?.applied || res.push?.gone || res.push?.conflicted;
  if (changed || (!res.ok && !res.offline) || manual) await hydrateFromReplica();
  if (manual || res.pull1?.reset || res.pull2?.reset) refreshAllCacheStatuses().catch(() => {});
  if (manual) {
    if (res.offline) showToast('Offline — changes queued locally.');
    else if (!res.ok) showToast(res.error || 'Sync failed.');
    else if (res.conflictCount > 0) showToast(`Synced with ${res.conflictCount} conflict(s) to resolve.`);
    else showToast('Library synced.');
  }
  return res;
}

function getVisibleRows() {
  if (!collectionRows) {
    if (activePlaylistId) {
      tracksById ??= new Map(tracks.map(t => [t.id, t]));
      // The replica already returns items in sort-key and ID order.
      collectionRows = [];
      for (const item of playlistItems) {
        if (item.playlist_id !== activePlaylistId) continue;
        const track = tracksById.get(item.track_id);
        if (track) collectionRows.push({ track, item });
      }
    } else {
      collectionRows = tracks.map(track => ({ track, item: null }));
    }
  }
  const q = searchQuery.trim().toLowerCase();
  if (!q) return collectionRows;
  return collectionRows.filter(({ track }) => {
    let text = searchText.get(track);
    if (text === undefined) {
      text = [track.title, track.artist, track.album, track.genre, parseMoodList(track).join(' ')]
        .filter(Boolean).join(' ').toLowerCase();
      searchText.set(track, text);
    }
    return text.includes(q);
  });
}

function selectPlaylist(pl) {
  switchTab('library');
  const next = pl?.id ?? null;
  if (activePlaylistId === next && !searchQuery) return;
  if (activePlaylistId !== next) collectionRows = null;
  activePlaylistId = next;
  searchQuery = $('search-input').value = '';
  renderPlaylists();
  renderTracks();
}

function renderPlaylists() {
  drawPlaylists(playlists, playlistItems, activePlaylistId, selectPlaylist);
}

function renderTracks() {
  replicaVisibleRows = getVisibleRows();
  renderLibrary({
    rows: replicaVisibleRows,
    playlist: playlists.find(pl => pl.id === activePlaylistId),
    query: searchQuery.trim(),
    getStatus,
    onUpload: openUploadModal,
    reset: () => {
      if (searchQuery.trim()) {
        searchQuery = $('search-input').value = '';
        renderTracks();
        $('search-input').focus();
      } else if (activePlaylistId) selectPlaylist(null);
      else triggerSync({ manual: true });
    },
  });
}

function playCollection(shuffle) {
  const queueTracks = replicaVisibleRows.map(r => r.track);
  if (!queueTracks.length) return;
  player.setShuffle(shuffle);
  player.playTrack(queueTracks[shuffle ? Math.floor(Math.random() * queueTracks.length) : 0], { queueTracks });
}

async function downloadTrack(track) {
  const id = track.media_id;
  const st = getStatus(id);
  if (st.active || st.queued) return downloadManager.cancel(libraryId, id);
  if (st.state !== DOWNLOAD_STATES.COMPLETE) return downloadManager.downloadTrack(trackDownloadItem(track));
  if (!await confirmAction('Remove download', `“${track.title}” will stay in your library.`)) return;
  const res = await sendSwMessage({ type: 'CLEAR_MEDIA_CACHE', mediaId: id });
  if (!res.ok) return showToast('Could not remove the download.');
  downloadManager.clearStatus(libraryId, id);
  showToast('Download removed.');
}

function trackActions(index) {
  const rows = replicaVisibleRows;
  const { track, item } = rows[index];
  const actions = [
    ['Add to playlist', 'plus', () => openAddToPlaylistModal(track)],
    ['Edit track', 'edit', () => openTrackModal(track)],
  ];
  async function changeItem(direction) {
    if (direction) {
      const pos = index + direction;
      const key = i => rows[i] ? Number(rows[i].item.sort_key) : null;
      await syncEngine.movePlaylistItem(item.id, {
        prevKey: key(direction < 0 ? pos - 1 : pos),
        nextKey: key(direction < 0 ? pos : pos + 1),
      });
    } else {
      await syncEngine.removePlaylistItem(item.id);
      showToast('Removed from playlist.');
    }
    await hydrateFromReplica({ playlistsOnly: true });
    if (navigator.onLine !== false) triggerSync().catch(() => {});
  }
  if (item) {
    if (!searchQuery.trim()) actions.push(
      ['Move up', 'up', () => changeItem(-1), index === 0],
      ['Move down', 'down', () => changeItem(1), index === rows.length - 1],
    );
    actions.push(['Remove from playlist', 'close', () => changeItem(0)]);
  }
  showActions(track.title || 'Untitled track', actions);
}

$('track-list').addEventListener('click', event => {
  const row = event.target.closest('.track-row');
  if (!row) return;
  const index = Number(row.dataset.index);
  const { track } = replicaVisibleRows[index];
  if (event.target.closest('.more')) trackActions(index);
  else if (event.target.closest('.download')) downloadTrack(track);
  else {
    const snap = player.getState();
    if (snap.currentTrackId === track.id && (isPlaying(snap) || snap.state === PLAYER_STATES.PAUSED)) {
      player.togglePlayPause();
    } else player.playTrack(track, { queueTracks: replicaVisibleRows.map(r => r.track) });
  }
});

// ── Modals: Playlists, Track Editor, Conflict Resolution ──────────────────────
function openPlaylistModal(playlist = null) {
  editingPlaylistId = playlist ? playlist.id : null;
  showPlaylistEditor(playlist);
}

function closePlaylistModal() {
  $('playlist-modal').close();
  editingPlaylistId = null;
}

function openAddToPlaylistModal(track) {
  addToPlaylistTrackId = track.id;
  showPlaylistChoices(track, playlists, playlistItems, async pl => {
    await syncEngine.addTrackToPlaylist(pl.id, track.id);
    await hydrateFromReplica({ playlistsOnly: true });
    closeAddToPlaylistModal();
    showToast(`Added to “${pl.name}”.`);
    if (navigator.onLine !== false) triggerSync().catch(() => {});
  });
}

function closeAddToPlaylistModal() {
  $('add-to-playlist-modal').close();
  addToPlaylistTrackId = null;
}

function openTrackModal(track) {
  editingTrackId = track.id;
  showTrackEditor(track, parseMoodList(track));
}

function closeTrackModal() {
  $('track-modal').close();
  editingTrackId = null;
}

function openUploadModal() {
  uploadFile = null;
  uploadProbedDurationMs = null;
  uploadBusy = false;
  showUploadModal(playlists, activePlaylistId);
  if (navigator.onLine === false) {
    status('upload-form-msg', 'Uploading requires an internet connection.', 'err');
    $('upload-submit').disabled = true;
  }
}

function closeUploadModal() {
  if (uploadAbortController) {
    uploadAbortController.abort();
    uploadAbortController = null;
  }
  uploadBusy = false;
  uploadFile = null;
  uploadProbedDurationMs = null;
  $('upload-modal').close();
}

async function selectUploadFile(file) {
  uploadFile = null;
  uploadProbedDurationMs = null;
  status('upload-form-msg');
  status('upload-progress');

  const zone = $('upload-dropzone');
  if (!file) {
    $('upload-file-label').textContent = 'Choose an audio file';
    $('upload-file-meta').textContent = 'MP3, M4A, AAC, WAV, FLAC, OGG, Opus, or WebM · up to 25 MiB';
    zone.classList.remove('has-file');
    $('upload-submit').disabled = navigator.onLine === false;
    return;
  }

  const info = inferAudioUploadInfo(file);
  $('upload-file-label').textContent = file.name;
  zone.classList.add('has-file');
  if (!info.ok) {
    $('upload-file-meta').textContent = fmtBytes(file.size);
    status('upload-form-msg', info.error, 'err');
    $('upload-submit').disabled = true;
    return;
  }

  uploadFile = file;
  $('upload-submit').disabled = navigator.onLine === false;
  if (!$('up-title').value.trim()) {
    $('up-title').value = titleFromFilename(file.name);
  }
  $('upload-file-meta').textContent = `${info.ext.toUpperCase()} · ${fmtBytes(file.size)}`;
  const probed = await probeAudioDurationMs(file);
  if (uploadFile === file) {
    uploadProbedDurationMs = probed;
    $('upload-file-meta').textContent = probed > 0
      ? `${info.ext.toUpperCase()} · ${fmtBytes(file.size)} · ${fmtTime(probed / 1000)}`
      : `${info.ext.toUpperCase()} · ${fmtBytes(file.size)}`;
  }
}

function renderConflictsModal() {
  renderConflicts(currentConflicts, async (id, choice) => {
    await syncEngine.resolveConflict(id, choice, { syncNow: false });
    await hydrateFromReplica();
    if (choice === 'keep_mine' && navigator.onLine !== false) triggerSync().catch(() => {});
    showToast(choice === 'keep_mine' ? 'Applied your version.' : 'Kept server version.');
  });
}

async function openConflictsModal() {
  currentConflicts = await syncEngine.getConflicts();
  renderConflictsModal();
  $('conflicts-modal').showModal();
}

function closeConflictsModal() {
  $('conflicts-modal').close();
}

function getQueueProgress() {
  const info = downloadManager.getQueueInfo();
  if (info.active === 0 && info.pending === 0) {
    downloadBatch.clear();
    return { ...info, totalTracks: 0, completedTracks: 0, bytesDone: 0, totalBytes: 0, remainingBytes: 0, hasBytes: false, pct: 0 };
  }
  const included = [];
  let completedTracks = 0;
  let bytesDone = 0;
  let totalBytes = 0;
  let hasAllBytes = true;
  for (const st of downloadBatch.values()) {
    if (!st.active && !st.queued && st.state !== DOWNLOAD_STATES.COMPLETE) continue;
    included.push(st);
    const trackTotal = Number.isFinite(st.totalBytes) && st.totalBytes > 0
      ? st.totalBytes
      : 0;
    if (st.state === DOWNLOAD_STATES.COMPLETE) {
      completedTracks += 1;
      if (trackTotal > 0) {
        totalBytes += trackTotal;
        bytesDone += trackTotal;
      } else {
        hasAllBytes = false;
      }
    } else if (trackTotal > 0) {
      totalBytes += trackTotal;
      bytesDone += Math.max(0, Math.min(trackTotal, Number(st.bytesDone) || 0));
    } else {
      hasAllBytes = false;
    }
  }
  const totalTracks = included.length;
  const hasBytes = hasAllBytes && totalBytes > 0;
  const remainingBytes = hasBytes ? Math.max(0, totalBytes - bytesDone) : 0;
  let pct = 0;
  if (hasBytes) {
    pct = Math.min(100, Math.round((100 * bytesDone) / totalBytes));
  } else if (totalTracks > 0) {
    let sumFrac = 0;
    for (const st of included) {
      if (st.state === DOWNLOAD_STATES.COMPLETE) sumFrac += 1;
      else if (st.totalSlices > 0) sumFrac += Math.min(1, (st.cachedSlices || 0) / st.totalSlices);
    }
    pct = Math.min(100, Math.round((100 * sumFrac) / totalTracks));
  }
  return { ...info, totalTracks, completedTracks, bytesDone, totalBytes, remainingBytes, hasBytes, pct };
}

function renderQueueBanner() {
  renderDownloads(getQueueProgress());
}

function renderSheetCacheBadge() {
  const track = player.getState().currentTrack;
  updateCacheBadge(track && getStatus(track.media_id));
}

function renderPlayer(snap) {
  drawPlayer(snap, tracks, isSeeking, track => player.playTrack(track), parseMoodList, getStatus);
}

// ── Offline, Storage & Account Views ──────────────────────────────────────────
async function updateStorageSummary() {
  let complete = 0;
  let partial = 0;
  for (const track of tracks) {
    const state = getStatus(track.media_id).state;
    if (state === DOWNLOAD_STATES.COMPLETE) complete++;
    else if (state === DOWNLOAD_STATES.PARTIAL) partial++;
  }
  renderDownloadSummary(complete, partial, tracks.length);
  if (navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      const usage = est.usage ?? 0;
      const quota = est.quota ?? 0;
      renderStorageMeter(usage, quota);
    } catch {
      renderStorageMeter();
    }
  }
  if (navigator.storage?.persisted) {
    try {
      const persisted = await navigator.storage.persisted();
      renderPersistence(persisted);
    } catch {
      renderPersistence();
    }
  }
}

async function refreshSwStats() {
  const res = await sendSwMessage({ type: 'GET_STATS' });
  if (!res.ok || !res.stats) {
    renderStats('sw-stats-grid', [['Status', res.error || 'Unavailable']]);
    return;
  }
  const s = res.stats;
  const items = [
    ['Requests', s.requests],
    ['HTTP 206', s.responses206],
    ['HTTP 503 (offline)', s.responses503],
    ['Slice hits', s.cacheHitSlices],
    ['Slice misses', s.cacheMissSlices],
    ['Tee streams', s.teeStreams],
    ['Upstream requests', s.upstreamRequests],
    ['Upstream bytes', fmtBytes(s.upstreamBytes)],
    ['Served bytes', fmtBytes(s.servedBytes)],
  ];
  renderStats('sw-stats-grid', items);
}

async function loadHealth() {
  const { ok, data } = await api('/health');
  renderHealth(ok, data);
}

async function loadAccount() {
  renderSession(sessionInfo, libraryId);
  const [usageRes, devRes] = await Promise.all([api('/usage'), api('/devices')]);

  if (usageRes.ok) {
    const u = usageRes.data;
    renderStats('usage-grid', [
      ['Space used', `${fmtBytes(u.storage.effectiveBytes)} of ${u.storage.capMiB} MiB`],
      ['Uploads', u.storage.uploadsBlocked ? 'Paused at 90% capacity' : u.storage.warning ? 'Over 80% capacity' : 'Available'],
    ]);
    renderStats('operations-grid', [
      [`Writes (${u.period})`, `${u.operations.writeOps} / ${u.operations.writeLimit}`],
      [`Reads (${u.period})`, `${u.operations.readOps} / ${u.operations.readLimit}`],
      ['Data sent', fmtBytes(u.operations.egressBytes)],
    ]);
  } else {
    renderStats('operations-grid', []);
    renderStats('usage-grid', [['Usage', usageRes.data?.error?.message || 'Unavailable']]);
  }
  renderDevices(devRes.data?.devices, devRes.data?.error?.message, async device => {
    if (!await confirmAction('Revoke access', device.current
      ? 'This signs you out and clears downloads and unsynced changes on this device.'
      : `“${device.name}” will lose access to your library.`)) return;
    const res = await api(`/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' });
    if (!res.ok) return showToast('Could not revoke access.');
    if (device.current) {
      await performClientLogoutCleanup(true);
      await bootstrapSession();
    } else await loadAccount();
  });
}

async function performClientLogoutCleanup(clearCaches) {
  player.stop();
  player.clearPersisted();
  try { localStorage.removeItem(SESSION_EXPIRY_KEY); } catch {}
  clearCachedLibrarySnapshot();
  await syncEngine.clearAll().catch(() => {});
  tracks = [];
  playlists = [];
  playlistItems = [];
  activePlaylistId = null;
  searchQuery = $('search-input').value = '';
  selectTab('library');
  renderPairingPreview(null);
  setPairMsg('');
  $('pair-code-input').value = '';
  currentConflicts = [];
  csrfToken = null;
  sessionInfo = null;
  if (clearCaches) {
    downloadBatch.clear();
    downloadManager.clearStatus(libraryId);
    await sendSwMessage({ type: 'CLEAR_MEDIA_CACHE' }).catch(() => {});
    await sendSwMessage({ type: 'CLEAR_ARTWORK_CACHE' }).catch(() => {});
    if ('caches' in window) {
      await caches.delete(MEDIA_CACHE_NAME).catch(() => {});
      await caches.delete(ARTWORK_CACHE_NAME).catch(() => {});
    }
  }
}

async function bootstrapSession() {
  const allowEarlyOpen = canOpenReplica();
  const session = checkSession();
  await hydrateFromReplica({ init: true });
  const hasReplica = tracks.length > 0 || playlists.length > 0 || syncEngine.getState().cursor !== null;
  const opened = hasReplica && allowEarlyOpen;
  function openLibrary() {
    mediaSession.attach();
    player.restore();
    showView(true);
    if (hasReplica) refreshAllCacheStatuses().catch(() => {});
  }
  if (opened) {
    openLibrary();
    if (navigator.onLine !== false) renderSyncStatus({ ...syncEngine.getState(), state: SYNC_STATES.SYNCING });
  }

  const sess = await session;
  if (!sess.ok) {
    const cached = !hasReplica && sess.status === 0 && readCachedLibrarySnapshot();
    if (sess.status === 0 && (hasReplica || cached)) {
      if (cached) {
        libraryId = cached.libraryId || libraryId;
        tracks = cached.tracks || [];
        playlists = cached.playlists || [];
        playlistItems = cached.playlistItems || [];
        collectionRows = tracksById = null;
        player.setTracks(tracks);
        renderPlaylists();
        renderTracks();
      }
      if (!opened) openLibrary();
      renderSyncStatus({ ...syncEngine.getState(), state: SYNC_STATES.OFFLINE, online: false });
      return;
    }
    requireLogin();
    if (pendingPairCode) {
      status('login-msg', 'Sign in to review your pending agent pairing request.');
    }
    return;
  }
  libraryId = sess.data.libraryId || libraryId || 'default';
  // Do not restore twice. The user may already have started playback.
  if (!opened) openLibrary();
  const synced = await triggerSync();
  if (synced.status === 401) return;
  if (!$('tab-account').hidden) renderSession(sessionInfo, libraryId);

  if (pendingPairCode) {
    const code = pendingPairCode;
    pendingPairCode = null;
    try {
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('pair');
      window.history.replaceState({}, '', `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`);
    } catch {
      // ignore history errors
    }
    switchTab('account');
    $('pair-code-input').value = formatPairCodeInput(code);
    await lookupPairingCode(code);
  }
}

// ── UI Event Wiring ───────────────────────────────────────────────────────────
function applyOfflineUi() {
  renderOffline(settings);
}

function switchTab(tabName) {
  selectTab(tabName);
  if (tabName === 'offline') {
    updateStorageSummary();
    refreshSwStats();
  } else if (tabName === 'account') {
    loadHealth();
    loadAccount();
  }
}

function openSheet() {
  $('player-sheet').showModal();
  $('player-sheet').scrollTop = 0;
  renderPlayer(player.getState());
}

function enqueueDownloadAll() {
  const items = tracks.map(trackDownloadItem);
  const res = downloadManager.downloadAll(items);
  if (res.added === 0) showToast('All tracks are already downloaded or queued.');
  else showToast(`Queued ${res.added} track${res.added === 1 ? '' : 's'} for offline caching.`);
}

// Tabs
bindNavigation(tab => {
  if (tab === 'library') selectPlaylist(null);
  else switchTab(tab);
});

// Login
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = $('login-submit');
  submit.disabled = true;
  status('login-msg');

  const recoveryKey = $('recovery-key').value.trim();
  const res = await api('/auth/login', {
    method: 'POST',
    body: { recoveryKey, deviceName: navigator.platform || 'Browser' },
  });
  submit.disabled = false;

  if (!res.ok) {
    status('login-msg', res.data?.error?.message || `Sign-in failed (HTTP ${res.status})`, 'err');
    return;
  }
  $('recovery-key').value = '';
  csrfToken = res.data.csrfToken;
  await bootstrapSession();
});

// Library controls
$('search-input').addEventListener('input', (e) => {
  if ($('tab-library').hidden) switchTab('library');
  searchQuery = e.target.value;
  renderTracks();
});
$('play-all').onclick = () => playCollection(false);
$('shuffle-all').onclick = () => playCollection(true);
$('sync-pill').addEventListener('click', () => {
  if (syncEngine.getState().conflictCount > 0) openConflictsModal();
  else triggerSync({ manual: true });
});
$('open-conflicts-btn').addEventListener('click', () => openConflictsModal());
$('new-playlist-btn').addEventListener('click', () => openPlaylistModal(null));
$('upload-song-btn').addEventListener('click', openUploadModal);
$('edit-playlist-btn').addEventListener('click', () => {
  const pl = playlists.find((p) => p.id === activePlaylistId);
  if (pl) openPlaylistModal(pl);
});
$('delete-playlist-btn').addEventListener('click', async () => {
  const pl = playlists.find((p) => p.id === activePlaylistId);
  if (!pl) return;
  if (!await confirmAction('Delete playlist', `Remove “${pl.name}”? Your tracks will stay in your library.`)) return;
  await syncEngine.deletePlaylist(pl.id);
  activePlaylistId = null;
  await hydrateFromReplica({ playlistsOnly: true });
  showToast(`Deleted playlist "${pl.name}".`);
  if (navigator.onLine !== false) triggerSync().catch(() => {});
});
$('download-all-btn').onclick = () => {
  const items = replicaVisibleRows.map(({ track }) => trackDownloadItem(track));
  const { added } = downloadManager.downloadPlaylist(items);
  showToast(added ? `Queued ${added} download${added === 1 ? '' : 's'}.` : 'Already downloaded or queued.');
};
$('cancel-downloads-btn').addEventListener('click', () => {
  const n = downloadManager.cancelAll();
  showToast(`Cancelled ${n} queued/active download(s).`);
});

// Playlist modal wiring
$('playlist-modal-close').addEventListener('click', closePlaylistModal);
$('playlist-modal-cancel').addEventListener('click', closePlaylistModal);
$('playlist-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('pl-name').value.trim();
  const description = $('pl-desc').value.trim() || null;
  status('playlist-form-msg');
  if (!name) {
    status('playlist-form-msg', 'Playlist name is required.', 'err');
    return;
  }
  try {
    if (editingPlaylistId) {
      await syncEngine.patchPlaylist(editingPlaylistId, { name, description });
      showToast(`Updated "${name}".`);
    } else {
      const created = await syncEngine.createPlaylist({ name, description });
      if ($('add-to-playlist-modal').open && addToPlaylistTrackId) {
        await syncEngine.addTrackToPlaylist(created.playlist.id, addToPlaylistTrackId);
        closeAddToPlaylistModal();
      }
      searchQuery = $('search-input').value = '';
      activePlaylistId = created.playlist.id;
      switchTab('library');
      showToast(`Created playlist "${name}".`);
    }
    closePlaylistModal();
    await hydrateFromReplica({ playlistsOnly: true });
    if (navigator.onLine !== false) triggerSync().catch(() => {});
  } catch (err) {
    status('playlist-form-msg', err?.message || 'Failed to save playlist.', 'err');
  }
});

// Add to playlist modal wiring
$('add-pl-new').onclick = () => openPlaylistModal();

$('add-pl-modal-close').addEventListener('click', closeAddToPlaylistModal);

// Track editor modal wiring
$('track-modal-close').addEventListener('click', closeTrackModal);
$('track-modal-cancel').addEventListener('click', closeTrackModal);
$('track-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!editingTrackId) return;
  status('track-form-msg');
  const title = $('tr-title').value.trim();
  if (!title) {
    status('track-form-msg', 'Title is required.', 'err');
    return;
  }
  const moodsRaw = $('tr-moods').value.trim();
  const moods = moodsRaw
    ? moodsRaw.split(',').map((m) => m.trim()).filter(Boolean).slice(0, 12)
    : null;
  const yearVal = $('tr-year').value.trim();
  const bpmVal = $('tr-bpm').value.trim();
  const energyVal = $('tr-energy').value.trim();

  const patch = {
    title,
    artist: $('tr-artist').value.trim() || null,
    album: $('tr-album').value.trim() || null,
    genre: $('tr-genre').value.trim() || null,
    year: yearVal ? Number.parseInt(yearVal, 10) : null,
    bpm: bpmVal ? Number(bpmVal) : null,
    energy: energyVal ? Number(energyVal) : null,
    moods,
  };

  try {
    const { track } = await syncEngine.patchTrack(editingTrackId, patch);
    closeTrackModal();
    // Show the committed local edit immediately, including in filtered lists.
    tracks = tracks.map(t => t.id === track.id ? track : t);
    tracksById = collectionRows = null;
    player.setTracks(tracks);
    renderTracks();
    showToast(`Saved "${title}".`);
    if (navigator.onLine !== false) triggerSync().catch(() => {});
  } catch (err) {
    status('track-form-msg', err?.message || 'Failed to save track.', 'err');
  }
});

$('track-delete-btn').addEventListener('click', async () => {
  if (!editingTrackId) return;
  const track = tracks.find((t) => t.id === editingTrackId);
  if (!await confirmAction('Delete track', `“${track?.title}” will be removed from your library and playlists.`)) return;
  const id = editingTrackId;
  await syncEngine.deleteTrack(id);
  closeTrackModal();
  tracks = tracks.filter(t => t.id !== id);
  playlistItems = playlistItems.filter(item => item.track_id !== id);
  tracksById = collectionRows = null;
  player.setTracks(tracks);
  renderPlaylists();
  renderTracks();
  showToast(`Deleted "${track?.title || 'track'}".`);
  if (navigator.onLine !== false) triggerSync().catch(() => {});
});

// Conflicts modal wiring
$('conflicts-modal-close').addEventListener('click', closeConflictsModal);

// Upload modal wiring
$('upload-modal-close').addEventListener('click', closeUploadModal);
$('upload-modal-cancel').addEventListener('click', closeUploadModal);
$('upload-modal').addEventListener('close', () => {
  if (uploadAbortController) {
    uploadAbortController.abort();
    uploadAbortController = null;
  }
  uploadBusy = false;
});
$('up-file').addEventListener('change', (e) => {
  selectUploadFile(e.target.files?.[0] || null).catch(() => {});
});
const uploadDropzone = $('upload-dropzone');
for (const evtName of ['dragenter', 'dragover']) {
  uploadDropzone.addEventListener(evtName, (e) => {
    e.preventDefault();
    uploadDropzone.classList.add('is-dragover');
  });
}
for (const evtName of ['dragleave', 'drop']) {
  uploadDropzone.addEventListener(evtName, (e) => {
    e.preventDefault();
    uploadDropzone.classList.remove('is-dragover');
  });
}
uploadDropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0] || null;
  if (file) selectUploadFile(file).catch(() => {});
});
$('upload-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (uploadBusy) return;
  status('upload-form-msg');
  if (navigator.onLine === false) {
    status('upload-form-msg', 'Uploading requires an internet connection.', 'err');
    return;
  }
  const file = uploadFile || $('up-file').files?.[0] || null;
  const info = inferAudioUploadInfo(file);
  if (!info.ok) {
    status('upload-form-msg', info.error, 'err');
    return;
  }

  const controller = new AbortController();
  uploadAbortController = controller;
  uploadBusy = true;
  $('upload-submit').disabled = true;

  // Re-hydrate CSRF if we booted offline and came back online before uploading
  if (!csrfToken) {
    status('upload-progress', 'Connecting…');
    const sess = await checkSession();
    if (uploadAbortController !== controller) return;
    if (sess.ok) {
      libraryId = sess.data.libraryId || libraryId;
    } else if (sess.status === 401) {
      closeUploadModal();
      requireLogin();
      return;
    } else {
      uploadAbortController = null;
      uploadBusy = false;
      $('upload-submit').disabled = navigator.onLine === false;
      status('upload-progress');
      status('upload-form-msg', sess.data?.error?.message || 'Could not reach server. Try again when online.', 'err');
      return;
    }
  }

  const coverFile = $('up-cover').files?.[0] || null;
  const res = await uploadTrackFromBrowser({
    file,
    title: $('up-title').value,
    artist: $('up-artist').value,
    album: $('up-album').value,
    genre: $('up-genre').value,
    year: $('up-year').value,
    playlistId: $('up-playlist').value || null,
    coverFile,
    durationMs: uploadProbedDurationMs,
    csrfToken,
    signal: controller.signal,
    onStage: (msg) => {
      if (uploadAbortController === controller) status('upload-progress', msg);
    },
  });

  const isCurrent = uploadAbortController === controller;
  if (isCurrent) {
    uploadAbortController = null;
    uploadBusy = false;
    $('upload-submit').disabled = navigator.onLine === false;
  }

  if (!res.ok) {
    if (res.mayHaveCommitted) {
      triggerSync().catch(() => {});
    }
    if (!isCurrent) return;
    status('upload-progress');
    if (res.status === 401) {
      closeUploadModal();
      requireLogin();
      return;
    }
    if (!res.aborted) {
      status('upload-form-msg', res.error || 'Upload failed.', 'err');
    }
    return;
  }

  const uploadedTitle = res.track?.title || titleFromFilename(file.name);
  if (isCurrent) closeUploadModal();
  triggerSync().catch(() => {});

  const notes = [];
  if (res.dedupReusedMedia) notes.push('reused existing audio');
  if (res.artworkWarning) notes.push(res.artworkWarning);
  else if (res.skippedArtwork) notes.push('cover image skipped');
  if (res.warnings?.length) notes.push('possible duplicate found');
  showToast(notes.length ? `Uploaded “${uploadedTitle}” (${notes.join(', ')}).` : `Uploaded “${uploadedTitle}”.`);
});

// Auto-sync on browser reconnect
window.addEventListener('online', () => {
  renderSyncStatus({ ...syncEngine.getState(), online: true });
  triggerSync().catch(() => {});
});
window.addEventListener('offline', () => {
  renderSyncStatus({ ...syncEngine.getState(), state: SYNC_STATES.OFFLINE, online: false });
});

// Offline & Storage controls
$('offline-only-toggle').addEventListener('change', async (e) => {
  settings.offlineOnly = e.target.checked;
  saveSettings();
  applyOfflineUi();
  await sendSwMessage({ type: 'SET_OFFLINE_ONLY', value: settings.offlineOnly });
  showToast(settings.offlineOnly ? 'Offline only enabled' : 'Offline only disabled');
});

$('blob-fallback-toggle').addEventListener('change', (e) => {
  settings.blobFallback = e.target.checked;
  saveSettings();
  applyOfflineUi();
  showToast(settings.blobFallback ? 'Compatibility mode enabled' : 'Compatibility mode disabled');
});

$('offline-download-all-btn').addEventListener('click', enqueueDownloadAll);
$('offline-cancel-btn').addEventListener('click', () => {
  const n = downloadManager.cancelAll();
  showToast(`Cancelled ${n} download(s).`);
});
$('clear-cache-btn').addEventListener('click', async () => {
  if (!await confirmAction('Clear downloads', 'Remove all downloaded music and artwork on this device? Your library will stay intact.')) return;
  downloadManager.clearStatus(libraryId);
  await sendSwMessage({ type: 'CLEAR_MEDIA_CACHE' });
  await sendSwMessage({ type: 'CLEAR_ARTWORK_CACHE' });
  if ('caches' in window) {
    await caches.delete(MEDIA_CACHE_NAME).catch(() => {});
    await caches.delete(ARTWORK_CACHE_NAME).catch(() => {});
  }
  renderTracks();
  renderSheetCacheBadge();
  await updateStorageSummary();
  showToast('Media and artwork caches cleared.');
});

$('request-persist-btn').addEventListener('click', async () => {
  if (!navigator.storage?.persist) {
    status('storage-msg', 'Persistent storage API is not supported in this browser.', 'err');
    return;
  }
  const granted = await navigator.storage.persist();
  status('storage-msg', granted
    ? 'Persistent storage granted — cached songs are protected from eviction.'
    : 'Browser declined persistent storage for now (try installing the PWA to your home screen).',
    granted ? 'ok' : '');
  await updateStorageSummary();
});

$('refresh-stats-btn').addEventListener('click', () => refreshSwStats());

// Account controls
function formatPairCodeInput(raw) {
  const cleaned = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (cleaned.length > 4) return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  return cleaned;
}

function setPairMsg(text, kind) {
  status('pair-msg', text, kind);
}

function renderPairingPreview(pairing) {
  activePairing = pairing;
  renderPairing(pairing, SENSITIVE_SCOPE_SET, SCOPE_DESCRIPTIONS);
}

async function lookupPairingCode(rawCode) {
  const formatted = formatPairCodeInput(rawCode);
  $('pair-code-input').value = formatted;
  renderPairingPreview(null);
  if (!formatted) {
    setPairMsg('Enter the 8-character pairing code (XXXX-XXXX).', 'err');
    return;
  }
  setPairMsg('Looking up pairing code…');
  $('pair-lookup-btn').disabled = true;
  const res = await api(`/pairings/lookup?code=${encodeURIComponent(formatted)}`);
  $('pair-lookup-btn').disabled = false;

  if (!res.ok) {
    setPairMsg(res.data?.error?.message || `Lookup failed (HTTP ${res.status}).`, 'err');
    return;
  }
  setPairMsg('');
  renderPairingPreview(res.data.pairing);
}

async function submitPairingDecision(approve) {
  if (!activePairing) return;
  const pairingId = activePairing.id;
  const approvedScopes = approve ? selectedScopes() : [];
  if (approve && !approvedScopes.length) {
    setPairMsg('Select at least one scope to approve, or click Deny.', 'err');
    return;
  }

  $('pair-approve-btn').disabled = true;
  $('pair-deny-btn').disabled = true;
  const res = await api(`/pairings/${encodeURIComponent(pairingId)}/approve`, {
    method: 'POST',
    body: approve ? { approve: true, approvedScopes } : { approve: false },
  });
  $('pair-approve-btn').disabled = false;
  $('pair-deny-btn').disabled = false;

  if (!res.ok) {
    setPairMsg(res.data?.error?.message || `Action failed (HTTP ${res.status}).`, 'err');
    return;
  }

  const deviceName = activePairing.deviceName || 'Agent CLI';
  renderPairingPreview(null);
  $('pair-code-input').value = '';
  if (approve) {
    setPairMsg(
      `Approved "${deviceName}" with ${approvedScopes.length} scope(s): ${approvedScopes.join(', ')}. The CLI can now finish pairing.`,
      'ok',
    );
    showToast(`Approved "${deviceName}".`);
  } else {
    setPairMsg(`Denied pairing request for "${deviceName}".`);
    showToast(`Denied "${deviceName}".`);
  }
  await loadAccount();
}

$('pair-lookup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await lookupPairingCode($('pair-code-input').value);
});
$('pair-approve-btn').addEventListener('click', () => submitPairingDecision(true));
$('pair-deny-btn').addEventListener('click', () => submitPairingDecision(false));

$('refresh-account-btn').addEventListener('click', () => {
  loadHealth();
  loadAccount();
});
$('logout-btn').addEventListener('click', async () => {
  const st = syncEngine.getState();
  if (st.outboxCount > 0 || st.conflictCount > 0) {
    const ok = await confirmAction('Sign out',
      `You have ${st.outboxCount} unsynced change(s) and ${st.conflictCount} conflict(s). Logging out will clear them from this device. Continue?`,
    );
    if (!ok) return;
  }
  const clearCaches = $('logout-clear-cache').checked;
  $('logout-btn').disabled = true;
  try {
    await api('/auth/logout', { method: 'POST' });
    await performClientLogoutCleanup(clearCaches);
    await bootstrapSession();
  } finally {
    $('logout-btn').disabled = false;
  }
});

// Mini-player & Full-screen sheet controls
$('mini-expand-btn').addEventListener('click', openSheet);
$('sheet-close-btn').onclick = () => $('player-sheet').close();
$('queue-btn').onclick = () => {
  openSheet();
  $('queue-panel').open = true;
  $('queue-panel').scrollIntoView({ block: 'center' });
  $('queue-panel').querySelector('summary').focus();
};

function togglePlayback() {
  const snap = player.getState();
  if (!snap.currentTrack) playCollection(snap.shuffle);
  else player.togglePlayPause();
}

for (const prefix of ['mini-', 'btn-']) {
  $(prefix + 'play').onclick = togglePlayback;
  $(prefix + 'prev').onclick = () => player.previous();
  $(prefix + 'next').onclick = () => player.next();
  $(prefix + 'shuffle').onclick = () => player.toggleShuffle();
  $(prefix + 'repeat').onclick = () => player.cycleRepeat();
}
$('autoplay-toggle').onchange = e => player.setAutoplay(e.target.checked);
$('mute-btn').onclick = () => {
  if (!audio.volume) { audio.volume = 1; audio.muted = false; }
  else audio.muted = !audio.muted;
};
$('volume').oninput = e => {
  audio.volume = Number(e.target.value);
  audio.muted = false;
};
audio.addEventListener('volumechange', () => renderVolume(audio));
renderVolume(audio);

for (const prefix of ['', 'mini-']) {
  const seekBar = $(prefix + 'seek-bar');
  seekBar.oninput = () => {
    isSeeking = true;
    paintRange(seekBar);
    $(prefix + 'time-current').textContent = fmtTime(Number(seekBar.value));
  };
  seekBar.onchange = () => {
    isSeeking = false;
    player.seek(Number(seekBar.value));
  };
  seekBar.onpointercancel = seekBar.onblur = () => { isSeeking = false; };
}

document.addEventListener('keydown', event => {
  if ($('app-view').hidden || event.altKey || event.ctrlKey || event.metaKey ||
      event.target.closest('input, textarea, select, [contenteditable], dialog')) return;
  if (event.key === '/') {
    event.preventDefault();
    if ($('tab-library').hidden) switchTab('library');
    $('search-input').focus();
  } else if (!event.target.closest('button, summary, a')) {
    if (event.code === 'Space') {
      event.preventDefault();
      if (!event.repeat) togglePlayback();
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      player.seek(player.getState().currentTime + (event.key === 'ArrowRight' ? 5 : -5));
    }
  }
});

// Sleep timer controls
bindSleepPresets(val => {
  if (val === 'off') {
    player.sleepTimer.cancel();
    showToast('Sleep timer off');
  } else if (val === 'end-of-track') {
    player.sleepTimer.setEndOfTrack();
    showToast('Sleep timer set to end of track');
  } else {
    const mins = Number(val);
    player.sleepTimer.setMinutes(mins);
    showToast(`Sleep timer set for ${mins} minutes`);
  }
});
$('sleep-custom-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const mins = Number($('sleep-custom-min').value);
  if (Number.isFinite(mins) && mins > 0) {
    player.sleepTimer.setMinutes(mins);
    $('sleep-custom-min').value = '';
    showToast(`Sleep timer set for ${mins} minutes`);
  }
});

// Tick sleep countdown once per second while active
sleepTickTimer = setInterval(() => {
  const sleep = player.sleepTimer.getState();
  if (sleep.active && sleep.mode === 'duration') {
    player.sleepTimer.check();
    renderSleepStatus(player.sleepTimer.getState());
  }
}, 1000);
window.addEventListener('beforeunload', () => {
  if (sleepTickTimer) clearInterval(sleepTickTimer);
});

// ── Boot ──────────────────────────────────────────────────────────────────────
applyOfflineUi();
registerServiceWorker();
bootstrapSession().catch(err => {
  console.error('Could not open library', err);
  if ($('root').ariaBusy === 'true') {
    showView(false);
    status('login-msg', 'Could not open local storage. Please reload to try again.', 'err');
  }
});
