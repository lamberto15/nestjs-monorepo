# Quotas

Limits per tenant, set by the deployment's operators. The module that owns a limited thing calls it to check the limit.

## What it does

- **Two kinds.** A stock quota limits what a tenant has (members, records, bytes). A rate quota limits what it uses per UTC day or month (mails, AI tokens).
- **A tenant's limit** is its own, else its plan's, else the `default` plan's, else the quota's `default`, else unlimited.
- **Operators manage** plans and per-tenant limits. A change of a tenant's quotas is audited as `tenant.quotas-changed` in both tenants. Plan changes are audited too.
- **Metrics:** with a stock quota keyed `storageBytes` (attachments has one), [metrics](../../core/metrics/README.md) reports `tenant_storage_bytes{tenant}` and, for tenants with a limit, `tenant_storage_limit_bytes{tenant}`.

## Use it

Declare the quota in the module that owns the thing and register it in that module's imports.

```ts
import { defineQuota } from '../../modules/quotas/quota.js';
import { QuotasModule } from '../../modules/quotas/quotas.module.js';

export const SEATS = defineQuota({ key: 'invoices.seats', label: 'Seats', kind: 'stock',
  count: (db) => db.$count(seats) }); // runs in the tenant's scope
export const REMINDERS = defineQuota({ key: 'invoices.reminders', label: 'Reminders a day', kind: 'rate', period: 'day' });

@Module({ imports: [QuotasModule.forFeature(SEATS, REMINDERS)] })
export class InvoicesModule {}
```

```ts
await this.quotas.assertRoom(SEATS);      // in the transaction that creates, before the insert
await this.quotas.consume(REMINDERS);     // 429 when the day is used up
```

A record feature gets a stock quota on its live records from `quota: { label: 'Invoices' }` in `RecordsModule.forFeature()` (422 `quota_exceeded` on create and restore).

**Stock** (`assertRoom(quota, adding = 1)`):

- It locks that quota's row for the tenant until your commit. Parallel creates never pass the last place. Other quotas do not wait.
- What is used is what `count()` returns, so deletes and purges need no call. What brings something back, such as a restore, does.
- Past the limit: 422 `quota_exceeded`.

**Rate** (`consume(quota, amount = 1, tenantId?)`):

- Past the limit: 429 `quota_exceeded` with `quota.resetsAt` and `Retry-After`. Nothing is taken.
- `tryConsume()` returns `{ allowed, used, limit, resetsAt }` instead of throwing.
- It is counted in Redis, atomically across instances. With Redis down or slower than 500 ms, the call is allowed and logged.

`limitOf(quota, tenantId?)` and `used(quota, tenantId?)` serve views and your own budgets.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/quotas` | `Quota.read` | Your tenant's use against its limits. |
| `GET /v1/quotas/plans` | Operators, `Quota.setLimits` | Lists plans. |
| `PUT /v1/quotas/plans/{name}` | Operators, `Quota.setLimits` | Sets a plan. |
| `DELETE /v1/quotas/plans/{name}` | Operators, `Quota.setLimits` | Deletes a plan. 404 if unknown. |
| `GET /v1/tenants/{id}/quotas` | Operators, `Quota.setLimits` | A tenant's plan and limits. |
| `PUT /v1/tenants/{id}/quotas` | Operators, `Quota.setLimits` | `{ plan?, limits? }`; `null` removes a tenant limit. 404, 400 `validation_failed`. |

`Quota.setLimits` is for users, never while impersonating.

## Limits

- An API client's daily request quota belongs to [usage](../usage/README.md), as do meters, which limit nothing.
- The storage metrics read 500 tenants at most per reading, one reading at a time, 30 seconds apart. With more tenants they take turns, and each keeps its last value until then.

## Remove it

`pnpm module:remove quotas` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
AI, attachments, deliverability and records use it, so it goes only after them and everything built on them. The dry run prints the order.
