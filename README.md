# Signals Challenge (Node.js + Fastify)

Build a minimal production-leaning service that can **handle load**, **rate limit**, and **avoid duplicates** via idempotency.

## Endpoints (to keep)
- `POST /v1/signals`
  - body: `{ "userId": "string", "type": "string", "payload": "string" }`
  - headers: `X-API-Key`, `Idempotency-Key` (optional)
  - behaviors:
    - **Rate limit** per `userId`: `RATE_LIMIT_PER_MIN` per minute (default 5).
    - **Idempotency**: same `Idempotency-Key` should not create duplicates.
- `GET /v1/signals?userId=...&limit=...`
- `GET /healthz`

## Your Tasks
1. **Implement a robust rate limiter** in `src/rateLimit.js`.
2. **Make idempotency safe across scale** in `src/signals.js`.
3. **Handle DB failure** gracefully with retry/backoff.
4. **Think for 10k RPS.** Add a `SCALE.md`.
5. **Finish the tests** in `tests/*.test.js`.

## Deliverables
- Working service, passing tests, updated README, SCALE.md.
- Optional deploy link.

## Running
```
npm install
cp .env.example .env   # set API_KEY etc.
npm run dev            # starts on PORT (default 8080)
npm test               # node --test
```

## How I implemented this

**Rate limiter** (`src/rateLimit.js`) — a sliding window log per `userId`: I keep
the timestamps of recent hits and drop anything older than 60s, then allow the
request if we're under the limit. It runs synchronously start-to-finish, so a
burst of parallel requests in one process still gets counted one at a time — no
racing counter. The Map sits behind a clear seam; in production you swap it for
Redis (a sorted set, or `INCR`+`EXPIRE` per minute) to make it multi-instance
safe, same interface.

**Idempotency** (`src/signals.js` + the unique index in `src/db.js`) — no
check-then-insert. There's a fast path that returns the existing row for a known
key, but the real guarantee is the `UNIQUE` constraint on `idempotency_key`: we
just attempt the insert, and if a concurrent request beat us to the same key the
DB rejects it, we catch the constraint error and return the row that won. Same
resource for the same key, even under concurrent requests or after a restart.
Keyed requests resolve idempotency *before* the limiter and only the request
that actually inserts the row is charged, so any number of concurrent identical
requests collapse to one create + one charge — replays never get a 429.

**Retry / backoff** (`src/retry.js`) — `withRetry` wraps the DB calls and retries
transient errors (the simulated failures / `SQLITE_BUSY`) with exponential backoff
plus jitter. Constraint violations are not transient, so they bubble straight up
to the idempotency handler. Retries are safe to repeat because keyed inserts can't
duplicate — the unique index sees to that.

See [SCALE.md](./SCALE.md) for the 10k RPS plan.

---

## Extra Production Constraints (must pass)

- **Atomic Idempotency:** Survive concurrent requests and restarts. Avoid check-then-insert races; use a DB-level unique constraint or atomic upsert pattern. Return the same resource for identical `Idempotency-Key`.
- **Concurrency-Safe Rate Limit:** Must behave correctly under burst and parallel calls. Naive in-memory counters that race will fail hidden checks. Explain how this becomes multi-instance safe.
- **Transient DB Failures:** Implement retry/backoff (with jitter) or circuit breaker when DB errors occur (we simulate via `DB_FAIL_RATE`). No duplicates on retry.
- **Scale Plan (10k RPS):** Fill `SCALE.md` with a clear, concise approach (indexes, pooling, caching, queues, horizontal scale, idempotency store).

> We will run additional **hidden concurrency/multi-instance tests** during evaluation.
