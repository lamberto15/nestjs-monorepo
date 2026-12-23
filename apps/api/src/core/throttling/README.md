# core/throttling

Rate limiting (`@nestjs/throttler`) on every route: `RATE_LIMIT_PER_IP` (1200) requests a minute per IP (the address the HTTP adapter resolved behind the trusted proxies), counted in Redis so the limit holds across instances. Over it: 429 `rate_limited` with `Retry-After`, as problem details. While Redis is unreachable every limited route answers 503 `rate_limit_unavailable` with `Retry-After` at once (fail closed, as readiness does): the limiter has its own connection, with no offline queue and a 1 s reply timeout, so a request never waits for Redis and never runs after its caller left. The app opens that connection before it takes requests, for 2 s at most when Redis is down.

- **A route tightens it** with `@Throttle({ default: { limit, ttl } })` and skips it with `@SkipThrottle()` (health does).
- **The limit per signed-in caller** (`RATE_LIMIT_PER_CALLER`, 600 a minute per user, API client or delegated principal, on every route) is iam/auth's `UserThrottlerGuard`, which runs after authentication; a route changes it with `@UserThrottle()`, and an API client with a limit of its own (`rateLimitPerMinute`, iam/api-clients) counts against that instead. A socket's messages count against it too, each name of message as a route (modules/realtime). The limit per address comes first: a client's limit above `RATE_LIMIT_PER_IP` needs that raised too, or several addresses. Sign-in style limits per group and caller are `@AddressThrottle()`. Both build on `ScaledThrottlerGuard` here.
- **RATE_LIMIT_MULTIPLIER** multiplies every limit (the global one, each `@Throttle()`, the iam ones). For the load test's stack only, whose requests all come from one address: with NODE_ENV=production a value above 1 stops the app unless APP_ENV=loadtest.

Variables (`throttling.config.ts`): RATE_LIMIT_STORE (`redis` default, or `memory` for one instance and tests), RATE_LIMIT_MULTIPLIER (1), NODE_ENV, APP_ENV.

Always there: core is never removed ([apps/api/AGENTS.md](../../../AGENTS.md), "Folders").
