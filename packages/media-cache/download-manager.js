/**
 * Explicit track download state tracker & bulk download queue manager.
 * Works identically in Service Worker, browser main thread, and Node tests.
 */

export const DOWNLOAD_STATES = Object.freeze({
  ABSENT: 'ABSENT',
  PARTIAL: 'PARTIAL',
  COMPLETE: 'COMPLETE',
  FAILED: 'FAILED',
});

/**
 * @param {object} options
 * @param {(task: { libraryId: string, mediaId: string, upstreamUrl?: string, signal: AbortSignal, onProgress: Function }) => Promise<object>} options.downloadFn
 * @param {(libraryId: string, mediaId: string) => Promise<object>} [options.getStatusFn]
 * @param {number} [options.concurrency=2]
 * @param {(snapshot: object) => void} [options.onProgress]
 */
export function createDownloadManager({
  downloadFn,
  getStatusFn,
  concurrency = 2,
  onProgress = () => {},
} = {}) {
  const maxConcurrency = Math.max(1, Math.floor(concurrency));
  /** @type {Map<string, object>} */
  const records = new Map();
  /** @type {Array<{ libraryId: string, mediaId: string, upstreamUrl?: string }>} */
  const pending = [];
  /** @type {Map<string, AbortController>} */
  const active = new Map();

  function keyFor(libraryId, mediaId) {
    return `${libraryId}:${mediaId}`;
  }

  function snapshotOf(mediaId, libraryId) {
    const rec = records.get(keyFor(libraryId, mediaId));
    return rec
      ? { ...rec }
      : {
          libraryId,
          mediaId,
          state: DOWNLOAD_STATES.ABSENT,
          cachedSlices: 0,
          totalSlices: null,
          bytesDone: 0,
          totalBytes: null,
          active: false,
          queued: false,
          error: null,
        };
  }

  function emit(entry) {
    try {
      onProgress({
        ...entry,
        queuePending: pending.length,
        queueActive: active.size,
      });
    } catch {
      // Never break queue execution from listener errors
    }
  }

  function upsert(libraryId, mediaId, patch) {
    const k = keyFor(libraryId, mediaId);
    const prev = records.get(k) || {
      libraryId,
      mediaId,
      state: DOWNLOAD_STATES.ABSENT,
      cachedSlices: 0,
      totalSlices: null,
      bytesDone: 0,
      totalBytes: null,
      active: false,
      queued: false,
      error: null,
    };
    const next = { ...prev, ...patch, updatedAt: Date.now() };
    records.set(k, next);
    emit(next);
    return next;
  }

  function pump() {
    while (active.size < maxConcurrency && pending.length > 0) {
      const task = pending.shift();
      const k = keyFor(task.libraryId, task.mediaId);
      if (active.has(k)) continue;

      const controller = new AbortController();
      active.set(k, controller);
      upsert(task.libraryId, task.mediaId, { active: true, queued: false, error: null });

      Promise.resolve()
        .then(() =>
          downloadFn({
            libraryId: task.libraryId,
            mediaId: task.mediaId,
            upstreamUrl: task.upstreamUrl,
            signal: controller.signal,
            onProgress: (p) => {
              upsert(task.libraryId, task.mediaId, {
                cachedSlices: p.cachedSlices ?? 0,
                totalSlices: p.totalSlices ?? null,
                bytesDone: p.bytesDone ?? 0,
                totalBytes: p.totalBytes ?? null,
                state: p.state || DOWNLOAD_STATES.PARTIAL,
                active: true,
                queued: false,
                error: null,
              });
            },
          }),
        )
        .then(async (res) => {
          if (controller.signal.aborted || res?.aborted) {
            const status = getStatusFn ? await getStatusFn(task.libraryId, task.mediaId).catch(() => null) : null;
            upsert(task.libraryId, task.mediaId, {
              active: false,
              queued: false,
              state: status?.state || (res?.cachedSlices?.length > 0 ? DOWNLOAD_STATES.PARTIAL : DOWNLOAD_STATES.ABSENT),
              cachedSlices: status?.cachedSlices?.length ?? res?.cachedSlices?.length ?? 0,
              totalSlices: status?.totalSlices ?? res?.totalSlices ?? null,
              totalBytes: status?.totalBytes ?? res?.totalBytes ?? null,
              error: null,
            });
            return;
          }

          if (res?.ok) {
            const sliceCount = Array.isArray(res.cachedSlices) ? res.cachedSlices.length : res.cachedSlices ?? 0;
            const totalSlices = res.totalSlices ?? null;
            const totalBytes = res.totalBytes ?? res.meta?.totalBytes ?? null;
            const state =
              res.state ||
              (totalSlices !== null && sliceCount >= totalSlices
                ? DOWNLOAD_STATES.COMPLETE
                : sliceCount > 0
                  ? DOWNLOAD_STATES.PARTIAL
                  : DOWNLOAD_STATES.ABSENT);
            upsert(task.libraryId, task.mediaId, {
              active: false,
              queued: false,
              state,
              cachedSlices: sliceCount,
              totalSlices,
              bytesDone: state === DOWNLOAD_STATES.COMPLETE && totalBytes !== null ? totalBytes : undefined,
              totalBytes,
              error: null,
            });
          } else {
            upsert(task.libraryId, task.mediaId, {
              active: false,
              queued: false,
              state: DOWNLOAD_STATES.FAILED,
              error: res?.error || res?.skipped || 'Download failed',
            });
          }
        })
        .catch((err) => {
          if (controller.signal.aborted) {
            upsert(task.libraryId, task.mediaId, { active: false, queued: false, error: null });
          } else {
            upsert(task.libraryId, task.mediaId, {
              active: false,
              queued: false,
              state: DOWNLOAD_STATES.FAILED,
              error: err?.message || String(err),
            });
          }
        })
        .finally(() => {
          active.delete(k);
          pump();
        });
    }
  }

  function enqueue(items) {
    const list = Array.isArray(items) ? items : [items];
    let added = 0;
    for (const item of list) {
      if (!item?.libraryId || !item?.mediaId) continue;
      const k = keyFor(item.libraryId, item.mediaId);
      if (active.has(k) || pending.some((t) => keyFor(t.libraryId, t.mediaId) === k)) continue;
      const existing = records.get(k);
      if (existing?.state === DOWNLOAD_STATES.COMPLETE) continue;
      pending.push({
        libraryId: item.libraryId,
        mediaId: item.mediaId,
        upstreamUrl: item.upstreamUrl,
      });
      upsert(item.libraryId, item.mediaId, { queued: true, error: null });
      added += 1;
    }
    pump();
    return { added, pending: pending.length, active: active.size };
  }

  function downloadTrack(item) {
    return enqueue([item]);
  }

  function downloadAll(items) {
    return enqueue(items);
  }

  function downloadPlaylist(items) {
    return enqueue(items);
  }

  function cancel(libraryId, mediaId) {
    const k = keyFor(libraryId, mediaId);
    const idx = pending.findIndex((t) => keyFor(t.libraryId, t.mediaId) === k);
    if (idx !== -1) {
      pending.splice(idx, 1);
      upsert(libraryId, mediaId, { queued: false });
      return true;
    }
    const ctrl = active.get(k);
    if (ctrl) {
      ctrl.abort();
      return true;
    }
    return false;
  }

  function cancelAll() {
    let cancelled = 0;
    while (pending.length > 0) {
      const task = pending.shift();
      upsert(task.libraryId, task.mediaId, { queued: false });
      cancelled += 1;
    }
    for (const ctrl of active.values()) {
      ctrl.abort();
      cancelled += 1;
    }
    return cancelled;
  }

  function setStatus(libraryId, mediaId, status) {
    return upsert(libraryId, mediaId, {
      state: status.state || DOWNLOAD_STATES.ABSENT,
      cachedSlices: Array.isArray(status.cachedSlices) ? status.cachedSlices.length : status.cachedSlices ?? 0,
      totalSlices: status.totalSlices ?? null,
      totalBytes: status.totalBytes ?? status.meta?.totalBytes ?? null,
      bytesDone:
        status.bytesDone ??
        (status.state === DOWNLOAD_STATES.COMPLETE ? (status.totalBytes ?? status.meta?.totalBytes ?? 0) : 0),
      error: status.error ?? null,
      active: false,
      queued: false,
    });
  }

  function clearStatus(libraryId, mediaId = null) {
    if (!mediaId) {
      cancelAll();
      records.clear();
      return;
    }
    cancel(libraryId, mediaId);
    records.delete(keyFor(libraryId, mediaId));
    emit({
      libraryId,
      mediaId,
      state: DOWNLOAD_STATES.ABSENT,
      cachedSlices: 0,
      totalSlices: null,
      bytesDone: 0,
      totalBytes: null,
      active: false,
      queued: false,
      error: null,
    });
  }

  function getStatus(libraryId, mediaId) {
    return snapshotOf(mediaId, libraryId);
  }

  function getAllStatuses() {
    const out = {};
    for (const [k, rec] of records.entries()) {
      out[k] = { ...rec };
    }
    return out;
  }

  function getQueueInfo() {
    return {
      pending: pending.length,
      active: active.size,
      concurrency: maxConcurrency,
    };
  }

  async function waitForIdle() {
    while (active.size > 0 || pending.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  return {
    enqueue,
    downloadTrack,
    downloadAll,
    downloadPlaylist,
    cancel,
    cancelAll,
    setStatus,
    clearStatus,
    getStatus,
    getAllStatuses,
    getQueueInfo,
    waitForIdle,
  };
}
