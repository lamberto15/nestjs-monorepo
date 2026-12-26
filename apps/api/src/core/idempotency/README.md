# Idempotency keys

A client that retries a write with the same `Idempotency-Key` header gets the first response, and the write runs once (`@nestjs/idempotency`, stored in PostgreSQL).

## What it does

- **Replays the first response** to a retry, with `Idempotent-Replayed: true`.
- **Scopes keys by caller and tenant.** Two callers, or one person in two tenants, never see each other's responses. Callers with no sign-in share one scope.
- **Keeps records 24 hours.** They are encrypted at rest.
- **Stores no 5xx and no 429**, so those retries run again. Other errors are replayed like successes.

| Code | Status | When |
|------|--------|------|
| IDEMPOTENCY_KEY_REQUIRED | 400 | The route requires a key and none was sent. |
| IDEMPOTENCY_KEY_INVALID | 400 | The key is not 1 to 255 printable ASCII characters. |
| IDEMPOTENCY_KEY_IN_USE | 409 | The first request is still running. Retry after `Retry-After`. |
| IDEMPOTENCY_KEY_REUSED | 422 | The key was used for a different request. |
| IDEMPOTENCY_RECORD_UNREADABLE | 500 | The stored response cannot be opened. The write does not run again. |

## Use it

```ts
import { IdempotentRoute } from '../../core/idempotency/idempotent-route.js';

@IdempotentRoute() // or { required: false } to choose for this route
@Post(':id/send')
send(@Param('id') id: string) {}
```

```http
POST /v1/invoices/{id}/send
Idempotency-Key: 6f1c2a9e-8d0b-4b52-9a57-3b1f4c0e2d11
```

- A record feature's create already takes a key.
- The OpenAPI document follows `IDEMPOTENCY`, and Swagger UI makes a fresh key for every Execute.

## Settings

| Variable | Default | Does |
|----------|---------|------|
| `IDEMPOTENCY` | `required` | `required` refuses a marked route without a key; `optional` only honours one sent. |
| `IDEMPOTENCY_KEYS` | made once, kept in the database | Keys sealing stored responses, base64, newest first. A secret. |

## Limits

- A key left by a crashed instance is blocked for 60 seconds.
- One instance deletes expired records every hour, a thousand at a time.
- A replay passes through no other interceptor, so it is neither metered nor held to a quota.

## How it works

- The scope reads `request.user` as `{ kind, id, tenantId }`.
- **Order matters.** Its global interceptor must be the outermost: in `app.module.ts`, list it before the usage module and `SharedHttpClientModule`, whose resilience retries routes.
