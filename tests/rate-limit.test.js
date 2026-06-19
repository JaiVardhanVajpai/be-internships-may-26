import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, postSignal, request, uid } from './helpers.js';

test('rate limit: 5 sequential pass, 6th is 429', async () => {
  const srv = await startServer({ RATE_LIMIT_PER_MIN: '5' });
  const userId = uid();
  try {
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const res = await postSignal(srv.base, { body: { userId, type: 'note', payload: String(i) } });
      statuses.push(res.status);
    }
    assert.equal(statuses.filter((s) => s === 200).length, 5);
    assert.equal(statuses.filter((s) => s === 429).length, 1);
  } finally {
    srv.stop();
  }
});

// the one that catches naive counters: fire everything at once
test('rate limit: parallel burst lets exactly RATE through', async () => {
  const srv = await startServer({ RATE_LIMIT_PER_MIN: '5' });
  const userId = uid();
  try {
    const reqs = Array.from({ length: 25 }, (_, i) =>
      postSignal(srv.base, { body: { userId, type: 'note', payload: String(i) } })
    );
    const results = await Promise.all(reqs);
    const ok = results.filter((r) => r.status === 200).length;
    const limited = results.filter((r) => r.status === 429).length;
    assert.equal(ok, 5);
    assert.equal(limited, 20);
  } finally {
    srv.stop();
  }
});

// a fresh key per request must not bypass the limiter — the winning insert is
// charged, and rolled back if it goes over.
test('distinct idempotency keys still count against the limit', async () => {
  const srv = await startServer({ RATE_LIMIT_PER_MIN: '5' });
  const userId = uid();
  const keys = Array.from({ length: 6 }, () => uid('key'));
  try {
    const results = [];
    for (const k of keys) {
      results.push(await postSignal(srv.base, { idemKey: k, body: { userId, type: 'note', payload: 'x' } }));
    }

    const first5 = results.slice(0, 5);
    assert.ok(first5.every((r) => r.status === 200), 'first five succeed');
    assert.equal(new Set(first5.map((r) => r.json.id)).size, 5, 'five distinct rows');
    assert.equal(results[5].status, 429, 'sixth is rate limited');

    // rollback check: the rejected key must not have left a row behind
    const list = await request(srv.base, `/v1/signals?userId=${userId}&limit=100`, {
      headers: { 'x-api-key': 'k' },
    });
    assert.equal(list.json.items.length, 5, 'only five rows persisted');
    assert.equal(list.json.items.filter((i) => i.idempotencyKey === keys[5]).length, 0, 'no orphan row');
  } finally {
    srv.stop();
  }
});

// When the limit is already spent and two requests race on the same fresh key,
// the winner inserts then rolls back (over limit) and the loser finds no row.
// That loser must read as rate-limited, never as a DB failure.
test('race-loser on an over-limit key returns 429, not 503', async () => {
  const srv = await startServer({ RATE_LIMIT_PER_MIN: '1' });
  const userId = uid();
  const key = uid('key');
  try {
    // burn the single slot
    assert.equal((await postSignal(srv.base, { body: { userId, type: 't', payload: '0' } })).status, 200);

    const [a, b] = await Promise.all([
      postSignal(srv.base, { idemKey: key, body: { userId, type: 't', payload: 'x' } }),
      postSignal(srv.base, { idemKey: key, body: { userId, type: 't', payload: 'x' } }),
    ]);

    for (const r of [a, b]) {
      assert.ok(r.status === 200 || r.status === 429, `unexpected status ${r.status}`);
      assert.notEqual(r.status, 503, 'no DB-failure status for an over-limit race');
    }

    // nothing from the over-limit burst should have stuck around
    const list = await request(srv.base, `/v1/signals?userId=${userId}&limit=100`, {
      headers: { 'x-api-key': 'k' },
    });
    assert.equal(list.json.items.filter((i) => i.idempotencyKey === key).length, 0, 'no orphan row');
  } finally {
    srv.stop();
  }
});

test('rate limit is per user', async () => {
  const srv = await startServer({ RATE_LIMIT_PER_MIN: '3' });
  const a = uid('a');
  const b = uid('b');
  try {
    for (let i = 0; i < 3; i++) {
      assert.equal((await postSignal(srv.base, { body: { userId: a, type: 't', payload: '1' } })).status, 200);
    }
    assert.equal((await postSignal(srv.base, { body: { userId: a, type: 't', payload: '1' } })).status, 429);
    // b has its own budget
    assert.equal((await postSignal(srv.base, { body: { userId: b, type: 't', payload: '1' } })).status, 200);
  } finally {
    srv.stop();
  }
});
