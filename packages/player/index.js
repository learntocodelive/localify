/**
 * @localify/player
 * Pure ES-module playback state machine, queue manager, shuffle/repeat engine,
 * local tag-based autoplay, sleep timer, generation-ID cancellation, persistence,
 * and Media Session integration. Fully testable in Node and browser.
 */

import { extractMoods, pickAutoplayNext, scoreAutoplayCandidate } from './autoplay.js';
import { createMediaSessionController } from './media-session.js';
import { createSleepTimer, SLEEP_PRESET_MINUTES } from './sleep-timer.js';
export { resumeAudio } from './audio-resume.js';

export {
  createMediaSessionController,
  createSleepTimer,
  extractMoods,
  pickAutoplayNext,
  scoreAutoplayCandidate,
  SLEEP_PRESET_MINUTES,
};

export const PLAYER_STATES = Object.freeze({
  IDLE: 'IDLE',
  PREPARING: 'PREPARING',
  RESUMING: 'RESUMING',
  BUFFERING: 'BUFFERING',
  PLAYING: 'PLAYING',
  PAUSED: 'PAUSED',
  ADVANCING: 'ADVANCING',
  WAITING_FOR_NETWORK: 'WAITING_FOR_NETWORK',
  NEEDS_USER_GESTURE: 'NEEDS_USER_GESTURE',
  UNAVAILABLE: 'UNAVAILABLE',
  ERROR: 'ERROR',
});

export const REPEAT_MODES = Object.freeze({
  OFF: 'off',
  ALL: 'all',
  ONE: 'one',
});

const DEFAULT_PERSIST_KEY = 'localify.player.v1';
const PREV_RESTART_THRESHOLD_SEC = 3;
const DEFAULT_PERSIST_INTERVAL_MS = 5000;
const MAX_RECENT_HISTORY = 25;

/**
 * In-memory persistence adapter (great for tests and SSR/Node environments).
 */
export function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

/**
 * Fisher-Yates shuffle returning a new array.
 * If `preserveItem` is provided and present, it stays at index 0.
 */
export function shuffleQueue(items, preserveItem = null, rng = Math.random) {
  const copy = [...items];
  let pinnedIdx = -1;
  if (preserveItem !== null && preserveItem !== undefined) {
    pinnedIdx = copy.indexOf(preserveItem);
  }
  const rest = pinnedIdx >= 0 ? [...copy.slice(0, pinnedIdx), ...copy.slice(pinnedIdx + 1)] : copy;
  for (let i = rest.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return pinnedIdx >= 0 ? [preserveItem, ...rest] : rest;
}

/**
 * Creates a Localify playback controller.
 *
 * @param {object} options
 * @param {object} [options.storage] - `{ getItem, setItem, removeItem }`
 * @param {string} [options.persistKey]
 * @param {number} [options.persistIntervalMs]
 * @param {() => number} [options.nowFn]
 * @param {() => number} [options.rng]
 * @param {() => Array<object>} [options.getLibraryTracks]
 * @param {() => boolean} [options.isOfflineOnly]
 * @param {(track: object) => boolean} [options.isTrackCached]
 * @param {(track: object, ctx: { generation: number, startTime: number, autoplay: boolean }) => Promise<{ ok?: boolean, status?: string, error?: string, duration?: number }>} [options.loadAndPlay]
 * @param {() => Promise<void> | void} [options.pauseMedia]
 * @param {(signal: AbortSignal) => Promise<void> | void} [options.resumeMedia]
 * @param {(seconds: number) => Promise<void> | void} [options.seekMedia]
 * @param {() => void} [options.stopMedia]
 * @param {(snapshot: object) => void} [options.onChange]
 * @param {(info: object) => void} [options.onSleepExpire]
 */
export function createPlayerEngine({
  storage = null,
  persistKey = DEFAULT_PERSIST_KEY,
  persistIntervalMs = DEFAULT_PERSIST_INTERVAL_MS,
  nowFn = () => Date.now(),
  rng = Math.random,
  getLibraryTracks = () => [],
  isOfflineOnly = () => false,
  isTrackCached = () => false,
  loadAndPlay = async () => ({ ok: true }),
  pauseMedia = () => {},
  resumeMedia = () => {},
  seekMedia = () => {},
  stopMedia = () => {},
  onChange = () => {},
  onSleepExpire = () => {},
} = {}) {
  let state = PLAYER_STATES.IDLE;
  let originalQueue = []; // array of track IDs
  let queue = []; // active play order (shuffled or original)
  let currentIndex = -1;
  let currentTime = 0;
  let duration = 0;
  let shuffle = false;
  let repeat = REPEAT_MODES.OFF;
  let autoplay = true;
  let recentTrackIds = [];
  let error = null;
  let generation = 0;
  let pendingResume = null;
  let lastPersistAt = 0;

  function cancelTransition() {
    generation += 1;
    pendingResume?.abort();
    pendingResume = null;
  }

  const trackMap = new Map();
  let indexedLibrary;

  function syncTrackMap(tracks = getLibraryTracks()) {
    for (const t of tracks) {
      if (t && t.id) trackMap.set(t.id, t);
    }
  }

  function resolveTrack(id) {
    if (!id) return null;
    const hit = trackMap.get(id);
    if (hit) return hit;
    syncTrackMap();
    return trackMap.get(id) || null;
  }

  function currentTrackId() {
    if (currentIndex < 0 || currentIndex >= queue.length) return null;
    return queue[currentIndex];
  }

  function currentTrack() {
    return resolveTrack(currentTrackId());
  }

  function recordRecent(trackId) {
    if (!trackId) return;
    recentTrackIds = [trackId, ...recentTrackIds.filter((id) => id !== trackId)].slice(0, MAX_RECENT_HISTORY);
  }

  const sleepTimer = createSleepTimer({
    nowFn,
    onExpire: (info) => {
      pause();
      try {
        onSleepExpire(info);
      } catch {
        // ignore
      }
      persistState(true);
      emit();
    },
    onChange: () => {
      persistState(true);
      emit();
    },
  });

  function snapshot() {
    return {
      state,
      generation,
      currentTrack: currentTrack(),
      currentTrackId: currentTrackId(),
      currentIndex,
      // Play order is replaced on change. Reuse it across time updates, seeks
      // and buffering events without exposing mutable player state.
      queue: Object.freeze(queue),
      originalQueue: Object.freeze(originalQueue),
      currentTime,
      duration,
      shuffle,
      repeat,
      autoplay,
      recentTrackIds: [...recentTrackIds],
      error,
      sleepTimer: sleepTimer.getState(),
    };
  }

  function emit() {
    try {
      onChange(snapshot());
    } catch {
      // Never break player transitions from subscriber errors
    }
  }

  function persistState(force = false) {
    if (!storage) return;
    const now = nowFn();
    if (!force && now - lastPersistAt < persistIntervalMs) return;
    lastPersistAt = now;
    try {
      const payload = {
        originalQueue,
        queue,
        currentIndex,
        currentTrackId: currentTrackId(),
        currentTime,
        duration,
        shuffle,
        repeat,
        autoplay,
        recentTrackIds,
        sleepTimer: sleepTimer.serialize(),
        savedAt: now,
      };
      storage.setItem(persistKey, JSON.stringify(payload));
    } catch {
      // Storage quota errors must never crash playback
    }
  }

  function setState(nextState, nextError = null) {
    state = nextState;
    error = nextError;
    emit();
  }

  function setTracks(tracks) {
    syncTrackMap(tracks);
    indexedLibrary = tracks;
    emit();
  }

  function buildQueueFromTracks(tracks) {
    syncTrackMap(tracks);
    return tracks.map((t) => (typeof t === 'string' ? t : t.id)).filter(Boolean);
  }

  /**
   * Starts playing `trackOrId`. Optionally replaces the queue.
   */
  async function playTrack(trackOrId, { queueTracks = null, startTime = 0, isAutoplay = false } = {}) {
    const library = getLibraryTracks();
    if (library !== indexedLibrary) syncTrackMap(library);
    const targetId = typeof trackOrId === 'string' ? trackOrId : trackOrId?.id;
    if (!targetId) return { ok: false, reason: 'missing-track-id' };
    if (typeof trackOrId === 'object' && trackOrId) {
      trackMap.set(trackOrId.id, trackOrId);
    }

    if (Array.isArray(queueTracks) && queueTracks.length > 0) {
      originalQueue = buildQueueFromTracks(queueTracks);
      if (!originalQueue.includes(targetId)) {
        originalQueue.unshift(targetId);
      }
      queue = shuffle ? shuffleQueue(originalQueue, targetId, rng) : [...originalQueue];
    } else if (!queue.includes(targetId)) {
      if (originalQueue.length === 0) {
        originalQueue = [targetId];
        queue = [targetId];
      } else {
        originalQueue = [...originalQueue, targetId];
        queue = [...queue, targetId];
      }
    }

    currentIndex = queue.indexOf(targetId);
    currentTime = Math.max(0, Number(startTime) || 0);
    const track = resolveTrack(targetId);
    if (!track) {
      setState(PLAYER_STATES.UNAVAILABLE, 'Track not found in library.');
      return { ok: false, reason: 'not-found' };
    }

    duration = Number.isFinite(track.duration_ms)
      ? track.duration_ms / 1000
      : Number.isFinite(track.duration)
        ? track.duration
        : 0;

    cancelTransition();
    const myGen = generation;
    recordRecent(targetId);
    setState(PLAYER_STATES.PREPARING, null);
    persistState(true);

    try {
      const result = await loadAndPlay(track, { generation: myGen, startTime: currentTime, autoplay: isAutoplay });
      if (myGen !== generation) {
        // Stale transition superseded by rapid track switch
        return { ok: false, stale: true, generation: myGen };
      }
      if (result?.duration && Number.isFinite(result.duration)) {
        duration = result.duration;
      }
      if (result?.status === 'needs-gesture') {
        setState(PLAYER_STATES.NEEDS_USER_GESTURE, null);
        return { ok: false, status: 'needs-gesture' };
      }
      if (result?.status === 'offline') {
        setState(PLAYER_STATES.WAITING_FOR_NETWORK, result.error || 'Waiting for network connection.');
        return { ok: false, status: 'offline' };
      }
      if (result?.status === 'unavailable') {
        setState(PLAYER_STATES.UNAVAILABLE, result.error || 'Track unavailable.');
        return { ok: false, status: 'unavailable' };
      }
      if (result?.ok === false) {
        setState(PLAYER_STATES.ERROR, result.error || 'Playback failed.');
        return { ok: false, error: result.error };
      }
      setState(PLAYER_STATES.PLAYING, null);
      persistState(true);
      return { ok: true, track, generation: myGen };
    } catch (err) {
      if (myGen !== generation) {
        return { ok: false, stale: true, generation: myGen };
      }
      if (err?.name === 'NotAllowedError') {
        setState(PLAYER_STATES.NEEDS_USER_GESTURE, 'Tap Play to resume audio.');
        return { ok: false, status: 'needs-gesture' };
      }
      if (err?.code === 'OFFLINE_SLICE_MISS' || err?.status === 503) {
        setState(PLAYER_STATES.WAITING_FOR_NETWORK, 'Track is not cached for offline playback.');
        return { ok: false, status: 'offline' };
      }
      setState(PLAYER_STATES.ERROR, err?.message || 'Playback error.');
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function play() {
    if (state === PLAYER_STATES.PLAYING) return { ok: true };
    if (state === PLAYER_STATES.RESUMING) return { ok: false, pending: true };
    if (state === PLAYER_STATES.PAUSED || state === PLAYER_STATES.NEEDS_USER_GESTURE || state === PLAYER_STATES.WAITING_FOR_NETWORK) {
      const myGen = generation;
      const controller = new AbortController();
      pendingResume = controller;
      setState(PLAYER_STATES.RESUMING, null);
      try {
        await resumeMedia(controller.signal);
        if (myGen !== generation) return { ok: false, stale: true };
        setState(PLAYER_STATES.PLAYING, null);
        persistState(true);
        return { ok: true };
      } catch (err) {
        if (myGen !== generation) return { ok: false, stale: true };
        if (err?.name === 'PlaybackStalledError' || err?.name === 'AbortError') {
          setState(PLAYER_STATES.PAUSED, err.name === 'PlaybackStalledError' ? err.message : null);
          return { ok: false, status: 'paused' };
        }
        if (err?.name === 'NotAllowedError') {
          setState(PLAYER_STATES.NEEDS_USER_GESTURE, 'Tap Play to allow audio playback.');
          return { ok: false, status: 'needs-gesture' };
        }
        setState(PLAYER_STATES.ERROR, err?.message || 'Could not resume playback.');
        return { ok: false, error: err?.message };
      } finally {
        if (pendingResume === controller) pendingResume = null;
      }
    }
    const id = currentTrackId() || queue[0] || getLibraryTracks()[0]?.id;
    if (id) {
      return playTrack(id, { startTime: currentTime });
    }
    return { ok: false, reason: 'empty-queue' };
  }

  function pause() {
    cancelTransition();
    if (state === PLAYER_STATES.IDLE) return;
    try {
      pauseMedia();
    } catch {
      // ignore
    }
    setState(PLAYER_STATES.PAUSED, null);
    persistState(true);
  }

  function togglePlayPause() {
    if (state === PLAYER_STATES.PLAYING || state === PLAYER_STATES.BUFFERING || state === PLAYER_STATES.PREPARING || state === PLAYER_STATES.RESUMING) {
      pause();
      return { playing: false };
    }
    play();
    return { playing: true };
  }

  function stop() {
    cancelTransition();
    currentTime = 0;
    try {
      stopMedia();
    } catch {
      // ignore
    }
    setState(PLAYER_STATES.IDLE, null);
    persistState(true);
  }

  async function seek(seconds) {
    const raw = Number(seconds);
    if (!Number.isFinite(raw)) return;
    const target = duration > 0 ? Math.max(0, Math.min(duration, raw)) : Math.max(0, raw);
    currentTime = target;
    try {
      await seekMedia(target);
    } catch {
      // ignore
    }
    persistState(true);
    emit();
  }

  function setTime(seconds, totalDuration = undefined) {
    if (Number.isFinite(seconds) && seconds >= 0) {
      currentTime = seconds;
    }
    if (Number.isFinite(totalDuration) && totalDuration > 0) {
      duration = totalDuration;
    }
    persistState(false); // throttled ~5s
    emit();
  }

  function notifyBuffering(isBuffering) {
    if (isBuffering && state === PLAYER_STATES.PLAYING) {
      setState(PLAYER_STATES.BUFFERING, null);
    } else if (!isBuffering && state === PLAYER_STATES.BUFFERING) {
      setState(PLAYER_STATES.PLAYING, null);
    }
  }

  function notifyError(err) {
    if (pendingResume) cancelTransition();
    if (err?.code === 'OFFLINE_SLICE_MISS' || err?.status === 503 || isOfflineOnly()) {
      setState(PLAYER_STATES.WAITING_FOR_NETWORK, err?.message || 'Waiting for network connection.');
    } else {
      setState(PLAYER_STATES.ERROR, err?.message || 'Playback error.');
    }
  }

  /**
   * Advances to the next track respecting repeat, queue order, and local tag-based autoplay.
   */
  async function next({ fromTrackEnd = false } = {}) {
    if (fromTrackEnd && sleepTimer.notifyTrackEnded()) {
      return { ok: false, stoppedBySleepTimer: true };
    }

    if (fromTrackEnd && repeat === REPEAT_MODES.ONE && currentTrackId()) {
      setState(PLAYER_STATES.ADVANCING, null);
      return playTrack(currentTrackId(), { startTime: 0 });
    }

    if (queue.length > 0 && currentIndex + 1 < queue.length) {
      setState(PLAYER_STATES.ADVANCING, null);
      return playTrack(queue[currentIndex + 1], { startTime: 0 });
    }

    if (repeat === REPEAT_MODES.ALL && queue.length > 0) {
      setState(PLAYER_STATES.ADVANCING, null);
      return playTrack(queue[0], { startTime: 0 });
    }

    if (autoplay) {
      const seed = currentTrack();
      const lib = getLibraryTracks();
      const pick = pickAutoplayNext({
        seedTrack: seed,
        libraryTracks: lib,
        recentTrackIds,
        offlineOnly: isOfflineOnly(),
        isCachedFn: isTrackCached,
        rng,
      });
      if (pick) {
        trackMap.set(pick.id, pick);
        originalQueue = [...originalQueue, pick.id];
        queue = [...queue, pick.id];
        setState(PLAYER_STATES.ADVANCING, null);
        return playTrack(pick.id, { startTime: 0, isAutoplay: true });
      }
    }

    stop();
    return { ok: false, reason: 'end-of-queue' };
  }

  /**
   * Restarts current track if position > 3 s; otherwise moves to previous track.
   */
  async function previous() {
    if (currentTime > PREV_RESTART_THRESHOLD_SEC && currentTrackId()) {
      await seek(0);
      return { ok: true, restarted: true };
    }
    if (queue.length === 0) return { ok: false, reason: 'empty-queue' };
    if (currentIndex > 0) {
      setState(PLAYER_STATES.ADVANCING, null);
      return playTrack(queue[currentIndex - 1], { startTime: 0 });
    }
    if (repeat === REPEAT_MODES.ALL) {
      setState(PLAYER_STATES.ADVANCING, null);
      return playTrack(queue[queue.length - 1], { startTime: 0 });
    }
    await seek(0);
    return { ok: true, restarted: true };
  }

  function setShuffle(enabled) {
    const nextShuffle = Boolean(enabled);
    if (nextShuffle === shuffle) return shuffle;
    shuffle = nextShuffle;
    const activeId = currentTrackId();
    if (shuffle) {
      queue = shuffleQueue(originalQueue, activeId, rng);
    } else {
      queue = [...originalQueue];
    }
    currentIndex = activeId ? queue.indexOf(activeId) : queue.length > 0 ? 0 : -1;
    persistState(true);
    emit();
    return shuffle;
  }

  function toggleShuffle() {
    return setShuffle(!shuffle);
  }

  function setRepeat(mode) {
    if (!Object.values(REPEAT_MODES).includes(mode)) return repeat;
    repeat = mode;
    persistState(true);
    emit();
    return repeat;
  }

  function cycleRepeat() {
    const order = [REPEAT_MODES.OFF, REPEAT_MODES.ALL, REPEAT_MODES.ONE];
    const nextMode = order[(order.indexOf(repeat) + 1) % order.length];
    return setRepeat(nextMode);
  }

  function setAutoplay(enabled) {
    autoplay = Boolean(enabled);
    persistState(true);
    emit();
    return autoplay;
  }

  function onVisibilityChange(hidden) {
    if (hidden) {
      persistState(true);
    } else {
      sleepTimer.check();
      emit();
    }
  }

  /**
   * Restores saved queue, playback position, shuffle/repeat/autoplay, and sleep timer.
   * Always restores in `PAUSED` (never auto-plays unexpectedly on reload!).
   */
  function restore() {
    if (!storage) return false;
    let raw = null;
    try {
      raw = storage.getItem(persistKey);
    } catch {
      return false;
    }
    if (!raw) return false;
    let saved;
    try {
      saved = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!saved || typeof saved !== 'object') return false;

    const library = getLibraryTracks();
    if (library !== indexedLibrary) syncTrackMap(library);
    if (Array.isArray(saved.originalQueue)) {
      originalQueue = saved.originalQueue.filter((id) => typeof id === 'string');
    }
    if (Array.isArray(saved.queue)) {
      queue = saved.queue.filter((id) => typeof id === 'string');
    } else {
      queue = [...originalQueue];
    }
    if (typeof saved.currentTrackId === 'string' && queue.includes(saved.currentTrackId)) {
      currentIndex = queue.indexOf(saved.currentTrackId);
    } else if (Number.isInteger(saved.currentIndex) && saved.currentIndex >= 0 && saved.currentIndex < queue.length) {
      currentIndex = saved.currentIndex;
    } else {
      currentIndex = queue.length > 0 ? 0 : -1;
    }
    currentTime = Number.isFinite(saved.currentTime) && saved.currentTime >= 0 ? saved.currentTime : 0;
    duration = Number.isFinite(saved.duration) && saved.duration >= 0 ? saved.duration : 0;
    shuffle = Boolean(saved.shuffle);
    repeat = Object.values(REPEAT_MODES).includes(saved.repeat) ? saved.repeat : REPEAT_MODES.OFF;
    autoplay = typeof saved.autoplay === 'boolean' ? saved.autoplay : true;
    recentTrackIds = Array.isArray(saved.recentTrackIds)
      ? saved.recentTrackIds.filter((id) => typeof id === 'string').slice(0, MAX_RECENT_HISTORY)
      : [];

    sleepTimer.restore(saved.sleepTimer);
    state = currentTrackId() ? PLAYER_STATES.PAUSED : PLAYER_STATES.IDLE;
    error = null;
    emit();
    return true;
  }

  function clearPersisted() {
    if (!storage) return;
    try {
      storage.removeItem(persistKey);
    } catch {
      // ignore
    }
  }

  function dispose() {
    cancelTransition();
    sleepTimer.dispose();
  }

  return {
    setTracks,
    playTrack,
    play,
    pause,
    togglePlayPause,
    stop,
    seek,
    setTime,
    notifyBuffering,
    notifyError,
    next,
    previous,
    handleTrackEnded: () => next({ fromTrackEnd: true }),
    setShuffle,
    toggleShuffle,
    setRepeat,
    cycleRepeat,
    setAutoplay,
    sleepTimer,
    onVisibilityChange,
    persistState,
    restore,
    clearPersisted,
    getState: snapshot,
    dispose,
  };
}
