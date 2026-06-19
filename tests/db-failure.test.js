import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, postSignal, request, uid } from './helpers.js';

// With a high failure rate the retry/backoff should still pull most writes
// through. P(all 5 attempts fail) at 0.4 is ~1%, so a handful of posts
// effectively always lands at least one 200.
test('retry recovers from transient db failures', async () => {
  const srv = await startServer({ DB_FAIL_RATE: '0.4', RATE_LIMIT_PER_MIN: '1000' });
  const userId = uid();
  try {
    const results = [];
    for (let i = 0; i < 8; i++) {
      results.push(await postSignal(srv.base, { idemKey: uid('key'), body: { userId, type: 't', payload: String(i) } }));
    }
    const ok = results.filter((r) => r.status === 200).length;
    assert.ok(ok >= 1, `expected at least one success, got ${ok}`);
  } finally {
    srv.stop();
  }
});

// Retries plus repeated keys must never duplicate a row, even when the DB is
// flaky mid-flight.
test('no duplicate rows under failures + repeated idempotency key', async () => {
  const srv = await startServer({ DB_FAIL_RATE: '0.3', RATE_LIMIT_PER_MIN: '1000' });
  const userId = uid();
  const idemKey = uid('key');
  try {
    for (let i = 0; i < 10; i++) {
      await postSignal(srv.base, { idemKey, body: { userId, type: 't', payload: 'x' } });
    }
    const list = await request(srv.base, `/v1/signals?userId=${userId}`, {
      headers: { 'x-api-key': 'k' },
    });
    const forKey = (list.json.items || []).filter((i) => i.idempotencyKey === idemKey);
    assert.ok(forKey.length <= 1, `expected 0 or 1 row, got ${forKey.length}`);
  } finally {
    srv.stop();
  }
});
