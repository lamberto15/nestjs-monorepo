# Rate limiting

Limits how often an address or a signed-in caller may call each route (`@nestjs/throttler`).

## What it does

- **Limits every route per address**, `RATE_LIMIT_PER_IP` requests a minute to one route. The address is the one behind the trusted proxies (`TRUST_PROXY`, [core/http](../http/README.md)).
- **Then limits per signed-in caller**, `RATE_LIMIT_PER_CALLER` a minute to one route, per user, API client or delegated principal. This runs after authentication ([iam/auth](../../iam/auth/README.md)).
- **Over a limit:** 429 `rate_limited` with `Retry-After`.
- **Counts in Redis**, so a limit holds across instances.
- **Fails closed.** While Redis is unreachable, every limited route answers 503 `rate_limit_unavailable` with `Retry-After`, at once. With `REDIS_AWAY=serve` ([core/redis](../redis/README.md)), a route with only the limits every route has goes on, uncounted. One with a limit of its own (`@Throttle()`, `@UserThrottle()`, `@AddressThrottle()`: sign-in, sign-up, captcha) still answers 503.

## Use it

```ts
import { minutes, Throttle } from '@nestjs/throttler';

@Throttle({ default: { limit: 5, ttl: minutes(1) } })
@Post('send')
send() {}
```

| You want | Use |
|----------|-----|
| A tighter limit per address | `@Throttle({ default: { limit, ttl } })` |
| No limit per address | `@SkipThrottle()` (health does) |
| Another limit per signed-in caller | `@UserThrottle({ limit, ttl })` (iam/auth) |
| One budget for a group of sign-in style routes | `@AddressThrottle()` (iam/auth) |

## Settings

| Variable | Default | Does |
|----------|---------|------|
| `RATE_LIMIT_STORE` | `redis` | `redis`, or `memory` for one instance and tests. |
| `RATE_LIMIT_MULTIPLIER` | `1` | Multiplies every limit; for load tests only. |
| `RATE_LIMIT_PER_IP` | `1200` | Requests a minute to one route from one address. |
| `RATE_LIMIT_PER_CALLER` | `600` | Requests a minute to one route from one signed-in caller. |
| `APP_ENV` | none | `loadtest` allows a multiplier above 1 in production. |

## Limits

- **With `NODE_ENV=production`, a multiplier above 1 stops the app** unless `APP_ENV=loadtest`.
- The per-address limit comes first. An API client's own `rateLimitPerMinute` ([iam/api-clients](../../iam/api-clients/README.md)) replaces the per-caller limit. Above `RATE_LIMIT_PER_IP`, raise that too, or use several addresses.
- A socket's messages count per caller too, each message name as a route ([modules/realtime](../../modules/realtime/README.md)).

## How it works

- The limiter has its own Redis connection, with no offline queue and a 1 second reply timeout. A request never waits for Redis, and never runs after its caller left.
- The app opens that connection before it takes requests, for 2 seconds at most when Redis is down.
- With `REDIS_AWAY=serve`, one request a second asks whether Redis is back; the others don't wait. An error Redis answers with (`READONLY`, `OOM`) is a 503 whatever the setting says.
- `ScaledThrottlerGuard` is the base of the guards here and in iam.
