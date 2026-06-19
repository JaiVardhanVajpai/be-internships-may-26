const RATE = Number(process.env.RATE_LIMIT_PER_MIN || 5);
const WINDOW_MS = 60_000;

// Sliding window log: per user we keep the timestamps of recent hits and drop
// anything older than the window. In a single Node process this is race-free
// because checkAndConsume runs start-to-finish synchronously, so a burst of
// parallel requests still gets counted one by one.
//
// To go multi-instance, swap this Map for a shared store (Redis): either a
// sorted set per user with ZADD + ZREMRANGEBYSCORE for the same sliding window,
// or INCR + EXPIRE on a per-minute key. The interface here stays the same.
const hits = new Map();

export function checkAndConsume(userId, now = Date.now()) {
  const windowStart = now - WINDOW_MS;
  const recent = (hits.get(userId) || []).filter((ts) => ts > windowStart);

  if (recent.length >= RATE) {
    hits.set(userId, recent);
    return { ok: false, remaining: 0, resetMs: recent[0] + WINDOW_MS };
  }

  recent.push(now);
  hits.set(userId, recent);
  return { ok: true, remaining: RATE - recent.length, resetMs: recent[0] + WINDOW_MS };
}
