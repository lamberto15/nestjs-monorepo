# API conventions

What every route of the API shares. Read it when you call the API or add a route. The code is in [`apps/api/src/core/http`](../apps/api/src/core/http/README.md). A module never repeats these rules: it declares what is its own, and the shared code does the rest.

A request (it needs a signed-in user with the permission):

```http
POST /v1/legal-holds
Cookie: __Host-sid=<session>
Content-Type: application/json
Idempotency-Key: 6f1c2a9e-8d0b-4b52-9a57-3b1f4c0e2d11

{ "subject": "Widgets", "reason": "Case 1" }
```

Its error response, when no permission subject is named `Widgets`:

```http
HTTP/1.1 400 Bad Request
Content-Type: application/problem+json; charset=utf-8
```

```json
{
  "type": "about:blank",
  "title": "Bad Request",
  "status": 400,
  "detail": "No permission subject is named Widgets: a hold on it would hold nothing.",
  "code": "unknown_subject",
  "instance": "/v1/legal-holds",
  "requestId": "…"
}
```

## Versions

- Routes are versioned in the URI. `/v1/...` is the default.
- A breaking change ships as `/v2` next to `/v1`: `@Version('2')` on a route, or `@Controller({ version: '2' })`.
- A route with no version uses `VERSION_NEUTRAL`: `/health` and the docs at `/api`.

## Errors

Every error is RFC 9457 problem details (`application/problem+json`), as above.

- **`code`** is stable and for programs. **`detail`** is for people.
- **`errors`** lists the fields of a `validation_failed`, each with a dotted `path`:

  ```json
  "errors": [{ "path": "lines.1.quantity", "message": "…" }]
  ```

- **Unexpected errors** answer 500 with a fixed message. The internals stay in the logs; find them by `requestId`.
- **Extra fields** an exception carries are kept (`retryAfter`, `etag`). A `retryAfter` also sets the `Retry-After` header.

An exception that names no code gets one from its status:

| Status | Code | Status | Code |
| --- | --- | --- | --- |
| 400 | `bad_request` | 415 | `unsupported_media_type` |
| 401 | `unauthorized` | 422 | `unprocessable_entity` |
| 403 | `forbidden` | 429 | `rate_limited` |
| 404 | `not_found` | 500 | `internal_error` |
| 405 | `method_not_allowed` | 502 | `bad_gateway` |
| 409 | `conflict` | 503 | `unavailable` |
| 410 | `gone` | 504 | `timeout` |
| 412 | `precondition_failed` | other | `http_<status>` |
| 413 | `payload_too_large` | | |

The database and the queue have their own:

| Case | Answer |
| --- | --- |
| Two requests race for one unique key | The loser gets 409 `conflict`, or the module's own code. |
| A request refers to what another just deleted | 409 `conflict` |
| A value the database can't read or hold (a malformed id, a huge number) | 400 `invalid_value` |
| The database is busy or unreachable | 503 `database_busy`, with `Retry-After` |
| A statement takes too long | 503 `database_timeout`, with `Retry-After` |

If the connection drops while you save, check whether it was saved before you retry.

**In a module:**

- Map your own error classes in your folder: `ProblemDetailsFilter.map(MyError, (error) => new ConflictException(...))`.
- Add your own codes (`feature_off`, `reauthentication_required`, `legal_hold`, ...). Each module README lists them.

## Request ids

Every response has `X-Request-Id`. A request's own value is kept when it is 8 to 128 characters of `A-Za-z0-9._:-`. Otherwise a UUID replaces it. Problem details repeat it as `requestId`.

## Validation and declaring a route

Zod schemas validate bodies, queries and parameters, through the global `StandardSchemaValidationPipe`. From `apps/api/src/iam/holds/holds.controller.ts`:

```ts
@Post()
@IdempotentRoute()
@ApiCreatedResponse({ standardSchema: legalHoldSchema })
place(@Body({ schema: placeLegalHoldSchema }) dto: PlaceLegalHoldDto) {}

@Get()
@ApiOkResponse({ standardSchema: legalHoldPageSchema })
list(@Query({ schema: LEGAL_HOLD_LIST.schema }) query: ListQuery) {}
```

A path parameter is `@Param('id', ParseUUIDPipe)` or `@Param('id', { schema })`.

The same schemas produce the OpenAPI document, so types can't drift from what a route accepts.

**Responses are enforced too** (`ResponseSchemaInterceptor`):

- Each response goes through the schema of its status. A key the schema does not declare (a `tenantId`, a hash) is never sent.
- A response off its schema is a 500. The log names the route and the keys.
- `@SerializeOptions({ schema })` names another schema for a route.
- Responses narrowed by `?fields=` or widened by `?include=` are not checked. They are built from declared names.

| Limit | Value | Over it |
| --- | --- | --- |
| JSON body | 100 KB, or `@JsonBodyLimit()` | 413 `payload_too_large` |
| Compressed body on a `@JsonBodyLimit()` route | not accepted | 415 |
| JSON nesting | 100 levels | 400 |
| Path parameter | 2048 characters | 414 |

## Lists

A list route declares its fields once with `listQuery()` (`list-query.ts`), and `@ApiListQuery()` documents them. Only declared fields, operators and sorts are accepted. Anything else is a 400 that names it.

**Filters.**

- Flat: `?status=draft`, `?status.in=a,b`, `?title.contains=x`, `?createdAt.gte=...`.
- Operators: `eq`, `ne`, `in`, `notIn`, `contains`, `notContains`, `startsWith`, `endsWith`, `gt`, `gte`, `lt`, `lte`, `between`, `isNull`.
- `in` and `notIn` take at most 50 values.
- Nested: `?filter=` takes a JSON tree of `and` and `or` groups, at most 30 conditions and 3 levels.
- Flat and nested filters are combined with AND. Your read permission is applied outside all of it.

**Sorting and fields.**

- `?sort=-createdAt,title`: at most 3 declared sortable fields, then the id. A record's field sorts only when declared `.sortable()`, which also indexes it (modules/fields).
- `?fields=title,status` returns only those, and `id`.

**Pages.**

| Parameter | Does |
| --- | --- |
| `limit` | Page size: 50 by default, at most 100. |
| `cursor` | The last answer's `nextCursor`. Send the same `sort`. |
| `page` | Pages by number instead (`?page=3`). |
| `count=true` | Adds `total`, and `pageCount` with `page`. |

- A page is `{ items, nextCursor }`. `nextCursor: null` ends the list.
- `total` counts up to 10,000, or 1,000 with `?q=`. Past that, `totalCapped` is true.

**Which to use:**

| | Cursor | Page number |
| --- | --- | --- |
| For | Infinite scroll, "load more", exports, jobs, syncs | A table that jumps to page 7 |
| Cost | The same however deep | Skipped rows are still read |
| Rows written meanwhile | Never skipped or repeated | May shift to the next page |
| Limit | None | A page can't start past row 10,000 (400 on `page`) |

Past row 10,000, filter or use the cursor. A sort is fast with an index on its columns.

**Cursors are sealed.** A sorted cursor carries the last row's sort values, which a field permission may hide, so it is AES-GCM ciphertext under `CURSOR_KEYS`. A cursor that was changed, made for another sort or sealed with a key no longer listed is a 400. Without `CURSOR_KEYS`, a key made once is kept in the database, so every instance opens the others' cursors.

**Hidden fields.** You can't filter, search or sort by a field you may not read: the list refuses the query. Otherwise its values would show, one probe at a time.

## ETags and If-Match

A route marked `@Etag()` answers with a strong `ETag` (a hash of what it sends) and `Cache-Control: private, no-cache`.

| You send | Result |
| --- | --- |
| `GET` with a matching `If-None-Match` | 304 |
| A write with `If-Match`, record changed since | 412 `precondition_failed`, with the current `etag` in the body |
| A write with `If-Match: *` | Always matches |
| A write without `If-Match` | It goes ahead |

A service checks with `assertUnchanged()`. Records answer every read with a tag and check `If-Match` on writes ([modules/records](../apps/api/src/modules/records/README.md)).

## Idempotency-Key

A write route takes `@IdempotentRoute()` ([core/idempotency](../apps/api/src/core/idempotency/README.md)). A retry with the same key gets the first response, marked `Idempotent-Replayed: true`. Keys are kept 24 hours, per caller and tenant.

| Status | Code | When |
| --- | --- | --- |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` | No key, and `IDEMPOTENCY=required` (the default). |
| 409 | `IDEMPOTENCY_KEY_IN_USE` | The first request is still running. Retry after `Retry-After`. |
| 422 | `IDEMPOTENCY_KEY_REUSED` | The key was used for a different request. |

## Rate limits

Every route is limited twice, counted in Redis so the limits hold across instances. Each route has a counter of its own: the limits are not one total for all routes.

| Limit | Counted per | Default a minute | A route changes it with |
| --- | --- | --- | --- |
| `RATE_LIMIT_PER_IP`, before sign-in | client address | 1200 | `@Throttle()` |
| `RATE_LIMIT_PER_CALLER`, after | user, API client or delegated principal | 600 | `@UserThrottle()` |

- Callers behind one address don't share the second counter.
- Over either: 429 `rate_limited` with `Retry-After` (and `Retry-After-user` for the second).
- `@SkipThrottle()` opts out of both. Sign-in routes use `@AddressThrottle()`.
- An API client may have its own limit in place of the second (`rateLimitPerMinute`, set with `POST /v1/access/clients` or `PATCH /v1/access/clients/{id}`; `null` for the default). A bulk import is then sized for that client alone. The limit per address still applies first.
- While Redis is unreachable, a limited route answers 503 `rate_limit_unavailable` with `Retry-After`, at once.
- The client address comes from `X-Forwarded-For`, trusted only from the proxies `TRUST_PROXY` names (loopback and private networks when unset).

See [core/throttling](../apps/api/src/core/throttling/README.md).

## CORS and CSRF

- A web app on the API's own origin needs nothing.
- List other browser origins in `CORS_ORIGINS`. They may call with the session cookie, and they may write.
- CORS exposes `X-Request-Id`, `Retry-After`, `Content-Language`, `ETag`, `Location` and `Idempotent-Replayed`.
- A write from any other website's page is a 403, on all routes (CSRF protection).
- Requests with no `Origin` or `Sec-Fetch-Site` (curl, other servers, webhooks) are not affected.
- A route another site must post to (a SAML sign-in) is added to `csrfExclusions` by its module, and authenticates the post itself.
- Routes that any website's page may call, with a token and never the cookie, are named in `crossOriginRoutes` by their module ([core/http](../apps/api/src/core/http/README.md#use-it)).

## Security headers

Responses carry HSTS (two years, subdomains included), `nosniff` and a strict Content-Security-Policy. Outside production the CSP leaves out `upgrade-insecure-requests`, so plain-HTTP development works. Responses are gzip-compressed, except server-sent events.

## Deprecation

`@Deprecated({ since, sunset?, link?, successor? })` on a route or controller:

- adds `Deprecation` (RFC 9745), `Sunset` (RFC 8594) and `Link` headers;
- marks the operation `deprecated` in OpenAPI, so the typed client gets `@deprecated`;
- counts calls in the metric `deprecated_route_calls`.

Remove a route only after its sunset date shows no calls.

## Switches and maintenance

- **Switches:** `@Feature({ name: schema })` on a provider reports one switch of `GET /v1/features`. The module that owns the capability reads its own setting, so the answer matches its routes ([modules/features](../apps/api/src/modules/features/README.md)). A route behind a switch that is off answers 404 `feature_off`.
- **Read-only and maintenance:** `APP_MODE` or the `platform.mode` setting turns them on ([modules/mode](../apps/api/src/modules/mode/README.md)). Writes (read-only) or every request (maintenance) answer 503 `read_only` or `maintenance` with `Retry-After: 30`. A route that must keep working carries `@AllowInMaintenance()`: health, sign-in, the operators' routes.

## OpenAPI and the realtime manifest

`/api` serves Swagger UI and `/api-json` the document, outside production. `OPENAPI=on` serves them in production too, and `OPENAPI=off` nowhere. Schemas come from the routes' Zod schemas.

| Command | Does |
| --- | --- |
| `pnpm openapi:dump` | Writes the document without starting the app. |
| `pnpm client:generate` | Builds the typed client in `packages/api-client` from it. |
| `pnpm client:check` | Fails when the committed client is stale. |

The document also has `x-realtime-events`: for each event a module defines with `defineRealtimeEvent`, its name, description and payload schema (a component named `Realtime<Name>Event`). The typed client turns it into `RealtimeEventPayloads`. See [modules/realtime](../apps/api/src/modules/realtime/README.md).

## Credentials

A route needs credentials unless it is marked `@Public()`. Three kinds are accepted ([iam/auth](../apps/api/src/iam/auth/README.md)):

| Kind | For | You send | From |
| --- | --- | --- | --- |
| Session cookie | Browsers | `__Host-sid` (`sid` when `SESSION_COOKIE_SECURE` is off) | `POST /v1/auth/sign-in` |
| Access token (JWT, 15 minutes) | Mobile apps, CLIs | `Authorization: Bearer <token>` | `POST /v1/auth/token`, renewed with `POST /v1/auth/token/refresh` |
| API key | Systems | `Authorization: Bearer sk_<id>_<secret>` | `/v1/access/clients` ([iam/api-clients](../apps/api/src/iam/api-clients/README.md)) |

A module may add a fourth: its own token, for a caller the app keeps no account for. It reaches only the routes that module opens to it ([delegated principals](identity.md#delegated-principals)).

## Next

- [Identity and access](identity.md): who may do what.
- [How a request travels](request-lifecycle.md): the order of guards and interceptors.
