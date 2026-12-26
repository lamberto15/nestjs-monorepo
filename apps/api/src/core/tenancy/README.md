# Tenancy

The wall between tenants. A tenant is a customer, and its rows are seen and written only in its scope. Modules never know how the wall is built.

## What it does

- **PostgreSQL enforces the wall** with row-level security. A query needs no tenant filter.
- **Every request and job has a scope.** Sign-in's guard sets it for a request, `withTenant()` for a job.
- **Without a tenant, a tenant table shows no row and takes none.** Over HTTP, work that needs a tenant answers 403 `tenant_required`.
- **A frozen or break-glass scope is read only.** PostgreSQL refuses any write (503 `tenant_read_only`).
- **With `TENANCY=multi`, one tenant holds at most half of a process's connections.** Its slow queries never block every other tenant. Past that, its work waits `DATABASE_POOL_TIMEOUT_MS` for its turn, then as long for a connection, then answers 503 `database_busy`.
- **With `TENANCY=single`, there is one tenant**, made at the first start. Creating another is a 409 `single_tenant`.
- **`GET /v1/features` has a `tenancy` key**: `multi` or `single`.

## Use it

### Tables

```ts
import { uuidPk, timestamps } from '../../core/database/columns.js';
import { tenantTable } from '../../core/tenancy/tenant-tables.js';

export const invoices = tenantTable(
  'invoices',
  { id: uuidPk(), number: text('number').notNull(), ...timestamps() },
  (t) => [uniqueIndex('invoices_number_idx').on(t.tenantId, t.number)],
);
```

Then run `pnpm db:generate`.

- `tenantTable()` adds `tenantId` and the wall. Inserts leave `tenantId` out: it comes from the scope.
- Lead every unique index with `t.tenantId`.
- A key to another tenant table is `tenantReference()`. It is composite, so it cannot point into another tenant. Declare the target table with `{ referenced: true }`.
- `tenantTable(..., { nullRows: 'outside' })` is for a table with rows of no tenant (the audit log). A tenant sees its own rows; work outside every tenant sees the rows of none.
- `globalTable()` is for a table that names a tenant but is read across tenants (memberships, API keys). Its `tenantId` is required and never comes from the scope. **It has no wall: filter by `tenantId` yourself.**

In services, inject `@InjectTransaction() db: Database` ([core/database](../database/README.md)) and query with no tenant filter.

### The `Tenancy` service (global)

| Call | Does |
|------|------|
| `tenantId()` | The current tenant, or `TenantScopeMissingError` (403 `tenant_required`). |
| `current()` | The current scope, or `undefined`. |
| `run(tenantId, work)` | Runs `work` as that tenant, or as none with `null`. Refused inside an open transaction of another scope. |
| `forEachTenant(job, work, options)` | Runs `work` once per active tenant, in its scope. |
| `acrossTenants(job, work)` | Maintenance over every tenant at once, as the maintenance role. Never in a request. |
| `enter(tenantId, { readOnly? })` | Puts the rest of the request in a tenant. Sign-in's guard calls it. |
| `create()`, `find()` | Makes or reads a tenant. |
| `soleTenant()` | The one tenant, with `TENANCY=single`. |
| `setFrozen()`, `restore()` | Freezes a tenant; puts back a moved one. |

- `forEachTenant()` reads tenants 500 at a time in id order and runs 4 at once by default. Options: `includeInactive`, `tenantIds` (only those), `concurrency`.
- One tenant's failure does not stop the others. `TenantRunsFailed` then names them.
- The first `acrossTenants()` run of a job in a process is logged; repeats only at debug.

### Jobs

Queue `withTenant(data)`. Consume it with `TenantWorkerHost`, whose `handle()` runs in the job's tenant, or with `inTenantOf(job.data, work)`. A job without a `tenantId` is refused.

```ts
await this.queue.add('send', withTenant({ invoiceId }));
```

### A store of your own

A tenant's rows outside the declared tables (a package's own store) need a provider marked `@TenantStore('<name>')` (`tenant-stores.ts`). It reads and restores them, so moving a tenant ([modules/tenant-move](../../modules/tenant-move/README.md)) carries them.

## Word searches

Under row-level security, PostgreSQL would read all of a tenant's rows for a word match (`@@`), whatever the index. So a tenant table with a `search` column (a `tsvector`) and a GIN index on `(tenant_id, search)` gets a function at every migrate: `tenant_search.<table>()`. `searchIndex()` of [modules/records](../../modules/records/README.md) declares the index.

Ask through `isolation.matching(table, query, { newest, most })`. It gives SQL for a `FROM`: one row with the matching `ids`, newest first, and `complete`. When more than `most` rows match, `ids` holds the `newest` of them and `complete` is false. Read the rows by id, under the wall.

- The function runs as `<owner role>_search`: no login, no `BYPASSRLS`, `SELECT` on `id` and the index's columns only.
- One more policy on each searched table (`<table>_search`) lets that role read. The function keeps to the tenant by the same setting as the other policies. The migrate check accepts that policy for that role only.
- It looks at the tenant's 200 newest rows first. Where the words are common there, the newest matches come from them; otherwise it takes every match from the index.
- **A `search` column without that index stops the migration.**

## Settings

| Variable | Default | Does |
|----------|---------|------|
| `TENANCY` | `multi` | `multi` or `single`. The wall and `tenant_id` stay in both, so switching needs no data migration. |
| `FIRST_START_SEED` | `on` | The first start of an empty server makes the first tenant and administrator. The operator CLI sets it `off`, so a server can take a moved tenant. |
| `UNSCOPED_TENANT_READS` | `empty` | What a tenant table read outside every scope and request does: `empty` shows no row; `fail` throws `TenantScopeMissingError`. |

The database roles' URLs are [core/database](../database/README.md#roles)'s.

## Limits

- **The wall is against bugs in correct queries, not against SQL injection.** Injected SQL runs as the app role and may set `app.tenant_id` itself. Parameters are what stop injection.
- **An outside reader's role is bound the same way**: it reads the tenant it names ([outside readers](../database/README.md#outside-readers)).
- **Await work started in a transaction.** Unawaited work fails once the transaction is over ("This work was not waited for"). Start it with `afterCommit()` if it must run later.
- **The maintenance pool is shared** by every job of a process that works across tenants (retention, digests, reports): `DATABASE_MAINTENANCE_POOL_MAX` connections.
- Long cross-tenant reads that must not wait on those jobs run in a process of their own: a `@ProcessRole()` (core/queues), or a worker given only its queue (`WORKER_QUEUES`, `SCHEDULER=off`).
- There is no second named pool: the scope cannot tell whose sweep a query is.
- **A tenant's first large import is slow to read until PostgreSQL has analyzed the table.** Until then it takes the tenant for an empty one, and finds one row by its id by reading all of the tenant's. The migration makes that soon: every table with a `tenant_id` is analyzed after 500 rows and a thousandth of it changed, a minute later at most. By default it is a tenth. Set your own with `alter table … set (autovacuum_analyze_scale_factor = …)`; the migration leaves it.

## How it works

Row-level security:

- Every tenant table has four policies: `tenant_id` equals the transaction-local `app.tenant_id` (with `nullRows`, or both are null). Row-level security is enabled and forced.
- A global table has one `<table>_global` policy.
- The pool sends every `begin` with `set_config('app.tenant_id', <tenant or ''>, true)`. A query outside a transaction, in a tenant's scope, gets a transaction of its own in one round trip.
- That uses node-postgres' `pipeline`, so `pg-cursor` and `pg-query-stream` do not work on this pool.
- Without a tenant, a query runs unbound: it reads no row, and an insert fails (`TenantScopeMissingError`).
- With `UNSCOPED_TENANT_READS=fail`, work outside every scope and request (a job or listener that never entered its tenant) fails on reads too. Requests and `Tenancy.run(null, …)` still read no row.
- A connection given back inside a transaction is closed. The scope lives in nestjs-cls (AsyncLocalStorage).

Checks:

- At every start and migration, the app role is no superuser and has no `BYPASSRLS`.
- At every migration, it owns nothing and belongs to no role ([roles](../database/README.md#roles)).
- Migrations run as the owner, then force row-level security.
- They **refuse a tenant table whose policies differ from its declaration**: an `ALTER POLICY` by hand, or a `tenant_id` table made without `tenantTable()`.

Read-only scope (`enter(tenantId, { readOnly: true })`, an operator's break-glass request):

- Every transaction begins `set transaction read only`, so PostgreSQL refuses any write (25006), to a global table too.
- A query outside a transaction gets a read-only one, even without a tenant.
- Nested work (`run()`, `inTenantOf()`, a second `enter()`) stays read only, and `acrossTenants()` is refused.

Frozen tenants:

- While `frozen_at` is set, every transaction of the tenant is read only, on every instance, request and job. Reads go on.
- `Tenancy.setFrozen()` sets it; a move uses it. Call it outside the tenant's scope.
- `Tenancy.restore()` puts back a moved tenant with its id. With `TENANCY=single`, only into a server with no tenant yet.

## Other isolation modes

- Everything that depends on the mode is `TenantIsolation` (`tenant-isolation.ts`), which has one implementation. Another mode implements the same members.
- **Schema per tenant:** `tableWall` declares nothing, `connect` sets `search_path` at each `begin`, `provision` creates and migrates the schema, `secure` checks every schema is current, and cross-tenant work loops over schemas.
- **Database per tenant:** `connect` keeps a pool per tenant, `provision` creates and migrates a database, `secure` migrates each.
- `tenant_id` stays on every table in every mode.
