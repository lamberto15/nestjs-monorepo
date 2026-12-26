# How tenants are kept apart

A tenant is a customer of your deployment: a company with its own people, roles, records and settings. All tenants share one database and one app, and none can see another's rows.

## The wall is in PostgreSQL

Every tenant table has a `tenant_id` and row-level security policies. At the start of each transaction the app tells PostgreSQL which tenant it is, and PostgreSQL answers with that tenant's rows only.

```mermaid
sequenceDiagram
  participant C as Caller
  participant A as API
  participant P as PostgreSQL
  C->>A: GET /v1/invoices
  A->>A: Tenant is Acme
  A->>P: Begin as Acme
  A->>P: Select invoices
  P-->>A: Acme's only
  A-->>C: 200
```

So a query has no tenant filter, and a forgotten one can't leak:

```ts
// The rows of the caller's tenant. There is nothing to add, and nothing to forget.
await this.db.select().from(invoices);
```

The app connects as a role that owns nothing and can't bypass the policies. It refuses to start as a superuser. The migration refuses to finish when a tenant table lacks its policies.

**What it does not stop is SQL injection:** injected SQL runs as the same role and could name another tenant. Query parameters stop that, which is one reason the template forbids raw SQL.

## Where the tenant comes from

- **A request:** from who is calling. Sign-in's guard puts the request in the tenant of the session, token or API key.
- **A job:** from its data. It is queued with `withTenant()` and runs in that tenant.
- **Work across tenants** (retention, digests): asked for by name. `tenancy.forEachTenant()` walks them one at a time. `tenancy.acrossTenants()` reads them all at once, as the maintenance role, and never runs in a request.

Outside a tenant, a tenant table shows no rows and takes none.

One account may belong to several tenants, with different roles in each, and switches between them ([identity](identity.md)).

## One tenant or many

`TENANCY` decides:

| | `multi` (default) | `single` |
| --- | --- | --- |
| Tenants | many | one, made at the first start |
| Operators | the members of the tenant `OPERATOR_TENANT` names | the members of the one tenant |
| New tenants | the CLI, the operators' routes, or self sign-up | none |

What an operator may do is still their role's.

Both keep the same tables, `tenant_id` and policies. That is why a project may start with one tenant and become multi-tenant with a setting, not a data migration.

## Fairness

With `TENANCY=multi`, one tenant holds at most half of a process's database connections, so its slow queries don't block the others. API clients and callers have rate limits of their own ([API conventions](api-conventions.md#rate-limits)), and [quotas](../apps/api/src/modules/quotas/README.md) cap what a tenant may store.

## A customer that needs its own server

It gets the same image on a server of its own, usually with `TENANCY=single`, and its tenant moves there with three commands: [moving a tenant](moving-a-tenant.md).

## Why not a schema or a database per tenant?

One schema means one migration for everyone, one connection pool, and cheap small tenants. Modules ask the tenancy module for "the tenant's database" and never know how the wall is built, so another strategy can sit behind the same seam. It waits until someone needs it ([decisions](decisions.md)).

## Next

- Declaring tables, jobs and cross-tenant work: [core/tenancy](../apps/api/src/core/tenancy/README.md).
- The life of a tenant (sign-up, domains, deactivation, deletion): [iam/tenants](../apps/api/src/iam/tenants/README.md).
