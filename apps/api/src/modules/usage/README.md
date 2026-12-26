# Usage

Counts what each API client calls, per UTC day and route, with an optional daily request quota per client. It also keeps meters: counts per tenant and day that modules declare, for plans and billing.

## What it does

- **API key requests are counted** without anything to declare on a route. Users, guests, `/health`, `/api` and requests refused before the handler are not.
- **A client with a daily quota** gets `X-Quota-Limit` and `X-Quota-Remaining` on every response. Past it: 429 `quota_exceeded` with `X-Quota-Reset` and `Retry-After` (seconds to midnight UTC).
- **The quota is exact.** A request takes its place on entry, so parallel requests never pass it. A refused one is given back.
- **Meters** count what a module does (documents generated, messages sent). They limit nothing.
- **A change of quota** applies on the client's next request and is audited as `client.quota-changed`.

## Use it

Set a client's quota when you create it (`dailyQuota` on `POST /v1/access/clients`) or later:

```http
PUT /v1/access/clients/{id}/daily-quota
{ "dailyQuota": 10000 }
```

To count something in your module, declare a meter and register it:

```ts
import { UsageModule } from '../../modules/usage/usage.module.js';
import { defineMeter, UsageMeters } from '../../modules/usage/usage.meters.js';

export const INVOICES_SENT = defineMeter({ key: 'invoices.sent', label: 'Invoices sent' });

@Module({ imports: [UsageModule.forFeature(INVOICES_SENT)] })
export class InvoicesModule {}
```

```ts
await this.meters.increment(INVOICES_SENT); // meters: UsageMeters; (meter, amount = 1, day?)
```

- `increment` runs in your transaction and tenant, so it counts only if the change commits.
- The day's row stays locked until then. Keep the call near the end of a long transaction.
- Pass `day` (a `Date` or `'YYYY-MM-DD'`) for work that crosses midnight. A future day is refused.
- It throws for a meter that is not registered, or an amount that is not a whole number from 1.
- Two meters with one key stop the start.

`UsageModule.forFeature()` brings `UsageMeters` only, not the request counting.

A meter limits nothing. A rate quota ([quotas](../quotas/README.md), `consume()`) limits and forgets its counts each period. To do both, call both.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/access/clients/{id}/usage` | `Usage.read` | A client's requests per day and route (`?from=&to=`). |
| `PUT /v1/access/clients/{id}/daily-quota` | `Usage.setClientQuota` | Sets the daily quota; `null` removes it. |
| `GET /v1/usage` | API clients | Your own usage. A user gets 403. |
| `GET /v1/usage/meters` | `Usage.read` | The meters per day. |

- `Usage.read` and `Usage.setClientQuota` are for users, never while impersonating.
- Usage answers `{ from, to, days: [{ day, total, routes }], total, dailyQuota }`. The default is the last 30 days, at most 400. Today is counted live.
- Meters answer `{ items: [{ id, meter, label, day, count }], nextCursor }` and follow the [list conventions](../../../../../docs/api-conventions.md#lists): `?meter=`, `?day.gte=`, `?sort=-day`, `?count=true`. A meter no longer declared keeps its rows, with `label: null`.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `USAGE` | `on` | `off`: no counting, meters or routes; client quotas are stored but not enforced. |
| `USAGE_RETENTION_DAYS` | `400` | Days of rolled-up usage and meter rows kept. |

## Limits

- With Redis down or slower than 500 ms, requests go through uncounted, and it is logged.
- Old counts are deleted every night. This is an operator's setting, not a tenant's retention rule.
- Tenant limits are [quotas](../quotas/README.md), not this module.

## How it works

- After a response (or a hang-up), an interceptor adds to a Redis hash per tenant, client and day: `tenant:<tenantId>:usage:<clientId>:<yyyy-mm-dd>` (3 days TTL).
- A job at 00:20 UTC copies finished days into `api_usage`, then deletes those counters and old rows.
- In `app.module.ts`, keep `UsageModule` after `SharedIdempotencyModule` and before `SharedHttpClientModule`. A replayed request is then not counted, and is answered past the quota.

## Remove it

`pnpm module:remove usage` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
The web app's API clients pages call the usage route. Delete or mark that code first.
