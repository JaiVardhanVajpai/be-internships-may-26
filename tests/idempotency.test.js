import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, postSignal, request, uid } from './helpers.js';

test('same idempotency key returns the same resource', async () => {
  const srv = await startServer();
  const userId = uid();
  const idemKey = uid('key');
  try {
    const a = await postSignal(srv.base, { idemKey, body: { userId, type: 'note', payload: 'x' } });
    const b = await postSignal(srv.base, { idemKey, body: { userId, type: 'note', payload: 'x' } });
    assert.equal(a.json.id, b.json.id);
    assert.equal(a.json.idempotencyKey, idemKey);
  } finally {
    srv.stop();
  }
});

// the atomic-idempotency check: many identical requests at once must collapse
// to a single row. High rate limit here so we're only testing idempotency.
test('concurrent identical requests create exactly one signal', async () => {
  const srv = await startServer({ RATE_LIMIT_PER_MIN: '1000' });
  const userId = uid();
  const idemKey = uid('key');
  try {
    const reqs = Array.from({ length: 15 }, () =>
      postSignal(srv.base, { idemKey, body: { userId, type: 'note', payload: 'x' } })
    );
    const results = await Promise.all(reqs);

    const ids = new Set(results.map((r) => r.json.id));
    assert.equal(ids.size, 1, 'all responses share one id');

    const list = await request(srv.base, `/v1/signals?userId=${userId}`, {
      headers: { 'x-api-key': 'k' },
    });
    const forKey = list.json.items.filter((i) => i.idempotencyKey === idemKey);
    assert.equal(forKey.length, 1, 'only one row persisted');
  } finally {
    srv.stop();
  }
});

// idempotent replays must never be rate-limited: fire more identical requests
// than the per-minute limit and they should all come back 200 with one resource.
test('concurrent identical requests are never rate-limited', async () => {
  const srv = await startServer({ RATE_LIMIT_PER_MIN: '5' });
  const userId = uid();
  const idemKey = uid('key');
  try {
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        postSignal(srv.base, { idemKey, body: { userId, type: 'note', payload: 'x' } })
      )
    );

    assert.equal(results.filter((r) => r.status === 200).length, 8, 'all 8 succeed');
    assert.equal(results.filter((r) => r.status === 429).length, 0, 'none rate-limited');
    const ids = new Set(results.map((r) => r.json.id));
    assert.equal(ids.size, 1, 'all share one id');
  } finally {
    srv.stop();
  }
});

test('requests without a key are never deduped', async () => {
  const srv = await startServer({ RATE_LIMIT_PER_MIN: '1000' });
  const userId = uid();
  try {
    const a = await postSignal(srv.base, { body: { userId, type: 'note', payload: 'x' } });
    const b = await postSignal(srv.base, { body: { userId, type: 'note', payload: 'x' } });
    assert.notEqual(a.json.id, b.json.id);
  } finally {
    srv.stop();
  }
});
