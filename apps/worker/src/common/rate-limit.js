/**
 * Lightweight per-isolate sliding-window rate limiter utility.
 */
export function createRateLimiter({ windowMs, maxAttempts }) {
  const buckets = new Map();

  return {
    isLimited(key, nowMs = Date.now()) {
      const entry = buckets.get(key);
      if (!entry) return false;
      if (nowMs - entry.windowStart > windowMs) {
        buckets.delete(key);
        return false;
      }
      return entry.count >= maxAttempts;
    },

    record(key, nowMs = Date.now()) {
      const entry = buckets.get(key);
      if (!entry || nowMs - entry.windowStart > windowMs) {
        buckets.set(key, { windowStart: nowMs, count: 1 });
      } else {
        entry.count += 1;
      }
    },

    reset(key) {
      buckets.delete(key);
    },
  };
}
