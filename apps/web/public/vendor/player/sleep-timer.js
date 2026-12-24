/**
 * Sleep timer controller supporting preset durations (15 / 30 / 45 / 60 min),
 * custom minutes, and `end-of-track` mode using a persisted absolute deadline timestamp.
 */

export const SLEEP_PRESET_MINUTES = Object.freeze([15, 30, 45, 60]);

export function createSleepTimer({ onExpire = () => {}, onChange = () => {}, nowFn = () => Date.now() } = {}) {
  let mode = 'off'; // 'off' | 'duration' | 'end-of-track'
  let deadlineMs = null;
  let timerHandle = null;

  function clearHandle() {
    if (timerHandle !== null) {
      clearTimeout(timerHandle);
      timerHandle = null;
    }
  }

  function snapshot() {
    const now = nowFn();
    const remainingMs = mode === 'duration' && deadlineMs !== null ? Math.max(0, deadlineMs - now) : null;
    return {
      mode,
      deadlineMs,
      remainingMs,
      active: mode !== 'off',
    };
  }

  function emitChange() {
    try {
      onChange(snapshot());
    } catch {
      // Never break timer lifecycle
    }
  }

  function expire(reason) {
    clearHandle();
    mode = 'off';
    deadlineMs = null;
    emitChange();
    try {
      onExpire({ reason, ts: nowFn() });
    } catch {
      // Swallow listener errors
    }
  }

  function scheduleTimeout() {
    clearHandle();
    if (mode !== 'duration' || deadlineMs === null) return;
    const delay = deadlineMs - nowFn();
    if (delay <= 0) {
      expire('deadline-reached');
      return;
    }
    // Cap individual setTimeout to 24h (safe against 32-bit overflow)
    const waitMs = Math.min(delay, 24 * 60 * 60 * 1000);
    timerHandle = setTimeout(() => {
      if (mode === 'duration' && deadlineMs !== null && nowFn() >= deadlineMs) {
        expire('deadline-reached');
      } else {
        scheduleTimeout();
      }
    }, waitMs);
    if (typeof timerHandle?.unref === 'function') {
      timerHandle.unref();
    }
  }

  function setMinutes(minutes) {
    const mins = Number(minutes);
    if (!Number.isFinite(mins) || mins <= 0) {
      return cancel();
    }
    mode = 'duration';
    deadlineMs = nowFn() + Math.round(mins * 60 * 1000);
    scheduleTimeout();
    emitChange();
    return snapshot();
  }

  function setEndOfTrack() {
    clearHandle();
    mode = 'end-of-track';
    deadlineMs = null;
    emitChange();
    return snapshot();
  }

  function cancel() {
    clearHandle();
    mode = 'off';
    deadlineMs = null;
    emitChange();
    return snapshot();
  }

  /**
   * Call when the active track finishes naturally.
   * Returns true if the sleep timer intercepted advancement and paused playback.
   */
  function notifyTrackEnded() {
    if (mode === 'end-of-track') {
      expire('end-of-track');
      return true;
    }
    if (mode === 'duration' && deadlineMs !== null && nowFn() >= deadlineMs) {
      expire('deadline-reached');
      return true;
    }
    return false;
  }

  /**
   * Checks persisted deadline on app resume / visibilitychange.
   */
  function check() {
    if (mode === 'duration' && deadlineMs !== null && nowFn() >= deadlineMs) {
      expire('deadline-reached');
      return true;
    }
    return false;
  }

  function restore(saved) {
    clearHandle();
    if (!saved || saved.mode === 'off') {
      mode = 'off';
      deadlineMs = null;
      emitChange();
      return snapshot();
    }
    if (saved.mode === 'end-of-track') {
      mode = 'end-of-track';
      deadlineMs = null;
      emitChange();
      return snapshot();
    }
    if (saved.mode === 'duration' && Number.isFinite(saved.deadlineMs)) {
      if (saved.deadlineMs <= nowFn()) {
        // Deadline already elapsed while app was closed — expire silently without leaving stale state
        mode = 'off';
        deadlineMs = null;
        emitChange();
        return snapshot();
      }
      mode = 'duration';
      deadlineMs = saved.deadlineMs;
      scheduleTimeout();
      emitChange();
      return snapshot();
    }
    return snapshot();
  }

  function serialize() {
    return { mode, deadlineMs };
  }

  function dispose() {
    clearHandle();
  }

  return {
    setMinutes,
    setEndOfTrack,
    cancel,
    notifyTrackEnded,
    check,
    restore,
    serialize,
    getState: snapshot,
    dispose,
  };
}
