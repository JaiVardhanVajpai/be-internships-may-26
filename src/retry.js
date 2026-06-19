import { setTimeout as sleep } from 'node:timers/promises';

// SQLite throws these when it's busy/locked — transient, worth retrying.
const TRANSIENT_CODES = new Set(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_PROTOCOL']);

function isTransient(err) {
  return TRANSIENT_CODES.has(err.code) || err.message === 'simulated_db_failure';
}

// Retry transient DB errors a few times with exponential backoff + jitter.
// Constraint violations (e.g. duplicate idempotency key) are NOT transient, so
// they bubble straight up for the caller to handle. The failure sim throws
// before the write runs, and keyed inserts are protected by the unique index,
// so retrying never doubles up a row.
export async function withRetry(fn, attempts = 5, baseMs = 15) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts - 1 || !isTransient(err)) throw err;
      const backoff = baseMs * 2 ** i;
      await sleep(backoff + Math.random() * backoff);
    }
  }
}
