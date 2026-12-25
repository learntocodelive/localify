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
  REPEAT_MODES,
  createMediaSessionController,
  createPlayerEngine,
  resumeAudio,
} from './vendor/player/index.js';
import {
  SYNC_STATES,
  createIndexedDbSyncStore,
  createMemorySyncStore,
  createSyncEngine,
} from './vendor/sync/index.js';

const $ = (id) => document.getElementById(id);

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
let swActive = false;
let activeBlobHandle = null;
let loadGeneration = 0;
let isSeeking = false;
let toastTimer = null;
let sleepTickTimer = null;
let editingPlaylistId = null;
let editingTrackId = null;
let addToPlaylistTrackId = null;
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
function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtCountdown(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00';
  const sec = Math.ceil(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function safeArtworkUrl(track) {
  const artId = track?.artwork_id || track?.artworkId;
  if (typeof artId === 'string' && /^[a-zA-Z0-9._-]+$/.test(artId)) {
    return `/api/v1/artwork/${encodeURIComponent(artId)}`;
  }
  return '/icon.svg';
}

function trackExt(track) {
  const mime = String(track?.media_mime || '').toLowerCase();
  if (mime.includes('mpeg')) return 'mp3';
  if (mime.includes('aac')) return 'aac';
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

function showToast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, ms);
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

// ── Service Worker Messaging ──────────────────────────────────────────────────
function setSwBadge(text, cls = '') {
  const pill = $('sw-pill');
  pill.textContent = text;
  pill.className = `pill ${cls}`.trim();
  const loginSw = $('login-sw-status');
  if (loginSw) loginSw.textContent = text;
}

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
    swReg = await navigator.serviceWorker.register('/sw.js', { type: 'module', scope: '/' });
    swActive = Boolean(navigator.serviceWorker.controller || swReg.active);
    setSwBadge(navigator.serviceWorker.controller ? 'SW: active' : 'SW: ready', navigator.serviceWorker.controller ? 'ok' : 'accent');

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
        downloadManager.setStatus(libraryId, p.mediaId, {
          state: p.state,
          cachedSlices: p.cachedSlices,
          totalSlices: p.totalSlices,
          bytesDone: p.bytesDone,
          totalBytes: p.totalBytes,
        });
      } else if (msg.type === 'LOCALIFY_SW_EVENT' && msg.event?.type === 'slice-cached' && msg.event.mediaId) {
        refreshTrackCacheStatus(msg.event.mediaId).catch(() => {});
      }
    });

    if (navigator.serviceWorker.controller) {
      await sendSwMessage({ type: 'SET_OFFLINE_ONLY', value: settings.offlineOnly });
    }
  } catch (err) {
    setSwBadge('SW: error', 'err');
    console.warn('SW registration failed:', err);
  }
}

// ── Download Manager ──────────────────────────────────────────────────────────
const downloadManager = createDownloadManager({
  concurrency: 2,
  downloadFn: async ({ libraryId: libId, mediaId, upstreamUrl, signal, onProgress }) => {
    if (signal?.aborted) return { ok: false, aborted: true };
    if (!swActive && !navigator.serviceWorker?.controller) {
      return { ok: false, error: 'Service Worker not active yet — reload the page once.' };
    }
    const res = await sendSwMessage({
      type: 'PREFETCH_TRACK',
      libraryId: libId,
      mediaId,
      upstreamUrl,
    });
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
  onProgress: () => {
    renderTracks();
    renderQueueBanner();
    renderSheetCacheBadge();
    updateStorageSummary();
  },
});

async function refreshTrackCacheStatus(mediaId) {
  if (!swActive && !navigator.serviceWorker?.controller) return;
  const res = await sendSwMessage({ type: 'GET_TRACK_STATUS', libraryId, mediaId });
  if (res.ok && res.status) {
    downloadManager.setStatus(libraryId, mediaId, res.status);
  }
}

async function refreshAllCacheStatuses() {
  if (!swActive && !navigator.serviceWorker?.controller) return;
  const res = await sendSwMessage({ type: 'LIST_CACHED_MEDIA', libraryId });
  if (!res.ok || !res.items) return;
  const seen = new Set();
  for (const [mediaId, status] of Object.entries(res.items)) {
    seen.add(mediaId);
    downloadManager.setStatus(libraryId, mediaId, status);
  }
  for (const t of tracks) {
    if (!seen.has(t.media_id)) {
      const cur = downloadManager.getStatus(libraryId, t.media_id);
      if (cur.state !== DOWNLOAD_STATES.FAILED && !cur.active && !cur.queued) {
        downloadManager.setStatus(libraryId, t.media_id, { state: DOWNLOAD_STATES.ABSENT, cachedSlices: 0 });
      }
    }
  }
  renderTracks();
  renderSheetCacheBadge();
  updateStorageSummary();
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
  resolveArtworkUrl: safeArtworkUrl,
});
mediaSession.attach();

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
function renderSyncStatus(snap = syncEngine.getState()) {
  const pill = $('sync-pill');
  if (!pill) return;
  if (snap.conflictCount > 0) {
    pill.textContent = `${snap.conflictCount} conflict${snap.conflictCount === 1 ? '' : 's'}`;
    pill.className = 'pill warn';
  } else if (snap.state === SYNC_STATES.SYNCING) {
    pill.textContent = 'Syncing…';
    pill.className = 'pill accent';
  } else if (!snap.online || snap.state === SYNC_STATES.OFFLINE) {
    pill.textContent = snap.outboxCount > 0 ? `Offline · ${snap.outboxCount} pending` : 'Offline';
    pill.className = 'pill warn';
  } else if (snap.outboxCount > 0) {
    pill.textContent = `${snap.outboxCount} pending`;
    pill.className = 'pill warn';
  } else if (snap.state === SYNC_STATES.ERROR) {
    pill.textContent = 'Sync error';
    pill.className = 'pill err';
  } else {
    pill.textContent = 'Synced';
    pill.className = 'pill ok';
  }

  const banner = $('conflicts-banner');
  if (banner) {
    if (snap.conflictCount > 0) {
      $('conflicts-banner-text').textContent = `${snap.conflictCount} sync conflict${snap.conflictCount === 1 ? '' : 's'} need review`;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }
}

async function hydrateFromReplica() {
  await syncEngine.init();
  const snap = syncEngine.getState();
  if (snap.libraryId) libraryId = snap.libraryId;
  tracks = await syncEngine.getTracks();
  playlists = await syncEngine.getPlaylists();
  playlistItems = await syncEngine.getPlaylistItems();
  currentConflicts = await syncEngine.getConflicts();
  player.setTracks(tracks);
  renderSyncStatus(syncEngine.getState());
  renderPlaylists();
  await renderTracks();
  if (!$('conflicts-modal').hidden) {
    renderConflictsModal();
  }
}

async function triggerSync({ manual = false } = {}) {
  // If we booted offline from the IndexedDB replica, re-hydrate CSRF token on reconnect before mutating
  if (!csrfToken && navigator.onLine !== false) {
    const sess = await api('/auth/session');
    if (sess.ok) {
      csrfToken = sess.data.csrfToken;
      libraryId = sess.data.libraryId || libraryId;
      sessionInfo = sess.data.session;
    } else if (sess.status === 401) {
      csrfToken = null;
      $('app-view').hidden = true;
      $('login-view').hidden = false;
      return { ok: false, status: 401 };
    }
  }

  const res = await syncEngine.sync();
  await hydrateFromReplica();
  await refreshAllCacheStatuses();
  renderPlayer(player.getState());

  if (!res.ok && res.status === 401) {
    csrfToken = null;
    $('app-view').hidden = true;
    $('login-view').hidden = false;
    return res;
  }
  if (manual) {
    if (res.offline) showToast('Offline — changes queued locally.');
    else if (!res.ok) showToast(res.error || 'Sync failed.');
    else if (res.conflictCount > 0) showToast(`Synced with ${res.conflictCount} conflict(s) to resolve.`);
    else showToast('Library synced.');
  }
  return res;
}

function getVisibleRows() {
  let rows;
  if (activePlaylistId) {
    const byId = new Map(tracks.map((t) => [t.id, t]));
    rows = playlistItems
      .filter((pi) => pi.playlist_id === activePlaylistId)
      .sort((a, b) => (Number(a.sort_key) || 0) - (Number(b.sort_key) || 0) || String(a.id).localeCompare(String(b.id)))
      .map((item) => {
        const track = byId.get(item.track_id);
        return track ? { track, item } : null;
      })
      .filter(Boolean);
  } else {
    rows = tracks.map((track) => ({ track, item: null }));
  }

  const q = searchQuery.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter(({ track: t }) => {
    const moods = parseMoodList(t).join(' ');
    const hay = [t.title, t.artist, t.album, t.genre, moods].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });
}

function filteredTracks() {
  return getVisibleRows().map((r) => r.track);
}

function renderPlaylists() {
  const row = $('playlist-row');
  const frag = document.createDocumentFragment();

  const allChip = document.createElement('button');
  allChip.type = 'button';
  allChip.className = `chip${activePlaylistId === null ? ' active' : ''}`;
  allChip.textContent = `All Tracks (${tracks.length})`;
  allChip.addEventListener('click', () => {
    activePlaylistId = null;
    renderPlaylists();
    renderTracks();
  });
  frag.appendChild(allChip);

  for (const pl of playlists) {
    const count = playlistItems.filter((pi) => pi.playlist_id === pl.id).length;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `chip${activePlaylistId === pl.id ? ' active' : ''}`;
    chip.textContent = `${pl.name} (${count})`;
    chip.addEventListener('click', () => {
      activePlaylistId = pl.id;
      renderPlaylists();
      renderTracks();
    });
    frag.appendChild(chip);
  }

  row.replaceChildren(frag);

  const plBar = $('playlist-actions');
  if (activePlaylistId) {
    const pl = playlists.find((p) => p.id === activePlaylistId);
    if (pl) {
      const count = playlistItems.filter((pi) => pi.playlist_id === pl.id).length;
      $('active-playlist-name').textContent = pl.name;
      $('active-playlist-count').textContent = `${count} track${count === 1 ? '' : 's'}`;
      $('active-playlist-desc').textContent = pl.description || '';
      plBar.hidden = false;
      return;
    }
  }
  activePlaylistId = null;
  plBar.hidden = true;
}

async function renderTracks() {
  const listEl = $('track-list');
  const rows = getVisibleRows();
  replicaVisibleRows = rows;
  const visibleTracks = rows.map((r) => r.track);
  const activeTrackId = player.getState().currentTrackId;
  const canReorder = Boolean(activePlaylistId) && !searchQuery.trim();

  if (rows.length === 0) {
    listEl.innerHTML = `<div class="empty-state card"><strong>${tracks.length === 0 ? 'Your library is empty' : 'No matching tracks'}</strong><span class="small">${tracks.length === 0 ? 'Import tracks using the Localify CLI (Milestone 2) and click Sync Now.' : 'Try clearing your search or playlist filter.'}</span></div>`;
    return;
  }

  const frag = document.createDocumentFragment();
  rows.forEach(({ track, item }, idx) => {
    const st = downloadManager.getStatus(libraryId, track.media_id);
    const isPlayingThis = track.id === activeTrackId;
    const row = document.createElement('div');
    row.className = `track-row${isPlayingThis ? ' active' : ''}`;
    row.dataset.trackId = track.id;
    if (item) row.dataset.itemId = item.id;

    // Artwork play button
    const artBtn = document.createElement('button');
    artBtn.type = 'button';
    artBtn.className = 'track-art-btn';
    artBtn.setAttribute('aria-label', `Play ${track.title}`);
    const img = document.createElement('img');
    img.src = safeArtworkUrl(track);
    img.alt = '';
    img.loading = 'lazy';
    artBtn.appendChild(img);
    artBtn.addEventListener('click', () => {
      player.playTrack(track, { queueTracks: visibleTracks });
    });

    // Metadata column
    const info = document.createElement('div');
    info.className = 'track-info';
    info.addEventListener('click', () => {
      player.playTrack(track, { queueTracks: visibleTracks });
    });

    const title = document.createElement('div');
    title.className = 'track-title';
    title.textContent = track.title || 'Untitled Track';

    const sub = document.createElement('div');
    sub.className = 'track-sub';
    sub.textContent = [track.artist || 'Unknown Artist', track.album].filter(Boolean).join(' · ');

    const tags = document.createElement('div');
    tags.className = 'track-tags';
    const badge = document.createElement('span');
    badge.className = `cache-badge ${st.state}`;
    badge.textContent = st.active
      ? st.totalSlices
        ? `SYNC ${st.cachedSlices}/${st.totalSlices}`
        : 'DOWNLOADING'
      : st.queued
        ? 'QUEUED'
        : st.state;
    tags.appendChild(badge);

    if (track.genre) {
      const g = document.createElement('span');
      g.className = 'small muted';
      g.textContent = track.genre;
      tags.appendChild(g);
    }

    info.append(title, sub, tags);

    if (st.active && st.totalSlices && st.totalSlices > 0) {
      const prog = document.createElement('div');
      prog.className = 'mini-progress';
      const fill = document.createElement('span');
      fill.style.width = `${Math.min(100, Math.round((st.cachedSlices / st.totalSlices) * 100))}%`;
      prog.appendChild(fill);
      info.appendChild(prog);
    }

    // Actions column
    const actions = document.createElement('div');
    actions.className = 'track-actions';

    const dur = document.createElement('span');
    dur.className = 'track-dur';
    dur.textContent = fmtTime((Number(track.duration_ms) || 0) / 1000);
    actions.appendChild(dur);

    if (canReorder && item) {
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'btn sm';
      upBtn.textContent = '↑';
      upBtn.title = 'Move up';
      upBtn.setAttribute('aria-label', `Move ${track.title} up`);
      upBtn.disabled = idx === 0;
      upBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const prevKey = idx >= 2 ? Number(rows[idx - 2].item.sort_key) : null;
        const nextKey = Number(rows[idx - 1].item.sort_key);
        await syncEngine.movePlaylistItem(item.id, { prevKey, nextKey });
        await hydrateFromReplica();
        if (navigator.onLine !== false) triggerSync().catch(() => {});
      });

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'btn sm';
      downBtn.textContent = '↓';
      downBtn.title = 'Move down';
      downBtn.setAttribute('aria-label', `Move ${track.title} down`);
      downBtn.disabled = idx === rows.length - 1;
      downBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const prevKey = Number(rows[idx + 1].item.sort_key);
        const nextKey = idx + 2 < rows.length ? Number(rows[idx + 2].item.sort_key) : null;
        await syncEngine.movePlaylistItem(item.id, { prevKey, nextKey });
        await hydrateFromReplica();
        if (navigator.onLine !== false) triggerSync().catch(() => {});
      });

      const rmItemBtn = document.createElement('button');
      rmItemBtn.type = 'button';
      rmItemBtn.className = 'btn danger sm';
      rmItemBtn.textContent = '✕';
      rmItemBtn.title = 'Remove from playlist';
      rmItemBtn.setAttribute('aria-label', `Remove ${track.title} from playlist`);
      rmItemBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await syncEngine.removePlaylistItem(item.id);
        await hydrateFromReplica();
        showToast(`Removed "${track.title}" from playlist.`);
        if (navigator.onLine !== false) triggerSync().catch(() => {});
      });

      actions.append(upBtn, downBtn, rmItemBtn);
    } else {
      const addPlBtn = document.createElement('button');
      addPlBtn.type = 'button';
      addPlBtn.className = 'btn sm';
      addPlBtn.textContent = '+ Pl';
      addPlBtn.title = 'Add to playlist';
      addPlBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openAddToPlaylistModal(track);
      });
      actions.appendChild(addPlBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn sm';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openTrackModal(track);
    });
    actions.appendChild(editBtn);

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = `btn sm${st.state === DOWNLOAD_STATES.COMPLETE ? ' danger' : ''}`;
    if (st.active || st.queued) {
      dlBtn.textContent = 'Cancel';
      dlBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        downloadManager.cancel(libraryId, track.media_id);
      });
    } else if (st.state === DOWNLOAD_STATES.COMPLETE) {
      dlBtn.textContent = 'Remove';
      dlBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await sendSwMessage({ type: 'CLEAR_MEDIA_CACHE', mediaId: track.media_id });
        downloadManager.clearStatus(libraryId, track.media_id);
        renderTracks();
        renderSheetCacheBadge();
        updateStorageSummary();
        showToast(`Removed cached copy of "${track.title}"`);
      });
    } else {
      dlBtn.textContent = st.state === DOWNLOAD_STATES.FAILED ? 'Retry' : 'Download';
      dlBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        downloadManager.downloadTrack({ libraryId, mediaId: track.media_id });
      });
    }
    actions.appendChild(dlBtn);

    row.append(artBtn, info, actions);
    frag.appendChild(row);
  });

  listEl.replaceChildren(frag);
}

// ── Modals: Playlists, Track Editor, Conflict Resolution ──────────────────────
function openPlaylistModal(playlist = null) {
  editingPlaylistId = playlist ? playlist.id : null;
  $('playlist-modal-title').textContent = playlist ? 'Edit Playlist' : 'New Playlist';
  $('pl-name').value = playlist ? playlist.name || '' : '';
  $('pl-desc').value = playlist ? playlist.description || '' : '';
  $('playlist-form-msg').hidden = true;
  $('playlist-modal').hidden = false;
  $('pl-name').focus();
}

function closePlaylistModal() {
  $('playlist-modal').hidden = true;
  editingPlaylistId = null;
}

function openAddToPlaylistModal(track) {
  addToPlaylistTrackId = track.id;
  $('add-pl-track-name').textContent = `${track.title} — ${track.artist || 'Unknown Artist'}`;
  const listEl = $('add-pl-list');
  const frag = document.createDocumentFragment();

  if (playlists.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted small';
    empty.textContent = 'No playlists yet. Create one first.';
    frag.appendChild(empty);
  } else {
    for (const pl of playlists) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'modal-list-item';
      const nameSpan = document.createElement('strong');
      nameSpan.textContent = pl.name;
      const count = playlistItems.filter((i) => i.playlist_id === pl.id).length;
      const countSpan = document.createElement('span');
      countSpan.className = 'muted small';
      countSpan.textContent = `${count} track${count === 1 ? '' : 's'}`;
      btn.append(nameSpan, countSpan);
      btn.addEventListener('click', async () => {
        await syncEngine.addTrackToPlaylist(pl.id, track.id);
        await hydrateFromReplica();
        closeAddToPlaylistModal();
        showToast(`Added "${track.title}" to "${pl.name}".`);
        if (navigator.onLine !== false) triggerSync().catch(() => {});
      });
      frag.appendChild(btn);
    }
  }
  listEl.replaceChildren(frag);
  $('add-to-playlist-modal').hidden = false;
}

function closeAddToPlaylistModal() {
  $('add-to-playlist-modal').hidden = true;
  addToPlaylistTrackId = null;
}

function openTrackModal(track) {
  editingTrackId = track.id;
  $('tr-title').value = track.title || '';
  $('tr-artist').value = track.artist || '';
  $('tr-album').value = track.album || '';
  $('tr-genre').value = track.genre || '';
  $('tr-year').value = track.year ?? '';
  $('tr-bpm').value = track.bpm ?? '';
  $('tr-energy').value = track.energy ?? '';
  $('tr-moods').value = parseMoodList(track).join(', ');
  $('track-form-msg').hidden = true;
  $('track-modal').hidden = false;
  $('tr-title').focus();
}

function closeTrackModal() {
  $('track-modal').hidden = true;
  editingTrackId = null;
}

function formatFieldVal(val) {
  if (val === null || val === undefined || val === '') return '(empty)';
  if (Array.isArray(val)) return val.join(', ') || '(empty)';
  return String(val);
}

function renderConflictsModal() {
  const listEl = $('conflicts-list');
  const frag = document.createDocumentFragment();
  if (currentConflicts.length === 0) {
    const p = document.createElement('div');
    p.className = 'muted small';
    p.textContent = 'No unresolved conflicts.';
    frag.appendChild(p);
    listEl.replaceChildren(frag);
    return;
  }

  for (const c of currentConflicts) {
    const card = document.createElement('div');
    card.className = 'conflict-card';

    const title = document.createElement('strong');
    const entityLabel = c.entityType === 'track' ? 'Track' : 'Playlist';
    title.textContent = `${entityLabel} conflict: ${c.serverSnapshot?.title || c.serverSnapshot?.name || c.entityId}`;
    card.appendChild(title);

    const fields = c.conflictedFields?.length ? c.conflictedFields : Object.keys(c.localPatch || {});
    for (const f of fields) {
      const diff = document.createElement('div');
      diff.className = 'conflict-diff';

      const colKey = f === 'albumArtist' ? 'album_artist' : f === 'moods' ? 'mood_json' : f;
      const localVal = c.localPatch?.[f];
      let serverVal = c.serverSnapshot?.[colKey];
      if (f === 'moods' && typeof serverVal === 'string') {
        try {
          serverVal = JSON.parse(serverVal);
        } catch {
          // keep string
        }
      }

      const mine = document.createElement('div');
      mine.className = 'conflict-side';
      const mineLbl = document.createElement('div');
      mineLbl.className = 'small muted';
      mineLbl.textContent = `Your edit (${f})`;
      const mineVal = document.createElement('div');
      mineVal.textContent = formatFieldVal(localVal);
      mine.append(mineLbl, mineVal);

      const srv = document.createElement('div');
      srv.className = 'conflict-side';
      const srvLbl = document.createElement('div');
      srvLbl.className = 'small muted';
      srvLbl.textContent = `Server (${f})`;
      const srvVal = document.createElement('div');
      srvVal.textContent = formatFieldVal(serverVal);
      srv.append(srvLbl, srvVal);

      diff.append(mine, srv);
      card.appendChild(diff);
    }

    const actions = document.createElement('div');
    actions.className = 'row';
    const keepBtn = document.createElement('button');
    keepBtn.type = 'button';
    keepBtn.className = 'btn primary sm';
    keepBtn.textContent = 'Keep Mine';
    keepBtn.addEventListener('click', async () => {
      await syncEngine.resolveConflict(c.id, 'keep_mine');
      await hydrateFromReplica();
      renderConflictsModal();
      showToast('Applied your version.');
    });

    const useSrvBtn = document.createElement('button');
    useSrvBtn.type = 'button';
    useSrvBtn.className = 'btn sm';
    useSrvBtn.textContent = 'Use Server';
    useSrvBtn.addEventListener('click', async () => {
      await syncEngine.resolveConflict(c.id, 'use_server');
      await hydrateFromReplica();
      renderConflictsModal();
      showToast('Kept server version.');
    });

    actions.append(keepBtn, useSrvBtn);
    card.appendChild(actions);
    frag.appendChild(card);
  }
  listEl.replaceChildren(frag);
}

async function openConflictsModal() {
  currentConflicts = await syncEngine.getConflicts();
  renderConflictsModal();
  $('conflicts-modal').hidden = false;
}

function closeConflictsModal() {
  $('conflicts-modal').hidden = true;
}

function renderQueueBanner() {
  const info = downloadManager.getQueueInfo();
  const banner = $('queue-banner');
  if (info.active === 0 && info.pending === 0) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  $('queue-banner-text').textContent = `Downloading ${info.active} active, ${info.pending} queued…`;
}

function renderSheetCacheBadge() {
  const track = player.getState().currentTrack;
  const pill = $('sheet-cache-pill');
  if (!track) {
    pill.textContent = 'ABSENT';
    pill.className = 'cache-badge ABSENT';
    return;
  }
  const st = downloadManager.getStatus(libraryId, track.media_id);
  pill.textContent = st.active ? 'DOWNLOADING' : st.state;
  pill.className = `cache-badge ${st.state}`;
}

function renderPlayer(snap) {
  const track = snap.currentTrack;
  const isPlaying = snap.state === PLAYER_STATES.PLAYING || snap.state === PLAYER_STATES.PREPARING
    || snap.state === PLAYER_STATES.BUFFERING || snap.state === PLAYER_STATES.RESUMING;

  // Mini bar
  $('mini-title').textContent = track ? track.title || 'Untitled Track' : 'Nothing playing';
  $('mini-artist').textContent = track
    ? track.artist || 'Unknown Artist'
    : 'Select a track to start listening';
  const cover = safeArtworkUrl(track);
  if ($('mini-art').getAttribute('src') !== cover) $('mini-art').src = cover;
  $('mini-play-btn').textContent = isPlaying ? '❚❚' : '▶';

  const pct = snap.duration > 0 ? Math.min(100, (snap.currentTime / snap.duration) * 100) : 0;
  $('mini-progress-fill').style.width = `${pct}%`;

  // Sheet
  $('sheet-state-pill').textContent = snap.state;
  $('sheet-state-pill').className = `pill ${
    snap.state === PLAYER_STATES.PLAYING
      ? 'ok'
      : snap.state === PLAYER_STATES.ERROR || snap.state === PLAYER_STATES.UNAVAILABLE
        ? 'err'
        : snap.state === PLAYER_STATES.WAITING_FOR_NETWORK || snap.state === PLAYER_STATES.NEEDS_USER_GESTURE
          ? 'warn'
          : 'accent'
  }`;

  if ($('sheet-cover').getAttribute('src') !== cover) $('sheet-cover').src = cover;
  $('sheet-title').textContent = track ? track.title || 'Untitled Track' : 'Nothing playing';
  $('sheet-artist').textContent = track
    ? [track.artist || 'Unknown Artist', track.album].filter(Boolean).join(' · ')
    : '—';

  const badgesEl = $('sheet-badges');
  badgesEl.replaceChildren();
  if (track) {
    if (track.genre) {
      const p = document.createElement('span');
      p.className = 'pill';
      p.textContent = track.genre;
      badgesEl.appendChild(p);
    }
    for (const mood of parseMoodList(track).slice(0, 4)) {
      const p = document.createElement('span');
      p.className = 'pill';
      p.textContent = mood;
      badgesEl.appendChild(p);
    }
  }

  const errBanner = $('player-error-banner');
  if (snap.error) {
    errBanner.textContent = snap.error;
    errBanner.hidden = false;
  } else {
    errBanner.hidden = true;
  }

  const seekBar = $('seek-bar');
  if (!isSeeking) {
    seekBar.max = snap.duration > 0 ? String(snap.duration) : '100';
    seekBar.value = String(snap.currentTime || 0);
  }
  $('time-current').textContent = fmtTime(snap.currentTime);
  $('time-total').textContent = fmtTime(snap.duration);

  $('btn-play').textContent = isPlaying ? '❚❚' : '▶';
  $('btn-shuffle').classList.toggle('active', snap.shuffle);
  $('btn-repeat').classList.toggle('active', snap.repeat !== REPEAT_MODES.OFF);
  $('btn-repeat').textContent = snap.repeat === REPEAT_MODES.ONE ? '↻¹' : '↻';
  $('btn-repeat').title = `Repeat: ${snap.repeat}`;
  $('autoplay-toggle').checked = snap.autoplay;

  renderSleepStatus(snap.sleepTimer);
  renderSheetCacheBadge();
  renderQueuePreview(snap);
}

function renderSleepStatus(sleep) {
  const label = $('sleep-status');
  if (!sleep || sleep.mode === 'off') {
    label.textContent = 'Off';
  } else if (sleep.mode === 'end-of-track') {
    label.textContent = 'End of track';
  } else {
    label.textContent = fmtCountdown(sleep.remainingMs);
  }
}

function renderQueuePreview(snap) {
  const el = $('queue-preview');
  $('queue-count').textContent = `${snap.queue.length} track${snap.queue.length === 1 ? '' : 's'}`;
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const frag = document.createDocumentFragment();
  snap.queue.slice(0, 30).forEach((id, idx) => {
    const t = byId.get(id);
    if (!t) return;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `queue-item${idx === snap.currentIndex ? ' current' : ''}`;
    const left = document.createElement('span');
    left.textContent = `${idx === snap.currentIndex ? '▶ ' : ''}${t.title} — ${t.artist || 'Unknown'}`;
    left.style.overflow = 'hidden';
    left.style.textOverflow = 'ellipsis';
    left.style.whiteSpace = 'nowrap';
    const right = document.createElement('span');
    right.className = 'muted small tabular';
    right.textContent = fmtTime((Number(t.duration_ms) || 0) / 1000);
    item.append(left, right);
    item.addEventListener('click', () => player.playTrack(t));
    frag.appendChild(item);
  });
  el.replaceChildren(frag);
}

// ── Offline, Storage & Account Views ──────────────────────────────────────────
async function updateStorageSummary() {
  const complete = tracks.filter((t) => downloadManager.getStatus(libraryId, t.media_id).state === DOWNLOAD_STATES.COMPLETE).length;
  const partial = tracks.filter((t) => downloadManager.getStatus(libraryId, t.media_id).state === DOWNLOAD_STATES.PARTIAL).length;
  $('cached-tracks-count').textContent = `${complete} / ${tracks.length}`;
  $('offline-summary').textContent = `${complete} complete, ${partial} partial, ${tracks.length - complete - partial} not downloaded.`;

  if (navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      const usage = est.usage ?? 0;
      const quota = est.quota ?? 0;
      $('storage-usage').textContent = fmtBytes(usage);
      $('storage-quota').textContent = quota > 0 ? fmtBytes(quota) : '—';
      const pct = quota > 0 ? Math.min(100, (usage / quota) * 100) : 0;
      $('storage-meter-fill').style.width = `${pct}%`;
    } catch {
      $('storage-usage').textContent = 'Unavailable';
    }
  }
  if (navigator.storage?.persisted) {
    try {
      const persisted = await navigator.storage.persisted();
      $('storage-persisted').textContent = persisted ? 'Granted' : 'Not granted';
      $('request-persist-btn').disabled = persisted;
    } catch {
      $('storage-persisted').textContent = 'Unavailable';
    }
  }
}

async function refreshSwStats() {
  const grid = $('sw-stats-grid');
  const res = await sendSwMessage({ type: 'GET_STATS' });
  if (!res.ok || !res.stats) {
    grid.innerHTML = `<div class="stat"><span>Status</span><strong>${esc(res.error || 'SW inactive')}</strong></div>`;
    return;
  }
  const s = res.stats;
  const items = [
    ['Requests', s.requests],
    ['HTTP 206', s.responses206],
    ['HTTP 503 (offline)', s.responses503],
    ['Slice Hits', s.cacheHitSlices],
    ['Slice Misses', s.cacheMissSlices],
    ['Tee Streams', s.teeStreams],
    ['Upstream Requests', s.upstreamRequests],
    ['Upstream Bytes', fmtBytes(s.upstreamBytes)],
    ['Served Bytes', fmtBytes(s.servedBytes)],
  ];
  grid.innerHTML = items
    .map(([k, v]) => `<div class="stat"><span>${esc(k)}</span><strong class="mono tabular">${esc(v)}</strong></div>`)
    .join('');
}

async function loadHealth() {
  const { ok, data } = await api('/health');
  const pill = $('health-pill');
  const loginHealth = $('login-health');
  if (ok && data.ok) {
    const label = `OK · ${String(data.storageProfile || 'storage').toUpperCase()}`;
    pill.textContent = label;
    pill.className = 'pill ok';
    loginHealth.textContent = label;
  } else {
    pill.textContent = ok ? 'Degraded' : 'Offline';
    pill.className = `pill ${ok ? 'warn' : 'err'}`;
    loginHealth.textContent = ok ? 'Instance degraded' : 'Offline';
  }
  $('health-json').textContent = JSON.stringify(data, null, 2);
}

async function loadAccount() {
  if (sessionInfo) {
    $('session-info').textContent = `Device: ${sessionInfo.name} · Library: ${libraryId} · Expires: ${new Date(sessionInfo.expiresAt).toLocaleDateString()}`;
  }
  const [usageRes, devRes] = await Promise.all([api('/usage'), api('/devices')]);

  const usageGrid = $('usage-grid');
  if (usageRes.ok) {
    const u = usageRes.data;
    const rows = [
      ['Storage Used', `${fmtBytes(u.storage.effectiveBytes)} / ${u.storage.capMiB} MiB`],
      ['Uploads Status', u.storage.uploadsBlocked ? 'BLOCKED (90%)' : u.storage.warning ? 'WARN (80%)' : 'OK'],
      [`Writes (${u.period})`, `${u.operations.writeOps} / ${u.operations.writeLimit}`],
      [`Reads (${u.period})`, `${u.operations.readOps} / ${u.operations.readLimit}`],
      ['Egress', fmtBytes(u.operations.egressBytes)],
    ];
    usageGrid.innerHTML = rows
      .map(([k, v]) => `<div class="stat"><span>${esc(k)}</span><strong class="mono tabular">${esc(v)}</strong></div>`)
      .join('');
  } else {
    usageGrid.innerHTML = `<div class="stat"><span>Usage</span><strong>${esc(usageRes.data?.error?.message || 'Unavailable')}</strong></div>`;
  }

  const devList = $('devices-list');
  devList.replaceChildren();
  if (devRes.ok && Array.isArray(devRes.data.devices)) {
    for (const d of devRes.data.devices) {
      const row = document.createElement('div');
      row.className = 'device-row';

      const info = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = d.name || 'Unnamed Device';
      const meta = document.createElement('span');
      meta.className = 'muted mono small';
      const status = d.revokedAt ? 'revoked' : d.current ? 'current' : 'active';
      meta.textContent = ` (${d.kind}, ${status})`;
      info.append(strong, meta);
      row.appendChild(info);

      if (!d.revokedAt) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn danger sm';
        btn.textContent = d.current ? 'Revoke (Sign Out)' : 'Revoke';
        btn.addEventListener('click', async () => {
          const res = await api(`/devices/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
          if (res.ok && d.current) {
            await performClientLogoutCleanup(true);
            await bootstrapSession();
          } else {
            await loadAccount();
          }
        });
        row.appendChild(btn);
      }
      devList.appendChild(row);
    }
  } else {
    const p = document.createElement('div');
    p.className = 'muted small';
    p.textContent = devRes.data?.error?.message || 'Could not load devices.';
    devList.appendChild(p);
  }
}

async function loadLibrary() {
  const errEl = $('library-msg');
  errEl.hidden = true;
  await hydrateFromReplica();
  if (navigator.onLine !== false) {
    await triggerSync();
  } else {
    errEl.textContent = 'Offline — showing local replica.';
    errEl.hidden = false;
  }
}

async function performClientLogoutCleanup(clearCaches) {
  player.stop();
  player.clearPersisted();
  clearCachedLibrarySnapshot();
  await syncEngine.clearAll().catch(() => {});
  tracks = [];
  playlists = [];
  playlistItems = [];
  currentConflicts = [];
  csrfToken = null;
  sessionInfo = null;
  if (clearCaches) {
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
  await hydrateFromReplica();
  const hasReplica = tracks.length > 0 || playlists.length > 0 || syncEngine.getState().cursor !== null;

  const sess = await api('/auth/session');
  if (!sess.ok) {
    // Allow staying in offline view whenever we have a synced IndexedDB replica and are offline
    if (sess.status === 0 && (hasReplica || readCachedLibrarySnapshot())) {
      if (!hasReplica) {
        const cached = readCachedLibrarySnapshot();
        if (cached) {
          libraryId = cached.libraryId || libraryId;
          tracks = cached.tracks || [];
          playlists = cached.playlists || [];
          playlistItems = cached.playlistItems || [];
        }
      }
      $('login-view').hidden = true;
      $('app-view').hidden = false;
      player.setTracks(tracks);
      player.restore();
      renderSyncStatus({ ...syncEngine.getState(), state: SYNC_STATES.OFFLINE, online: false });
      renderPlaylists();
      await renderTracks();
      await refreshAllCacheStatuses();
      return;
    }
    csrfToken = null;
    sessionInfo = null;
    $('app-view').hidden = true;
    $('login-view').hidden = false;
    if (pendingPairCode) {
      const loginMsg = $('login-msg');
      loginMsg.textContent = 'Sign in to review and approve your pending agent pairing request.';
      loginMsg.className = 'inline-msg';
      loginMsg.hidden = false;
    }
    return;
  }
  csrfToken = sess.data.csrfToken;
  libraryId = sess.data.libraryId || libraryId || 'default';
  sessionInfo = sess.data.session;
  $('login-view').hidden = true;
  $('app-view').hidden = false;

  await hydrateFromReplica();
  player.restore();
  renderPlayer(player.getState());
  await triggerSync();
  loadAccount().catch(() => {});
  updateStorageSummary();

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
  $('offline-only-toggle').checked = settings.offlineOnly;
  $('offline-pill').hidden = !settings.offlineOnly;
  $('blob-fallback-toggle').checked = settings.blobFallback;
}

function switchTab(tabName) {
  for (const btn of document.querySelectorAll('.nav-tab')) {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  }
  $('tab-library').hidden = tabName !== 'library';
  $('tab-offline').hidden = tabName !== 'offline';
  $('tab-account').hidden = tabName !== 'account';
  if (tabName === 'offline') {
    updateStorageSummary();
    refreshSwStats();
  } else if (tabName === 'account') {
    loadAccount();
  }
}

function openSheet() {
  $('player-sheet').hidden = false;
  document.body.classList.add('sheet-open');
  renderPlayer(player.getState());
}

function closeSheet() {
  $('player-sheet').hidden = true;
  document.body.classList.remove('sheet-open');
}

function enqueueDownloadAll() {
  const items = tracks.map((t) => ({ libraryId, mediaId: t.media_id }));
  const res = downloadManager.downloadAll(items);
  if (res.added === 0) showToast('All tracks are already downloaded or queued.');
  else showToast(`Queued ${res.added} track${res.added === 1 ? '' : 's'} for offline caching.`);
}

// Tabs
for (const btn of document.querySelectorAll('.nav-tab')) {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
}

// Login
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('login-msg');
  const submit = $('login-submit');
  submit.disabled = true;
  msg.hidden = true;

  const recoveryKey = $('recovery-key').value.trim();
  const res = await api('/auth/login', {
    method: 'POST',
    body: { recoveryKey, deviceName: navigator.platform || 'Browser' },
  });
  submit.disabled = false;

  if (!res.ok) {
    msg.textContent = res.data?.error?.message || `Sign-in failed (HTTP ${res.status})`;
    msg.className = 'inline-msg err';
    msg.hidden = false;
    return;
  }
  $('recovery-key').value = '';
  csrfToken = res.data.csrfToken;
  await bootstrapSession();
});

// Library controls
$('search-input').addEventListener('input', (e) => {
  searchQuery = e.target.value;
  renderTracks();
});
$('sync-now-btn').addEventListener('click', () => triggerSync({ manual: true }));
$('sync-pill').addEventListener('click', () => {
  if (syncEngine.getState().conflictCount > 0) openConflictsModal();
  else triggerSync({ manual: true });
});
$('open-conflicts-btn').addEventListener('click', () => openConflictsModal());
$('new-playlist-btn').addEventListener('click', () => openPlaylistModal(null));
$('edit-playlist-btn').addEventListener('click', () => {
  const pl = playlists.find((p) => p.id === activePlaylistId);
  if (pl) openPlaylistModal(pl);
});
$('delete-playlist-btn').addEventListener('click', async () => {
  const pl = playlists.find((p) => p.id === activePlaylistId);
  if (!pl) return;
  if (!confirm(`Delete playlist "${pl.name}"?`)) return;
  await syncEngine.deletePlaylist(pl.id);
  activePlaylistId = null;
  await hydrateFromReplica();
  showToast(`Deleted playlist "${pl.name}".`);
  if (navigator.onLine !== false) triggerSync().catch(() => {});
});
$('download-all-btn').addEventListener('click', enqueueDownloadAll);
$('download-playlist-btn').addEventListener('click', () => {
  if (!activePlaylistId) return;
  const visible = filteredTracks();
  const items = visible.map((t) => ({ libraryId, mediaId: t.media_id }));
  const res = downloadManager.downloadPlaylist(items);
  showToast(res.added > 0 ? `Queued ${res.added} playlist track(s).` : 'Playlist already downloaded.');
});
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
  const msg = $('playlist-form-msg');
  msg.hidden = true;
  if (!name) {
    msg.textContent = 'Playlist name is required.';
    msg.hidden = false;
    return;
  }
  try {
    if (editingPlaylistId) {
      await syncEngine.patchPlaylist(editingPlaylistId, { name, description });
      showToast(`Updated "${name}".`);
    } else {
      const created = await syncEngine.createPlaylist({ name, description });
      activePlaylistId = created.playlist.id;
      showToast(`Created playlist "${name}".`);
    }
    closePlaylistModal();
    await hydrateFromReplica();
    if (navigator.onLine !== false) triggerSync().catch(() => {});
  } catch (err) {
    msg.textContent = err?.message || 'Failed to save playlist.';
    msg.hidden = false;
  }
});

// Add to playlist modal wiring
$('add-pl-modal-close').addEventListener('click', closeAddToPlaylistModal);

// Track editor modal wiring
$('track-modal-close').addEventListener('click', closeTrackModal);
$('track-modal-cancel').addEventListener('click', closeTrackModal);
$('track-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!editingTrackId) return;
  const msg = $('track-form-msg');
  msg.hidden = true;
  const title = $('tr-title').value.trim();
  if (!title) {
    msg.textContent = 'Title is required.';
    msg.hidden = false;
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
    await syncEngine.patchTrack(editingTrackId, patch);
    closeTrackModal();
    await hydrateFromReplica();
    showToast(`Saved "${title}".`);
    if (navigator.onLine !== false) triggerSync().catch(() => {});
  } catch (err) {
    msg.textContent = err?.message || 'Failed to save track.';
    msg.hidden = false;
  }
});

$('track-delete-btn').addEventListener('click', async () => {
  if (!editingTrackId) return;
  const track = tracks.find((t) => t.id === editingTrackId);
  if (!confirm(`Delete track "${track?.title || 'this track'}"?`)) return;
  await syncEngine.deleteTrack(editingTrackId);
  closeTrackModal();
  await hydrateFromReplica();
  showToast(`Deleted "${track?.title || 'track'}".`);
  if (navigator.onLine !== false) triggerSync().catch(() => {});
});

// Conflicts modal wiring
$('conflicts-modal-close').addEventListener('click', closeConflictsModal);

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
  showToast(settings.offlineOnly ? 'Offline-Only Mode enabled' : 'Offline-Only Mode disabled');
});

$('blob-fallback-toggle').addEventListener('change', (e) => {
  settings.blobFallback = e.target.checked;
  saveSettings();
  applyOfflineUi();
  showToast(settings.blobFallback ? 'Blob URL fallback enabled' : 'Using direct SW 206 streaming');
});

$('offline-download-all-btn').addEventListener('click', enqueueDownloadAll);
$('offline-cancel-btn').addEventListener('click', () => {
  const n = downloadManager.cancelAll();
  showToast(`Cancelled ${n} download(s).`);
});
$('clear-cache-btn').addEventListener('click', async () => {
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
  const msg = $('storage-msg');
  if (!navigator.storage?.persist) {
    msg.textContent = 'Persistent storage API is not supported in this browser.';
    msg.className = 'inline-msg err';
    msg.hidden = false;
    return;
  }
  const granted = await navigator.storage.persist();
  msg.textContent = granted
    ? 'Persistent storage granted — cached songs are protected from eviction.'
    : 'Browser declined persistent storage for now (try installing the PWA to your home screen).';
  msg.className = `inline-msg ${granted ? 'ok' : ''}`;
  msg.hidden = false;
  await updateStorageSummary();
});

$('refresh-stats-btn').addEventListener('click', () => refreshSwStats());

// Account controls
function formatPairCodeInput(raw) {
  const cleaned = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (cleaned.length > 4) return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  return cleaned;
}

function setPairMsg(text, kind = '') {
  const el = $('pair-msg');
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = text;
  el.className = `inline-msg${kind ? ` ${kind}` : ''}`;
  el.hidden = false;
}

function renderPairingPreview(pairing) {
  activePairing = pairing;
  const preview = $('pair-preview');
  if (!pairing) {
    preview.hidden = true;
    $('pair-scopes-list').replaceChildren();
    return;
  }

  $('pair-device-name').textContent = pairing.deviceName || 'Agent CLI';
  $('pair-preview-code').textContent = pairing.userCode || '';
  const secsLeft = Math.max(0, Math.round((Number(pairing.expiresAt) - Date.now()) / 1000));
  const mins = Math.floor(secsLeft / 60);
  const secs = secsLeft % 60;
  $('pair-expires').textContent = secsLeft > 0
    ? `Expires in ${mins}:${String(secs).padStart(2, '0')} (${new Date(pairing.expiresAt).toLocaleTimeString()})`
    : 'Expired';

  const scopesEl = $('pair-scopes-list');
  const frag = document.createDocumentFragment();
  const requested = Array.isArray(pairing.requestedScopes) ? pairing.requestedScopes : [];
  for (const scope of requested) {
    const isSensitive = SENSITIVE_SCOPE_SET.has(scope);
    const label = document.createElement('label');
    label.className = `pair-scope-row${isSensitive ? ' sensitive' : ''}`;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = scope;
    cb.dataset.scope = scope;
    // Least privilege: sensitive scopes are ALWAYS unchecked by default
    cb.checked = !isSensitive;

    const meta = document.createElement('div');
    meta.className = 'pair-scope-meta';

    const head = document.createElement('div');
    head.className = 'pair-scope-head';

    const name = document.createElement('span');
    name.className = 'mono small';
    name.textContent = scope;
    head.appendChild(name);

    if (isSensitive) {
      const caution = document.createElement('span');
      caution.className = 'pair-caution';
      caution.textContent = 'Sensitive · Caution';
      head.appendChild(caution);
    }

    const desc = document.createElement('div');
    desc.className = 'muted small';
    desc.textContent = SCOPE_DESCRIPTIONS[scope] || 'Requested permission scope.';

    meta.append(head, desc);
    label.append(cb, meta);
    frag.appendChild(label);
  }
  scopesEl.replaceChildren(frag);
  preview.hidden = false;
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
  const approvedScopes = [];
  if (approve) {
    for (const cb of document.querySelectorAll('#pair-scopes-list input[type="checkbox"]:checked')) {
      approvedScopes.push(cb.value);
    }
    if (approvedScopes.length === 0) {
      setPairMsg('Select at least one scope to approve, or click Deny.', 'err');
      return;
    }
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
    const ok = confirm(
      `You have ${st.outboxCount} unsynced change(s) and ${st.conflictCount} conflict(s). Logging out will clear them from this device. Continue?`,
    );
    if (!ok) return;
  }
  const clearCaches = $('logout-clear-cache').checked;
  await api('/auth/logout', { method: 'POST' });
  await performClientLogoutCleanup(clearCaches);
  await bootstrapSession();
});

// Mini-player & Full-screen sheet controls
$('mini-expand-btn').addEventListener('click', openSheet);
$('sheet-close-btn').addEventListener('click', closeSheet);
$('mini-play-btn').addEventListener('click', () => player.togglePlayPause());
$('mini-next-btn').addEventListener('click', () => player.next());

$('btn-play').addEventListener('click', () => player.togglePlayPause());
$('btn-prev').addEventListener('click', () => player.previous());
$('btn-next').addEventListener('click', () => player.next());
$('btn-shuffle').addEventListener('click', () => player.toggleShuffle());
$('btn-repeat').addEventListener('click', () => player.cycleRepeat());
$('autoplay-toggle').addEventListener('change', (e) => player.setAutoplay(e.target.checked));

const seekBar = $('seek-bar');
seekBar.addEventListener('input', () => {
  isSeeking = true;
  $('time-current').textContent = fmtTime(Number(seekBar.value));
});
seekBar.addEventListener('change', () => {
  isSeeking = false;
  player.seek(Number(seekBar.value));
});

// Sleep timer controls
for (const btn of document.querySelectorAll('[data-sleep]')) {
  btn.addEventListener('click', () => {
    const val = btn.dataset.sleep;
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
}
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
await registerServiceWorker();
loadHealth();
await bootstrapSession();
