/**
 * Feature-detected Media Session API controller wrapper.
 * Safely no-ops on environments without `navigator.mediaSession` (e.g. Node tests).
 */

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
    if (!track) {
      session.metadata = null;
      return;
    }
    const artworkUrl = resolveArtworkUrl(track);
    const artwork = artworkUrl
      ? [
          { src: artworkUrl, sizes: '512x512', type: artworkUrl.endsWith('.svg') ? 'image/svg+xml' : 'image/webp' },
        ]
      : [];
    try {
      session.metadata = new MediaMetadataCtor({
        title: track.title || 'Untitled Track',
        artist: track.artist || 'Unknown Artist',
        album: track.album || 'Localify',
        artwork,
      });
    } catch {
      // Ignore metadata errors on older browsers
    }
  }

  function updatePlaybackState(state) {
    if (!supported) return;
    if (state === 'PLAYING' || state === 'BUFFERING' || state === 'PREPARING' || state === 'ADVANCING') {
      session.playbackState = 'playing';
    } else if (state === 'PAUSED') {
      session.playbackState = 'paused';
    } else {
      session.playbackState = 'none';
    }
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
