# How a request travels

What happens between a request and its response, and in which order. You need this when you add a guard or an interceptor, or wonder why a request was refused.

```text
request
  1 before Nest      request id, security headers, CORS, CSRF, body size, request log
  2 guards           rate limit → who is calling → what they may do → bots → SSO → mode
  3 interceptors     idempotency → usage → retries of outbound calls
  4 handler          validation → controller → service → repository
  5 response         the declared fields only, or a problem (RFC 9457)
```

## 1. Before Nest

`setupHttp` (`core/http/http-setup.ts`) gives the request its id (`X-Request-Id`), security headers, compression, CORS when `CORS_ORIGINS` is set, CSRF protection, the body size limit and the `/v1` version.

## 2. Guards: may it go on?

In this order, and the first refusal answers:

| Guard | Asks | Refusal |
| --- | --- | --- |
| Rate limit, per address | Too many requests from here? | 429 |
| Sign-in | Who is calling? It then enters their tenant. | 401, unless the route is `@Public()` |
| Rate limit, per caller | Too many from this caller? | 429 |
| Two-factor and onboarding | Is there a step they must finish first? | 403 |
| Access | Does the route's `@Can()` allow it? A route that declares nothing is refused. | 403 |
| Captcha | On routes marked `@Captcha()` | 403 |
| SSO required | Must this tenant's people use their own sign-on? | 403 |
| Mode | Is the deployment read-only or in maintenance? | 503 |

A route's own guards (`@RecentAuthentication()`, `@OperatorOnly()`) run after these.

## 3. Interceptors: around the handler

- **Idempotency** is outermost. A repeated create gets the first response, and nothing inside it runs again.
- **Usage** counts an API client's calls against its daily quota.
- **Retries** of the outbound calls a handler makes are innermost.

## 4. The handler

Zod validates the body, query and parameters first. Then each layer has one job:

- the **controller**: HTTP only. Parameters in, one service call, a status code out;
- the **service**: the rules;
- the **repository**: the queries. PostgreSQL adds the tenant ([tenancy](tenancy.md)).

A service checks the record itself: whether this caller may change *this* one. A record they may not read answers 404, not 403, so its existence stays private.

## 5. The response

The response keeps only the fields its schema declares, so a new column never leaks. Errors are problem details with a stable `code` and the request id ([errors](api-conventions.md#errors)).

## Adding a guard or an interceptor

The order of global guards and interceptors is the order of the modules in `app.module.ts`, and each has a comment there that says why. Put a new one where it belongs, then run `app.module.e2e-spec.ts`: it boots every module and fails when something gets in front of idempotency.

Global guards also run for sockets and MCP tools, so code that reads the request checks `context.getType()` first ([pitfalls](pitfalls.md#permissions-and-the-request-pipeline)).

## Next

[core/http](../apps/api/src/core/http/README.md), [iam/auth](../apps/api/src/iam/auth/README.md) and [iam/access](../apps/api/src/iam/access/README.md) have the details of each step.
