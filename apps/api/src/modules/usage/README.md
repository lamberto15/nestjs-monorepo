# modules/usage

What each API client calls, per UTC day and route, and an optional daily
request quota per client; and the meters modules declare, per tenant and day
([Meters](#meters)). A route declares nothing to be counted: every request
authenticated with an API key is metered (users, guests, `/health` and `/api`
are not, nor requests refused before the handler).

- **Counting** (`UsageInterceptor`, global): once the response is done (or
  the caller hung up) it `HINCRBY`s the Redis hash
  `tenant:<tenantId>:usage:<clientId>:<yyyy-mm-dd>` (field `<METHOD> <route pattern>`
  and `_total`; 3 days TTL). Redis down or slower than 500 ms: requests go through, uncounted, logged.
- **Quota**: set with the client (`dailyQuota` on `POST /v1/access/clients`, through `@ClientQuota()`), or `PUT /v1/access/clients/{id}/daily-quota { dailyQuota }` (`Usage.setClientQuota`;
  null removes it; audited as `client.quota-changed`), stored in `api_client_quotas`. A client with one
  gets `X-Quota-Limit` and `X-Quota-Remaining`; past it, 429 `quota_exceeded` with `X-Quota-Reset` and
  `Retry-After` (seconds to midnight UTC). Exact: a request takes its place on entry, atomically, so parallel
  requests never pass it; a refused one is given back. A change applies on the client's next request.
- **Roll-up** (`UsageRollupJob`, 00:20 UTC, one instance): copies days before today into `api_usage`,
  tenant by tenant, deletes those counters and rows older than USAGE_RETENTION_DAYS. Reports merge rows and
  live counters, so today is always included.
- **Routes**: `GET /v1/access/clients/{id}/usage?from=&to=` (`Usage.read`), `GET /v1/usage` (the calling
  client's own; a user gets 403). Answer `{ from, to, days: [{ day, total, routes }], total, dailyQuota }`;
  default the last 30 days, at most 400.
- **Order**: list `UsageModule` in `app.module.ts` after `SharedIdempotencyModule` (a replay is not
  counted, and is answered past the quota) and before `SharedHttpClientModule`.

## Meters

What a module counts per tenant and UTC day, kept for plans and billing (documents generated, messages
sent). Declared where it is counted, and registered in that module's imports:

```ts
export const DOCUMENTS_GENERATED = defineMeter({ key: 'documents.generated', label: 'Documents generated' });
@Module({ imports: [UsageModule.forFeature(DOCUMENTS_GENERATED)], … })
// in a service: await this.meters.increment(DOCUMENTS_GENERATED, amount = 1, day?)  (UsageMeters)
```

- **Counting**: `increment(meter, amount = 1, day?)` adds to the meter's row of the UTC day (today by default, or an explicit `Date` / `'YYYY-MM-DD'` for work crossing midnight; a day after today is refused) in `usage_meters` in one upsert
  (`count = count + excluded.count`), so concurrent increments add up exactly, the first of the day included.
  It runs in the caller's transaction and tenant: counted only if the change commits, and the day's row stays
  locked until then (keep it near the end of a long transaction). A meter not registered, or an amount that
  is not a whole number from 1, throws. Two meters with one key fail the start.
- **History**: `GET /v1/usage/meters` (`Usage.read`): `{ items: [{ id, meter, label, day, count }], nextCursor }`,
  the list conventions ([api-conventions](../../../../../docs/api-conventions.md#lists)): `?meter=`,
  `?meter.in=`, `?day.gte=&day.lte=`, `?sort=-day`, cursor or `?page=` pages, `?count=true`.
  A meter no longer declared keeps its rows, with `label: null`.
- **Kept** USAGE_RETENTION_DAYS, deleted by the nightly roll-up with the clients' rows; as the audit log's,
  an operator's setting, not a tenant's retention rule (modules/retention).
- **Beside quotas**: a meter limits nothing; a rate quota (`modules/quotas`, `consume()`) limits and forgets
  its counts each period. A module that must do both calls both.
- `UsageModule.forFeature()` brings `UsageMeters` only (`UsageMetersModule`), not the global interceptor,
  whose place stays this module's line in `app.module.ts`.

Variables (`usage.config.ts`): USAGE (`off`: no metering, meters not counted, no routes, no roll-up, quotas
stored but not enforced; default `on`), USAGE_RETENTION_DAYS (400: the clients' rows and the meters' days).
Tenant limits are `modules/quotas`.

Remove: `pnpm module:remove usage` ([removing-a-module](../../../../../docs/removing-a-module.md)).
