import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';

// test files run in separate processes, so ask the OS for a free port rather
// than handing out a fixed sequence that would collide across files
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// unique ids so reruns don't collide on the shared sqlite file
export function uid(prefix = 'u') {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

export async function startServer(env = {}) {
  const port = await freePort();
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: String(port), ...env },
    stdio: 'ignore',
  });
  const base = `http://localhost:${port}`;
  await waitForHealth(base);
  return { proc, base, stop: () => proc.kill() };
}

async function waitForHealth(base, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await request(base, '/healthz', { method: 'GET' });
      if (res.status === 200) return;
    } catch {
      // server not up yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server did not become healthy');
}

export function request(base, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const h = { ...headers };
    if (data) h['content-type'] = 'application/json';
    const req = http.request(`${base}${path}`, { method, headers: h }, (res) => {
      let chunks = '';
      res.on('data', (d) => (chunks += d));
      res.on('end', () => {
        let json = null;
        try {
          json = chunks ? JSON.parse(chunks) : null;
        } catch {
          json = chunks;
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// convenience: POST a signal
export function postSignal(base, { apiKey = 'k', idemKey, body }) {
  const headers = { 'x-api-key': apiKey };
  if (idemKey) headers['idempotency-key'] = idemKey;
  return request(base, '/v1/signals', { method: 'POST', headers, body });
}
