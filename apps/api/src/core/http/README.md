# HTTP

The conventions every route shares: errors, validation, responses, lists, security headers and the OpenAPI document. [API conventions](../../../../../docs/api-conventions.md) says how a route uses them.

## What it does

- **Errors are problem details** (RFC 9457, `application/problem+json`): `type`, `title`, `status`, `detail`, a stable `code`, `instance`, `requestId`, and `errors: [{ path, message }]` for validation. Unexpected errors never show their internals.
- **Infrastructure errors have codes**, with `Retry-After` on the 503s:
  - A busy pool, a deadlock, a serialization failure or a database that is down: 503 `database_busy`.
  - A cancelled statement: 503 `database_timeout`.
  - A unique or foreign key violation no service mapped: 409 `conflict`.
  - A value the database cannot read or hold (a malformed id, a huge number): 400 `invalid_value`.
- **Input is validated** against the route's Zod schema (400 `validation_failed`). A NUL character in any text is refused too.
- **Responses are checked** against the schema the route documents. Undeclared keys are dropped. A response off its schema is a 500, with the route and keys in the log. `?fields=` and `?include=` responses are not checked.
- **Every request has an `X-Request-Id`**: the caller's if safe (8 to 128 characters of letters, digits, `.`, `_`, `:`, `-`), else a new UUID.
- **Security:** security headers (HSTS for two years, subdomains included), CORS, CSRF protection and proxy trust.
  - A write from another website's page is a 403, except from `CORS_ORIGINS` and on `crossOriginRoutes`. Callers that send no `Origin` or `Sec-Fetch-Site` are unaffected.
- **Routes are versioned in the URL** (`/v1`). Version-neutral ones use `VERSION_NEUTRAL`.
- **Responses are gzipped**, except server-sent events.

## Use it

Validate and document with one schema:

```ts
@Post()
@ApiCreatedResponse({ standardSchema: invoiceSchema })
create(@Body({ schema: createInvoiceSchema }) dto: CreateInvoiceDto) {
  return this.invoices.create(dto);
}
```

`@Query({ schema })` and `@Param('id', { schema })` work the same. `@SerializeOptions({ schema })` also declares a response.

| You want | Use |
|----------|-----|
| Map your own error class | `ProblemDetailsFilter.map(MyError, (error) => new ConflictException(…))`, in your module's folder |
| A larger or smaller JSON body | `@JsonBodyLimit('2mb')` (a compressed body is then a 415) |
| Filters, `sort=`, `fields=` | `listQuery()` and `@ApiListQuery()` |
| Cursor or page pagination | `pagination.ts`: `pageSchema()`, `toPage()`; `walkList()` for exports |
| `ETag`, 304 and `If-Match` | `@Etag()` and `assertUnchanged()` (412 `precondition_failed`) |
| Retire a route | `@Deprecated({ since, sunset, link, successor })` |
| Validate a redirect target | `redirectPath` (a schema for a path of the web app) |
| Name a route in metrics | `routeKey` |
| Keep answering in maintenance or read-only mode | `@AllowInMaintenance()`; `@MaintenanceSource()` tells realtime connections ([modules/mode](../../modules/mode/README.md)) |
| Add a key to `GET /v1/features` | `@Feature({ name: schema })` on a `FeatureSwitch` provider, or `switchFeature()` ([modules/features](../../modules/features/README.md)) |
| Hide a route from MCP and the AI assistant | `@AgentExclude()`: use it on streaming, binary or sensitive routes |
| Let another site post to a route | `csrfExclusions` (the route must authenticate the post itself) |
| Let any website's page call your routes with a token | `crossOriginRoutes` (below) |

Some routes are for pages you don't know in advance: a widget on a customer's website, which calls the API with a token its server asked for. Name them when your module's file loads:

```ts
crossOriginRoutes.set('widgets', { path: 'widgets', version: '1' }); // /v1/widgets and all below it
```

- Every origin may call them, and the browser sends no cookie with such a call. An origin in `CORS_ORIGINS` keeps its cookie there.
- They are outside the CSRF protection, so each must refuse the session cookie: take a delegated principal ([iam/auth](../../iam/auth/README.md)) or check a token yourself.
- To let in only the websites a tenant names, compare `Origin` with your own setting where you check the token.

For a URL a tenant gives you, fetch with `safeFetch()` (`safe-fetch.ts`), which guards against server-side request forgery:

```ts
const fetch = safeFetch({ timeoutMs: 10_000, maxBytes: 16 * 1024 });
```

- It takes `https` only, with no credentials in the URL.
- It refuses private, loopback, link-local and metadata addresses, and checks the address it connects to.
- It follows no redirect.
- `safeAddress(hostname)` gives a public address of a name, for a connection that is not HTTP (a mail server).
- `destinationProblem(url)` applies the URL rules in a schema.

**OpenAPI:** a route that needs a sign-in names its schemes: `@ApiCookieAuth('user-session')`, `@ApiBearerAuth('user-token' | 'api-key')`. An end-to-end test fails on a route that does not.

## Routes

| Route | Who | Does |
|-------|-----|------|
| `GET /api` | Anyone, unless off | Swagger UI. |
| `GET /api-json` | Anyone, unless off | The OpenAPI document. |
| `GET /api-yaml` | Anyone, unless off | The same, as YAML. |

`OPENAPI` turns all three on or off.

## Settings

| Variable | Default | Does |
|----------|---------|------|
| `PORT` | `3000` | The port the API listens on. |
| `KEEP_ALIVE_TIMEOUT_MS` | `65000` | Idle keep-alive time; keep it above your load balancer's, or it answers 502. |
| `APP_URL` | `http://localhost:3000` | This API's public origin, for the links it hands out. |
| `WEB_URL` | `APP_URL` | The web app's base URL: mail links open it, OIDC and SSO sign-ins land on it. |
| `CORS_ORIGINS` | none | Browser apps on other origins, comma separated: CORS and CSRF trust. |
| `CURSOR_KEYS` | one kept in the database | Keys sealing list cursors, newest first. A secret. |
| `TRUST_PROXY` | loopback and private networks | Proxies whose `X-Forwarded-For` gives the client address. Name yours, so no other host picks its own. |
| `OPENAPI` | on outside production | `off` serves no `/api`. |

With `NODE_ENV=production`, the Content Security Policy also upgrades insecure requests.

## Limits

| What | Limit |
|------|-------|
| JSON body | 100 KB (413 `payload_too_large`) |
| JSON nesting | 100 levels (400) |
| Text field of a body | declare at most 30,000 characters |
| Form body (`urlencoded`) | 512 KB, 100 parameters |
| Path parameter | 2048 characters (414) |
| Page size | 50 by default, 100 at most |
| Total with `count=true` | counted to 10,000, then `totalCapped` |
| `page=` | no page starts past row 10,000: use the cursor |
| `filter=` | 30 conditions, groups 3 deep, 50 values per list |
| `sort=` | 3 fields |
