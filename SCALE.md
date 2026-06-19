# Scale Plan — 10k RPS

The service is small (write a signal, list signals, rate limit, idempotency), so
the scaling story is mostly about moving the two pieces of mutable state — the
rate-limit counters and the idempotency record — out of process, and putting a
real database behind the writes.

## Data model / indexes
Move off single-file SQLite to Postgres (or another networked RDBMS).

- **Unique index on `idempotency_key`** — this is what makes idempotency atomic.
  The insert either succeeds or hits the constraint; on conflict we read back the
  existing row. No check-then-insert. Use a partial unique index
  (`WHERE idempotency_key IS NOT NULL`) so keyless signals aren't forced unique.
- **Composite index on `(user_id, created_at DESC)`** — the list endpoint filters
  by `user_id` and orders by `created_at`, so this index serves it without a sort.
- Keep rows narrow; `payload` as `text`/`jsonb`. Partition by time (monthly) if
  retention is long so the hot set stays small and old partitions can be dropped.

## Connection pooling
Each app instance keeps a small pool (e.g. 10–20 connections). At 10k RPS you run
many instances, and Postgres tops out in the low hundreds of connections, so put
**PgBouncer** (transaction pooling) in front. App pools talk to PgBouncer, not
directly to Postgres, which keeps total backend connections bounded.

## Caching
- **Cache reads** of `GET /v1/signals` per `(user_id, limit)` in Redis with a
  short TTL (1–5s) if the list endpoint gets hot. Invalidate on write for that
  user, or just let the short TTL absorb it.
- **Don't cache writes or idempotency lookups in a way that can go stale** — the
  idempotency check must read the source of truth (the unique index). A stale
  "not found" would let a duplicate through. Redis is still involved here, but as
  the authoritative store described below, not as a lazy cache.

## Rate limiting across instances
The in-process Map only works for one instance. With N instances behind a load
balancer, a user's requests spread across all of them, so the counter has to be
shared. Move it to **Redis**, keeping the same `checkAndConsume` interface:

- Sliding window: a sorted set per user (`ZADD` timestamp, `ZREMRANGEBYSCORE` to
  drop old entries, `ZCARD` to count) — accurate but a few ops per request.
- Cheaper fixed window: `INCR` a `rl:{userId}:{minute}` key and `EXPIRE` it 60s.
  One round trip, slightly burstier at window edges. Good enough for most cases.

Wrap the whole thing in a Lua script (or a MULTI) so increment-and-check is atomic
and bursts can't slip past the limit.

## Idempotency across instances
Already handled correctly by the **DB unique constraint**, which is global, so it
survives multiple instances and restarts out of the box — no extra coordination
needed. The optional Redis pre-check (described under Caching) just trims load off
the DB for repeated keys; the constraint stays the source of truth.

## Message queue (async processing)
The current write is cheap, so inline is fine. If signals later trigger expensive
work (fan-out, enrichment, webhooks), make the endpoint do only the durable write
+ idempotency, then push a job onto a queue (Kafka/SQS/Redis Streams) keyed by the
signal id. Consumers scale independently and the request path stays fast. Use the
signal id as the dedupe key so reprocessing is safe.

## Horizontal scaling
- App is stateless once the rate limiter and idempotency live in Redis/Postgres,
  so scale out behind a load balancer and autoscale on CPU / p99 latency.
- Redis: start single-primary with replicas; shard by `userId` if the rate-limit
  key space gets hot.
- Postgres: primary for writes, read replicas for the list endpoint.

## Failure modes
- **Transient DB errors / locks** — retry with exponential backoff + jitter (see
  `src/retry.js`). Retries are safe because keyed inserts can't duplicate.
- **DB down** — return 503 fast (already done) and add a circuit breaker so we
  stop hammering a dead DB; shed load instead of queueing requests forever.
- **Redis down** — decide the rate-limiter's failure mode explicitly: fail-open
  (serve traffic, lose limiting) for availability, or fail-closed for protection.
  Fail-open is usually right for a non-critical limiter.

## 10k RPS sketch
LB → ~10–20 stateless app instances → PgBouncer → Postgres (primary + replicas),
with Redis for rate limiting and read caching. Writes are a single indexed insert,
reads hit an index or cache, so the bottleneck is the DB write path — size the
primary and partition accordingly, and push any heavy downstream work to a queue.
