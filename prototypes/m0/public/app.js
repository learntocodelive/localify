/**
 * Localify Milestone 0 Prototype — Client Driver
 * Tests:
 *  - ES-module Service Worker serving synthetic HTTP 206 over 1 MiB Cache Storage slices
 *  - Progressive playback + offline seeking + zero-cloud-request replay verification
 *  - Persistent <audio> state machine + Media Session API + lock-screen auto-advance
 *  - Optional Blob URL fallback when fully cached
 */

const LIBRARY_ID = 'm0';
const $ = (id) => document.getElementById(id);

const audio = $('audio');
const swBadge = $('sw-badge');
const eventLog = $('event-log');
const trackListEl = $('track-list');
const seekBar = $('seek-bar');

let tracks = [];
let trackStatuses = new Map();
let activeIndex = -1;
let playGeneration = 0;
let activeBlobUrl = null;
let playerState = 'IDLE';
let lastPositionUpdate = 0;
let logLines = [];

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function log(tag, message) {
  const ts = new Date().toISOString().slice(11, 23);
  const vis = document.visibilityState === 'hidden' ? 'bg' : 'fg';
  const line = `[${ts} ${vis}] [${tag}] ${message}`;
  logLines.push(line);
  if (logLines.length > 200) logLines = logLines.slice(-200);
  eventLog.textContent = logLines.join('\n');
  eventLog.scrollTop = eventLog.scrollHeight;
}

function setPlayerState(next) {
  playerState = next;
  $('np-state').textContent = next;
}

function revokeBlobUrl() {
  if (activeBlobUrl) {
    URL.revokeObjectURL(activeBlobUrl);
    activeBlobUrl = null;
  }
}

async function swRpc(payload, timeoutMs = 30000) {
  const reg = await navigator.serviceWorker.ready;
  const controller = navigator.serviceWorker.controller || reg.active;
  if (!controller) throw new Error('No active Service Worker controller');
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => reject(new Error(`SW RPC timeout: ${payload.type}`)), timeoutMs);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data);
    };
    controller.postMessage(payload, [channel.port2]);
  });
}

async function registerSW() {
  if (!('serviceWorker' in navigator)) {
    swBadge.textContent = 'SW unsupported';
    swBadge.className = 'badge badge-err';
    log('SW', 'Service Workers are not supported in this browser.');
    return false;
  }

  navigator.serviceWorker.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg?.type === 'M0_SW_EVENT' && msg.event) {
      const e = msg.event;
      const info = Object.entries(e)
        .filter(([k]) => k !== 'type' && k !== 'ts')
        .map(([k, v]) => `${k}=${v}`)
        .join(' ');
      log(`SW:${e.type}`, info);
      if (e.type === 'slice-cached' || e.type === 'offline-toggle') {
        refreshStats();
        refreshStatuses();
      }
    }
  });

  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { type: 'module' });
    log('SW', `Registered /sw.js (scope: ${reg.scope})`);
    await navigator.serviceWorker.ready;

    // Wait briefly if first load hasn't claimed this client yet
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
        setTimeout(resolve, 2000);
      });
    }

    if (navigator.serviceWorker.controller) {
      swBadge.textContent = 'SW active (1 MiB slices)';
      swBadge.className = 'badge badge-ok';
      log('SW', 'Controller active and intercepting /local-media/*');
      return true;
    }
    swBadge.textContent = 'Reload to activate SW';
    swBadge.className = 'badge badge-warn';
    log('SW', 'SW installed but not controlling this tab yet — reload once if needed.');
    return false;
  } catch (err) {
    swBadge.textContent = 'SW error';
    swBadge.className = 'badge badge-err';
    log('SW', `Registration failed: ${err.message}`);
    return false;
  }
}

async function refreshStorageEstimate() {
  if (!navigator.storage?.estimate) {
    $('st-storage').textContent = 'n/a';
    return;
  }
  const est = await navigator.storage.estimate();
  const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
  $('st-storage').textContent = `${fmtBytes(est.usage || 0)} (${persisted ? 'persisted' : 'best-effort'})`;
}

async function refreshStats() {
  try {
    const res = await swRpc({ type: 'GET_STATS' });
    if (!res?.ok) return;
    const s = res.stats;
    $('st-upstream-reqs').textContent = String(s.upstreamRequests);
    $('st-upstream-bytes').textContent = fmtBytes(s.upstreamBytes);
    $('st-hits').textContent = String(s.cacheHitSlices);
    $('st-misses').textContent = String(s.cacheMissSlices);
    $('st-coalesced').textContent = String(s.coalescedRequests);
    $('st-redundant').textContent = `${(s.redundantRatio * 100).toFixed(1)}%`;
    $('st-codes').textContent = `${s.responses206} / ${s.responses416} / ${s.responses503}`;
  } catch {
    // SW not ready yet
  }
}

async function refreshStatuses() {
  for (const t of tracks) {
    try {
      const res = await swRpc({ type: 'GET_TRACK_STATUS', libraryId: LIBRARY_ID, mediaId: t.id });
      if (res?.ok) trackStatuses.set(t.id, res.status);
    } catch {
      // Ignore
    }
  }
  renderTracks();
}

function renderTracks() {
  trackListEl.innerHTML = '';
  tracks.forEach((t, idx) => {
    const st = trackStatuses.get(t.id);
    const totalSlices = st?.totalSlices ?? t.slices1MiB;
    const cachedSet = new Set(st?.cachedSlices ?? []);
    const stateLabel = st?.state ?? 'ABSENT';

    const row = document.createElement('div');
    row.className = `track-row${idx === activeIndex ? ' active' : ''}`;

    const info = document.createElement('div');
    info.className = 'track-info';
    info.innerHTML = `
      <div class="track-title">${idx + 1}. ${t.title}</div>
      <div class="muted small mono">${fmtTime(t.durationMs / 1000)} · ${fmtBytes(t.bytes)} · ${stateLabel}</div>
    `;

    const slicesDiv = document.createElement('div');
    slicesDiv.className = 'slices';
    for (let i = 0; i < totalSlices; i += 1) {
      const pill = document.createElement('span');
      pill.className = `slice-pill${cachedSet.has(i) ? ' cached' : ''}`;
      pill.textContent = `S${i}`;
      slicesDiv.appendChild(pill);
    }
    info.appendChild(slicesDiv);

    const actions = document.createElement('div');
    actions.className = 'btn-row';

    const playBtn = document.createElement('button');
    playBtn.className = 'btn btn-primary';
    playBtn.type = 'button';
    playBtn.textContent = idx === activeIndex && !audio.paused ? 'Pause' : 'Play';
    playBtn.addEventListener('click', () => {
      if (idx === activeIndex && !audio.paused) {
        audio.pause();
      } else {
        playTrack(idx);
      }
    });

    const dlBtn = document.createElement('button');
    dlBtn.className = 'btn';
    dlBtn.type = 'button';
    dlBtn.textContent = stateLabel === 'COMPLETE' ? 'Cached' : 'Cache All';
    dlBtn.addEventListener('click', async () => {
      log('PREFETCH', `Caching full track ${t.id}…`);
      const res = await swRpc({
        type: 'PREFETCH_TRACK',
        libraryId: LIBRARY_ID,
        mediaId: t.id,
        upstreamUrl: t.upstreamUrl,
      });
      log('PREFETCH', `${t.id}: ${res?.ok ? res.result.state : res?.error}`);
      await refreshStatuses();
      await refreshStats();
      await refreshStorageEstimate();
    });

    actions.append(playBtn, dlBtn);
    row.append(info, actions);
    trackListEl.appendChild(row);
  });
}

function updateMediaSessionMetadata(track) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album,
      artwork: [
        { src: new URL(track.coverUrl, location.origin).href, sizes: '512x512', type: 'image/webp' },
      ],
    });
  } catch (err) {
    log('MEDIA_SESSION', `Metadata error: ${err.message}`);
  }
}

function updatePositionState(force = false) {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  const now = performance.now();
  if (!force && now - lastPositionUpdate < 1000) return;
  if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
  lastPositionUpdate = now;
  try {
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: audio.playbackRate || 1,
      position: Math.min(audio.duration, Math.max(0, audio.currentTime)),
    });
  } catch {
    // Some browsers reject position > duration during track switches
  }
}

function setupMediaSession() {
  if (!('mediaSession' in navigator)) {
    $('ms-status').textContent = 'Media Session: unsupported';
    return;
  }
  $('ms-status').textContent = 'Media Session: wired';
  const safeSet = (action, handler) => {
    try {
      navigator.mediaSession.setActionHandler(action, (details) => {
        log('LOCKSCREEN', `action=${action}${details?.seekTime !== undefined ? ` seekTime=${details.seekTime.toFixed(1)}` : ''}`);
        handler(details);
      });
    } catch {
      // Unsupported action on this browser
    }
  };
  safeSet('play', () => audio.play().catch((e) => log('PLAY', e.message)));
  safeSet('pause', () => audio.pause());
  safeSet('stop', () => {
    audio.pause();
    audio.currentTime = 0;
  });
  safeSet('previoustrack', () => playAdjacent(-1));
  safeSet('nexttrack', () => playAdjacent(1));
  safeSet('seekbackward', (d) => {
    audio.currentTime = Math.max(0, audio.currentTime - (d?.seekOffset || 10));
    updatePositionState(true);
  });
  safeSet('seekforward', (d) => {
    audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + (d?.seekOffset || 10));
    updatePositionState(true);
  });
  safeSet('seekto', (d) => {
    if (d?.seekTime !== undefined) {
      audio.currentTime = d.seekTime;
      updatePositionState(true);
    }
  });
}

async function playTrack(idx, { reason = 'user' } = {}) {
  if (idx < 0 || idx >= tracks.length) return;
  const gen = ++playGeneration;
  activeIndex = idx;
  const track = tracks[idx];

  setPlayerState('PREPARING');
  $('np-title').textContent = track.title;
  $('np-artist').textContent = `${track.artist} · ${track.album}`;
  $('np-cover').src = track.coverUrl;
  updateMediaSessionMetadata(track);
  renderTracks();

  const startTs = performance.now();
  let src = `${track.virtualUrl}?src=${encodeURIComponent(track.upstreamUrl)}`;
  let sourceLabel = `SW virtual URL: ${track.virtualUrl}`;

  revokeBlobUrl();
  if ($('blob-toggle').checked) {
    const assembled = await swRpc({ type: 'ASSEMBLE_BLOB', libraryId: LIBRARY_ID, mediaId: track.id });
    if (gen !== playGeneration) return;
    if (assembled?.ok && assembled.blob) {
      activeBlobUrl = URL.createObjectURL(assembled.blob);
      src = activeBlobUrl;
      sourceLabel = `Blob URL fallback (${fmtBytes(assembled.totalBytes)})`;
    } else {
      log('BLOB', `Fallback unavailable (${assembled?.error || 'not cached'}), using SW virtual URL.`);
    }
  }

  $('np-source').textContent = sourceLabel;
  audio.src = src;
  audio.load();

  log('PLAYER', `Loading #${idx + 1} ${track.id} (${reason}) via ${activeBlobUrl ? 'blob' : 'sw-range'}`);

  try {
    await audio.play();
    if (gen !== playGeneration) return;
    const elapsedMs = (performance.now() - startTs).toFixed(0);
    log('PLAYER', `Started #${idx + 1} ${track.id} in ${elapsedMs} ms`);
  } catch (err) {
    if (gen !== playGeneration) return;
    setPlayerState('ERROR');
    log('PLAYER', `play() rejected for ${track.id}: ${err.name}: ${err.message}`);
    return;
  }

  // Opportunistically prefetch remaining slices of active track + slice 0 of next track
  if ($('prefetch-toggle').checked && !$('offline-toggle').checked) {
    swRpc({
      type: 'PREFETCH_TRACK',
      libraryId: LIBRARY_ID,
      mediaId: track.id,
      upstreamUrl: track.upstreamUrl,
    }).catch(() => {});

    const nextIdx = (idx + 1) % tracks.length;
    if (nextIdx !== idx) {
      const nextTrack = tracks[nextIdx];
      swRpc({
        type: 'PREFETCH_TRACK',
        libraryId: LIBRARY_ID,
        mediaId: nextTrack.id,
        upstreamUrl: nextTrack.upstreamUrl,
        maxSlices: 1,
      }).catch(() => {});
    }
  }
}

function playAdjacent(delta, reason = 'user') {
  if (tracks.length === 0) return;
  const next = activeIndex === -1 ? 0 : (activeIndex + delta + tracks.length) % tracks.length;
  playTrack(next, { reason });
}

// ── Automated In-Browser SW Range Probe Suite ─────────────────────────────────
function setProbeBanner(status, title, detail = '') {
  const banner = $('probe-banner');
  banner.hidden = false;
  banner.className = `probe-banner ${status}`;
  $('probe-title').textContent = title;
  $('probe-detail').textContent = detail;
}

async function runSwProbes() {
  const btn = $('btn-run-probes');
  if (tracks.length === 0) {
    setProbeBanner('fail', 'Probes cannot run', 'Track manifest has not loaded yet.');
    log('PROBE', 'FAIL: tracks manifest empty');
    return;
  }
  if (!navigator.serviceWorker?.controller) {
    setProbeBanner('fail', 'Service Worker not active yet', 'Reload the page once and try again.');
    log('PROBE', 'FAIL: no active Service Worker controller');
    return;
  }

  const target = tracks[tracks.length - 1]; // multi-slice Track 3
  const vUrl = `${target.virtualUrl}?src=${encodeURIComponent(target.upstreamUrl)}`;
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };

  const t0 = performance.now();
  btn.disabled = true;
  btn.textContent = 'Running Probes…';
  setProbeBanner('running', 'Running SW Range probes (1/4)…', `Checking Safari-style bytes=0-1 probe on ${target.id}`);
  log('PROBE', `Starting automated SW Range probe suite on ${target.id} (${fmtBytes(target.bytes)})…`);
  try {
    // 1. Cold slice-0 probe (Safari-style bytes=0-1)
    const r0 = await fetch(vUrl, { headers: { Range: 'bytes=0-1' } });
    assert(r0.status === 206, `Expected 206 for bytes=0-1, got ${r0.status}`);
    assert(r0.headers.get('accept-ranges') === 'bytes', 'Missing Accept-Ranges: bytes');
    assert(r0.headers.get('content-range') === `bytes 0-1/${target.bytes}`, `Bad Content-Range: ${r0.headers.get('content-range')}`);
    assert((await r0.arrayBuffer()).byteLength === 2, 'Expected 2 bytes');
    log('PROBE', 'PASS: Safari-style bytes=0-1 probe -> 206');

    // 2. Full download via open-ended Range (Chrome-style bytes=0-)
    setProbeBanner('running', 'Running SW Range probes (2/4)…', `Streaming full ${fmtBytes(target.bytes)} & verifying SHA-256 (may take a few seconds if uncached)`);
    const rFull = await fetch(vUrl, { headers: { Range: 'bytes=0-' } });
    assert(rFull.status === 206, `Expected 206 for bytes=0-, got ${rFull.status}`);
    const fullBuf = new Uint8Array(await rFull.arrayBuffer());
    assert(fullBuf.byteLength === target.bytes, `Expected ${target.bytes} bytes, got ${fullBuf.byteLength}`);
    const hashBuf = await crypto.subtle.digest('SHA-256', fullBuf);
    const hashHex = [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    assert(hashHex === target.sha256, `SHA-256 mismatch! Got ${hashHex}, expected ${target.sha256}`);
    log('PROBE', `PASS: Full progressive 206 stream SHA-256 matches fixture (${hashHex.slice(0, 12)}…)`);

    // 3. Zero-cloud-request verification for cross-slice seek
    setProbeBanner('running', 'Running SW Range probes (3/4)…', 'Verifying cross-slice 206, HEAD, 416, and 0 upstream requests while cached');
    const before = (await swRpc({ type: 'GET_STATS' })).stats.upstreamRequests;
    const crossStart = 1024 * 1024 - 128;
    const crossEnd = 1024 * 1024 + 255;
    const rCross = await fetch(vUrl, { headers: { Range: `bytes=${crossStart}-${crossEnd}` } });
    assert(rCross.status === 206, `Expected 206 for cross-slice range, got ${rCross.status}`);
    const crossBuf = new Uint8Array(await rCross.arrayBuffer());
    assert(crossBuf.byteLength === crossEnd - crossStart + 1, 'Bad cross-slice byte count');
    assert(crossBuf.every((b, i) => b === fullBuf[crossStart + i]), 'Cross-slice byte mismatch');

    // 4. HEAD request
    const rHead = await fetch(vUrl, { method: 'HEAD' });
    assert(rHead.status === 200, `Expected 200 for HEAD, got ${rHead.status}`);
    assert(rHead.headers.get('content-length') === String(target.bytes), 'Bad HEAD Content-Length');

    // 5. Invalid Range -> 416
    const r416 = await fetch(vUrl, { headers: { Range: `bytes=${target.bytes + 500}-` } });
    assert(r416.status === 416, `Expected 416, got ${r416.status}`);
    assert(r416.headers.get('content-range') === `bytes */${target.bytes}`, 'Bad 416 Content-Range');

    const after = (await swRpc({ type: 'GET_STATS' })).stats.upstreamRequests;
    assert(after === before, `Expected 0 upstream requests while cached, saw ${after - before}`);
    log('PROBE', 'PASS: Cross-slice 206, HEAD, 416, and 0 upstream requests while cached!');

    // 6. Offline-only seek check
    setProbeBanner('running', 'Running SW Range probes (4/4)…', 'Testing offline-only seeking on cached slices');
    await swRpc({ type: 'SET_OFFLINE_ONLY', value: true });
    const rOff = await fetch(vUrl, { headers: { Range: `bytes=${target.bytes - 512}-` } });
    assert(rOff.status === 206, `Expected 206 offline, got ${rOff.status}`);
    assert((await rOff.arrayBuffer()).byteLength === 512, 'Bad offline suffix read');
    await swRpc({ type: 'SET_OFFLINE_ONLY', value: $('offline-toggle').checked });
    log('PROBE', 'PASS: Offline-only seeking verified. ALL SW PROBES PASSED!');

    const elapsedMs = (performance.now() - t0).toFixed(0);
    const ts = new Date().toLocaleTimeString();
    setProbeBanner(
      'pass',
      `ALL 4 SW PROBES PASSED (${elapsedMs} ms at ${ts})`,
      `bytes=0-1 (206) · SHA-256 ${hashHex.slice(0, 12)}… · cross-slice/HEAD/416 with 0 cloud reqs · offline seek OK`,
    );
  } catch (err) {
    setProbeBanner('fail', 'SW Range probe failed', err.message || String(err));
    log('PROBE', `FAIL: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run SW Range Probes';
    await refreshStats();
    await refreshStatuses();
    await refreshStorageEstimate();
  }
}

// ── Event wiring ──────────────────────────────────────────────────────────────
audio.addEventListener('waiting', () => setPlayerState('BUFFERING'));
audio.addEventListener('playing', () => {
  setPlayerState('PLAYING');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  updatePositionState(true);
  renderTracks();
});
audio.addEventListener('pause', () => {
  if (playerState !== 'ADVANCING' && playerState !== 'PREPARING') setPlayerState('PAUSED');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  updatePositionState(true);
  renderTracks();
});
audio.addEventListener('timeupdate', () => {
  $('time-cur').textContent = fmtTime(audio.currentTime);
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    $('time-dur').textContent = fmtTime(audio.duration);
    if (!seekBar.matches(':active')) {
      seekBar.value = String((audio.currentTime / audio.duration) * 100);
    }
  }
  updatePositionState(false);
});
audio.addEventListener('ended', () => {
  log('PLAYER', `ended event for track #${activeIndex + 1} (${tracks[activeIndex]?.id})`);
  if ($('autoplay-toggle').checked) {
    setPlayerState('ADVANCING');
    playAdjacent(1, 'auto-advance');
  } else {
    setPlayerState('IDLE');
  }
});
audio.addEventListener('error', () => {
  setPlayerState('ERROR');
  log('AUDIO_ERR', `code=${audio.error?.code} message=${audio.error?.message || 'unknown'}`);
});
document.addEventListener('visibilitychange', () => {
  log('VISIBILITY', `visibilityState=${document.visibilityState} paused=${audio.paused} t=${audio.currentTime.toFixed(1)}s`);
});

seekBar.addEventListener('input', () => {
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    audio.currentTime = (Number(seekBar.value) / 100) * audio.duration;
    log('SEEK', `User seeked to ${audio.currentTime.toFixed(1)}s`);
    updatePositionState(true);
  }
});

$('btn-prev').addEventListener('click', () => playAdjacent(-1));
$('btn-next').addEventListener('click', () => playAdjacent(1));
$('btn-back10').addEventListener('click', () => { audio.currentTime = Math.max(0, audio.currentTime - 10); });
$('btn-fwd10').addEventListener('click', () => { audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + 10); });
$('btn-end').addEventListener('click', () => {
  if (Number.isFinite(audio.duration) && audio.duration > 3) {
    audio.currentTime = audio.duration - 3;
    log('SEEK', `Jumped to 3s before end (${audio.currentTime.toFixed(1)}s)`);
  }
});
$('btn-play').addEventListener('click', () => {
  if (activeIndex === -1) playTrack(0);
  else if (audio.paused) audio.play().catch((e) => log('PLAY', e.message));
  else audio.pause();
});

$('offline-toggle').addEventListener('change', async (e) => {
  await swRpc({ type: 'SET_OFFLINE_ONLY', value: e.target.checked });
  log('MODE', `Offline-Only Mode = ${e.target.checked}`);
});

$('btn-run-probes').addEventListener('click', runSwProbes);

$('btn-persist').addEventListener('click', async () => {
  if (!navigator.storage?.persist) {
    log('STORAGE', 'navigator.storage.persist() not supported');
    return;
  }
  const granted = await navigator.storage.persist();
  log('STORAGE', `persist() returned ${granted}`);
  await refreshStorageEstimate();
});

$('btn-download-all').addEventListener('click', async () => {
  for (const t of tracks) {
    log('DOWNLOAD', `Caching ${t.id}…`);
    await swRpc({ type: 'PREFETCH_TRACK', libraryId: LIBRARY_ID, mediaId: t.id, upstreamUrl: t.upstreamUrl });
  }
  await refreshStatuses();
  await refreshStats();
  await refreshStorageEstimate();
  log('DOWNLOAD', 'Finished caching all tracks.');
});

$('btn-clear-cache').addEventListener('click', async () => {
  const res = await swRpc({ type: 'CLEAR_MEDIA_CACHE' });
  log('CACHE', `Cleared ${res?.result?.cleared ?? 0} cached entries`);
  await refreshStatuses();
  await refreshStats();
  await refreshStorageEstimate();
});

$('btn-reset-stats').addEventListener('click', async () => {
  await swRpc({ type: 'RESET_STATS' });
  logLines = [];
  eventLog.textContent = '';
  await refreshStats();
});

// ── Init ──────────────────────────────────────────────────────────────────────
async function init() {
  setupMediaSession();
  const swReady = await registerSW();

  try {
    const res = await fetch('/fixtures/manifest.json');
    const data = await res.json();
    tracks = data.tracks || [];
  } catch (err) {
    log('INIT', `Failed to load /fixtures/manifest.json: ${err.message}. Run pnpm run m0:fixtures first.`);
  }

  renderTracks();
  await refreshStorageEstimate();
  if (swReady) {
    await refreshStatuses();
    await refreshStats();
  }

  // Expose tiny handle for automated browser verification
  window.__localifyM0 = {
    runSwProbes,
    playTrack,
    swRpc,
    getTracks: () => tracks,
    getLogs: () => [...logLines],
    getPlayerState: () => ({
      state: playerState,
      activeIndex,
      currentTime: audio.currentTime,
      duration: audio.duration,
      paused: audio.paused,
      src: audio.src,
    }),
  };
}

init();
