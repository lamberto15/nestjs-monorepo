# Redis

The shared Redis connection (ioredis, Redis 7 or later). BullMQ's jobs and the rate limits live in Redis.

## What it does

- **Prefixes every key** with `REDIS_PREFIX:`, so apps can share a Redis.
- **Backs the `redis` readiness check** of core/health.
- **Replaces a silent connection:** a command unanswered for 15 seconds closes it.
- **Warns at start** when `maxmemory-policy` is not `noeviction`. It says nothing where `INFO` is refused.
- **Never hangs a shutdown.** It is closed last.

## Use it

`RedisModule` is global:

```ts
import type { Redis } from 'ioredis';
import { REDIS } from '../../core/redis/redis.js';

constructor(@Inject(REDIS) private readonly redis: Redis) {}
```

- `redisTimeout.execute(() => …)` (`redis.ts`) bounds a call on a request's path that can do without Redis, to 500 ms. A Redis that stops answering stays `ready` for 15 seconds, and a call waits for its return.
- `RedisService.ping()` is `true` while Redis answers a `PING` within 2 seconds. It never throws.
- BullMQ and others build their own connections from `redisOptions()` or `producerRedisOptions()` (`redis.ts`). A producer fails fast while Redis is away; a worker waits for it.

## Settings

| Variable | Default | Does |
|----------|---------|------|
| `REDIS_URL` | `redis://127.0.0.1:6379` | The server; `rediss://` turns TLS on, the path is the database number. A secret. |
| `REDIS_PASSWORD` | none | Replaces the URL's password, so `REDIS_PASSWORD_FILE` can give it. A secret. |
| `REDIS_SENTINELS` | none | `host:port` of each sentinel, comma separated; `REDIS_URL` then gives only the user, password, database and TLS. |
| `REDIS_SENTINEL_NAME` | `mymaster` | The monitored master's name. |
| `REDIS_PREFIX` | `app` | Prefix of every key and queue. |
| `REDIS_AWAY` | `refuse` | What requests get while Redis is unreachable. `refuse`: 503, and the process is not ready. `serve`: they go on uncounted ([rate limiting](../throttling/README.md)), and the process stays ready. |

## Limits

- **With `REDIS_AWAY=serve`, `/health` says nothing of Redis.** A warning in the log does, once for each outage. Jobs wait for Redis either way, and what needs it still fails.
- **Run Redis with `maxmemory-policy noeviction`.** Otherwise queued jobs and rate limits can be evicted with no error.
