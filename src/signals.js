import { insertSignal, getByIdemKey, listSignals, deleteSignal } from './db.js';
import { checkAndConsume } from './rateLimit.js';
import { withRetry } from './retry.js';

export async function postSignal(req, reply) {
  const idem = req.headers['idempotency-key'] || null;
  const { userId, type, payload } = req.body || {};
  if (!userId || !type || typeof payload === 'undefined') {
    return reply.code(400).send({ error: 'invalid_body' });
  }

  // Keyed requests resolve idempotency BEFORE the limiter, so a replay can never
  // be turned away with a 429. Only the request that actually creates the row is
  // charged. This way any number of concurrent identical requests collapse to one
  // create + one charge, and everyone else gets the same resource back.
  if (idem) {
    const existing = await withRetry(() => getByIdemKey(idem));
    if (existing) return existing;

    const createdAt = Date.now();
    try {
      const info = await withRetry(() => insertSignal(userId, type, payload, idem, createdAt));
      // We created the row, so it counts. If that puts the user over the limit,
      // undo the insert and 429 — otherwise a fresh key per request would let a
      // client walk right past the limiter.
      const rl = checkAndConsume(userId);
      if (!rl.ok) {
        await withRetry(() => deleteSignal(info.lastInsertRowid));
        return rateLimited(reply, rl.resetMs);
      }
      return makeSignal(info, userId, type, payload, idem, createdAt);
    } catch (err) {
      // Lost the race: someone inserted this key first. Return their row, and
      // don't charge — we didn't create anything.
      if (String(err.code).startsWith('SQLITE_CONSTRAINT')) {
        const winner = await withRetry(() => getByIdemKey(idem));
        if (winner) return winner;
        // The winner rolled its row back after busting the limit, so this burst
        // is over the limit too. That's a 429, not a DB failure.
        return rateLimited(reply, checkAndConsume(userId).resetMs);
      }
      req.log.error({ err, ctx: 'insertSignal' });
      return reply.code(503).send({ error: 'db_unavailable' });
    }
  }

  // No key: nothing to dedupe, so gate on the rate limit up front.
  const rl = checkAndConsume(userId);
  if (!rl.ok) return rateLimited(reply, rl.resetMs);

  const createdAt = Date.now();
  try {
    const info = await withRetry(() => insertSignal(userId, type, payload, null, createdAt));
    return makeSignal(info, userId, type, payload, null, createdAt);
  } catch (err) {
    req.log.error({ err, ctx: 'insertSignal' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}

function makeSignal(info, userId, type, payload, idem, createdAt) {
  return { id: info.lastInsertRowid, userId, type, payload: String(payload), idempotencyKey: idem, createdAt };
}

function rateLimited(reply, resetMs) {
  reply.header('retry-after', Math.max(1, Math.ceil((resetMs - Date.now()) / 1000)));
  return reply.code(429).send({ error: 'rate_limited', resetMs });
}

export async function getSignals(req, reply) {
  const { userId, limit = 20 } = req.query || {};
  if (!userId) return reply.code(400).send({ error: 'missing_userId' });
  const lim = Math.min(Number(limit) || 20, 100);
  try {
    const rows = await withRetry(() => listSignals(userId, lim));
    return { items: rows };
  } catch (err) {
    req.log.error({ err, ctx: 'listSignals' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}
