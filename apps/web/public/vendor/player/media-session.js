/**
 * Feature-detected Media Session API controller wrapper.
 * Safely no-ops on environments without `navigator.mediaSession` (e.g. Node tests).
 */

function artworkMimeType(src) {
  const clean = String(src).split(/[?#]/, 1)[0].toLowerCase();
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.svg')) return 'image/svg+xml';
  return 'image/webp';
}

function resolveAbsoluteArtworkUrl(src) {
  if (!src) return null;
  if (typeof location === 'undefined' || !location?.href) return src;
  try {
    return new URL(src, location.href).href;
  } catch {
    return src;
  }
}

export function createMediaSessionController({
  nav = typeof navigator !== 'undefined' ? navigator : null,
  MediaMetadataCtor = typeof MediaMetadata !== 'undefined' ? MediaMetadata : null,
  player,
  positionThrottleMs = 1000,
  resolveArtworkUrl = (track) => (track?.artwork_id ? `/api/v1/artwork/${encodeURIComponent(track.artwork_id)}` : null),
} = {}) {
  const session = nav?.mediaSession || null;
  const supported = Boolean(session);
  let lastPositionUpdateAt = 0;
  let lastMetadataKey = null;
  let lastPlaybackState = null;

  function safeSetHandler(action, handler) {
    if (!supported) return;
    try {
      session.setActionHandler(action, handler);
    } catch {
      // Unsupported action in this browser — ignore cleanly
    }
  }

  function attach() {
    if (!supported || !player) return false;
    safeSetHandler('play', () => player.play());
    safeSetHandler('pause', () => player.pause());
    safeSetHandler('previoustrack', () => player.previous());
    safeSetHandler('nexttrack', () => player.next());
    safeSetHandler('seekbackward', (details) => {
      const step = details?.seekOffset ?? 10;
      player.seek(Math.max(0, player.getState().currentTime - step));
    });
    safeSetHandler('seekforward', (details) => {
      const step = details?.seekOffset ?? 10;
      const st = player.getState();
      const target = st.duration > 0 ? Math.min(st.duration, st.currentTime + step) : st.currentTime + step;
      player.seek(target);
    });
    safeSetHandler('seekto', (details) => {
      if (typeof details?.seekTime === 'number') {
        player.seek(details.seekTime);
      }
    });
    safeSetHandler('stop', () => player.stop());
    return true;
  }

  function updateMetadata(track) {
    if (!supported || !MediaMetadataCtor) return;
    try {
      // Replacing MediaMetadata makes the lock screen reload even identical artwork.
      // Compare the displayed fields as sync can edit a track without changing its ID.
      const src = track && resolveAbsoluteArtworkUrl(resolveArtworkUrl(track));
      const key = track ? JSON.stringify([track.id, track.title, track.artist, track.album, src]) : null;
      if (key === lastMetadataKey) return;
      session.metadata = track ? new MediaMetadataCtor({
        title: track.title || 'Untitled Track',
        artist: track.artist || 'Unknown Artist',
        album: track.album || 'Localify',
        artwork: src ? [{ src, sizes: '512x512', type: artworkMimeType(src) }] : [],
      }) : null;
      lastMetadataKey = key;
      lastPositionUpdateAt = 0;
    } catch {
      // Ignore metadata errors on older browsers
    }
  }

  function updatePlaybackState(state) {
    if (!supported) return;
    const next = ['PLAYING', 'BUFFERING', 'PREPARING', 'ADVANCING'].includes(state)
      ? 'playing'
      : ['PAUSED', 'RESUMING', 'NEEDS_USER_GESTURE'].includes(state) ? 'paused' : 'none';
    if (lastPlaybackState === next) return;
    session.playbackState = next;
    lastPlaybackState = next;
    lastPositionUpdateAt = 0;
  }

  function updatePosition({ currentTime, duration, playbackRate = 1 }, force = false) {
    if (!supported || typeof session.setPositionState !== 'function') return;
    const now = Date.now();
    if (!force && now - lastPositionUpdateAt < positionThrottleMs) return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    lastPositionUpdateAt = now;
    try {
      session.setPositionState({
        duration,
        playbackRate: playbackRate || 1,
        position: Math.max(0, Math.min(duration, Number.isFinite(currentTime) ? currentTime : 0)),
      });
    } catch {
      // Some browsers throw if position > duration momentarily
    }
  }

  function detach() {
    if (!supported) return;
    for (const action of ['play', 'pause', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward', 'seekto', 'stop']) {
      safeSetHandler(action, null);
    }
  }

  return {
    supported,
    attach,
    detach,
    updateMetadata,
    updatePlaybackState,
    updatePosition,
  };
}
