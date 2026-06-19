import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, postSignal, request, uid } from './helpers.js';

test('healthz is open and returns ok', async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.base, '/healthz', { method: 'GET' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true });
  } finally {
    srv.stop();
  }
});

test('missing or wrong api key is rejected', async () => {
  const srv = await startServer();
  const userId = uid();
  try {
    const noKey = await request(srv.base, '/v1/signals', {
      method: 'POST',
      body: { userId, type: 't', payload: 'x' },
    });
    assert.equal(noKey.status, 401);

    const badKey = await postSignal(srv.base, { apiKey: 'nope', body: { userId, type: 't', payload: 'x' } });
    assert.equal(badKey.status, 401);
  } finally {
    srv.stop();
  }
});

test('invalid body returns 400', async () => {
  const srv = await startServer();
  try {
    const res = await postSignal(srv.base, { body: { type: 't' } }); // no userId
    assert.equal(res.status, 400);
  } finally {
    srv.stop();
  }
});

test('post then get returns the signal newest-first', async () => {
  const srv = await startServer({ RATE_LIMIT_PER_MIN: '1000' });
  const userId = uid();
  try {
    await postSignal(srv.base, { body: { userId, type: 't', payload: 'first' } });
    await postSignal(srv.base, { body: { userId, type: 't', payload: 'second' } });

    const res = await request(srv.base, `/v1/signals?userId=${userId}&limit=10`, {
      headers: { 'x-api-key': 'k' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.items.length, 2);
    assert.equal(res.json.items[0].payload, 'second');
  } finally {
    srv.stop();
  }
});

test('get without userId returns 400', async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.base, '/v1/signals', { headers: { 'x-api-key': 'k' } });
    assert.equal(res.status, 400);
  } finally {
    srv.stop();
  }
});
