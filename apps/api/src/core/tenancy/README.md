# core/tenancy

The wall between tenants. A tenant is a customer; its rows are seen and
written only in its scope. Modules never know how the wall is built.

## In a module

- **Tables:** `tenantTable(name, columns, extras?, { referenced? })`
  (`tenant-tables.ts`) instead of `pgTable`: it adds `tenantId` and the wall.
  Uniques lead with `t.tenantId`. A key to another tenant table is
  `tenantReference()` (composite, so it can't point into another tenant),
  and the table it points at is declared `{ referenced: true }`. Then
  `pnpm db:generate`. Inserts leave `tenantId` out: it comes from the scope.
- **Tables that name a tenant but are not walled:** `globalTable()` for a
  table read across tenants (memberships, API keys: looked up before the
  tenant is known); its `tenantId` is required and never comes from the
  scope. `tenantTable(..., { nullRows: 'outside' })` for a tenant table
  with rows of no tenant (the audit log): a tenant sees its own, work outside
  every tenant sees the rows of none.
- **A tenant's rows outside the declared tables** (a package's own store):
  a provider marked `@TenantStore('<name>')` (tenant-stores.ts) gives them
  and writes them back, so a tenant's move (modules/tenant-move) carries
  them.
- **Queries:** `@InjectTransaction() db: Database`, as core/database says,
  with no tenant filter: the database binds every query to the scope.
- **`Tenancy`** (global): `tenantId()` (the current one, or
  `TenantScopeMissingError` → 403 `tenant_required`), `run(tenantId, work)`,
  `forEachTenant(job, work, { includeInactive?, tenantIds?, concurrency? })`
  (each active tenant in its scope, read 500 at a time in id order, 4 at
  once by default; `tenantIds`: only those, as a job that asked across
  tenants which have work; one's failure does not stop the others, then
  `TenantRunsFailed` names them),
  `acrossTenants(job, work)` (maintenance that sweeps every tenant at once:
  the maintenance role, never in a request; the job's first run in the
  process is logged, its repeats only at debug),
  `enter(tenantId, { readOnly? })` (what sign-in's guard calls so the rest
  of the request runs in the tenant; `readOnly` for a break-glass read), `create()`, `find()`, `soleTenant()` (TENANCY=single).
- **Jobs:** queue `withTenant(data)`; consume with `TenantWorkerHost`
  (`handle()` runs in the job's tenant) or `inTenantOf(job.data, work)`.

## How it works (row-level security)

- Every tenant table has four policies (`tenant_id` equals the
  transaction-local `app.tenant_id`; with `nullRows`, or both are null),
  row-level security enabled and forced (a searched table has a fifth, below). A global table has one
  `<table>_global` policy. The migrate-time check tells them apart by that
  policy and by whether `tenant_id` is required.
- The app's pool (`row-level-security.ts`, used by DatabaseModule) sends
  every `begin` with `set_config('app.tenant_id', <scope's tenant or ''>,
true)`; a query outside a transaction in a tenant's scope gets a
  transaction of its own, sent with its `begin` and `commit` in one round trip
  (node-postgres' `pipeline`: no `pg-cursor` or `pg-query-stream` on this
  pool); without a tenant it runs unbound, so it sees no
  row and writes none: an insert fails (`TenantScopeMissingError`), a read
  raises nothing. With `UNSCOPED_TENANT_READS=fail`, a read of a tenant table
  by work outside every scope and every request (a job or a listener that
  never entered its tenant) fails too: its transaction is bound to a value
  that is no UUID, the policies' cast refuses it, and the pool answers
  `TenantScopeMissingError`. Requests and `Tenancy.run(null, …)` still read
  no row. A connection given back inside a transaction is
  closed. The scope lives in nestjs-cls (AsyncLocalStorage); every request
  has a context of its own (the CLS middleware).
- **A tenant holds at most half of a process's connections** (`tenant-share.ts`,
  with `TENANCY=multi`), so its slow queries, a search in a million records say,
  keep its own requests waiting and never every tenant's. Past that, its work
  waits its turn (DATABASE_POOL_TIMEOUT_MS), then for a connection as anyone
  does (as long again), and answers 503 `database_busy` when either takes longer.
- Work started in a transaction and not awaited fails once the transaction
  is over ("This work was not waited for"): its connection is another
  request's by then. Await it, or start it with `afterCommit()`
  (core/database).
- Roles (core/database/README.md, "Roles"): the app's role is no superuser
  and has no BYPASSRLS (checked at every start and every migration), and
  owns nothing and belongs to no role (checked at every migration); the
  migrations run as the owner, then force row-level
  security and refuse a tenant table whose policies differ from the
  declaration (an `ALTER POLICY` by hand, a table with `tenant_id` made
  without `tenantTable()`). Cross-tenant work runs as the maintenance role
  (BYPASSRLS), whose pool only exists where DATABASE_MAINTENANCE_URL is set.
  It holds DATABASE_MAINTENANCE_POOL_MAX connections (3), shared by every
  job of the process that works across tenants (retention, digests,
  reports). A pool is a process's: work across tenants that must not wait
  on those jobs (a module's long reads) runs in a process of its own, a
  module's process role (`@ProcessRole()`, core/queues) or a worker given
  only its queue (WORKER_QUEUES, SCHEDULER=off), with a pool of its own. No second named
  pool: the scope can't tell whose sweep a query is, and a process already
  draws that line.
- **Read only** (`readOnly` on the scope: `enter(tenantId, { readOnly: true })`,
  an operator's break-glass request): every transaction begins with `set
transaction read only` before its setting, so PostgreSQL refuses any write
  (25006), a global table's too, and it can't be made read-write again. A
  query outside a transaction gets a read-only one of its own, even without
  a tenant; a checked-out connection runs nothing outside a transaction.
  Work nested in it stays read only (`run()`, `inTenantOf()`, a second
  `enter()`), and `acrossTenants()` is refused.
- What it does not stop: SQL injected into a request runs as the app role and
  may set `app.tenant_id` itself. The wall is against bugs in correct
  queries; parameters are against injection. An outside reader's role
  (core/database, "Outside readers") is bound the same way: it reads the
  tenant it names.

## Word searches

A match of words (`@@`) is no leakproof operator, so under row-level security
PostgreSQL would read all the tenant's rows for it, whatever the index. A
tenant table with a `search` column (a `tsvector`) and a GIN index on
`(tenant_id, search)` (modules/records, `searchIndex()`) therefore gets a
function at every migrate, `tenant_search.<table>(query, newest, most)`
(tenant-search.ts): the ids of the tenant's rows that match, newest first. Ask it
through the seam, `isolation.matching(table, query, { newest, most })`,
and read the rows by those ids as any query does, under the wall.

- It runs as a role of its own, `<owner role>_search`: no login, no
  BYPASSRLS, SELECT on `id` and the index's columns alone. One more policy on
  each searched table (`<table>_search`) lets that role read; the function
  keeps to the tenant by the setting the policies read, and nothing else
  runs as it. The check at migrate accepts that policy for that role only.
- It looks at the tenant's 200 newest rows first: where the words are
  common there, the newest matches are among the newest rows; else it takes
  every match from the index. The planner can't tell: its statistics are of
  all tenants together.
- A `search` column without that index stops the migration.

## Other isolation modes

Everything that depends on the mode is `TenantIsolation`
(`tenant-isolation.ts`), with one implementation. Another mode implements
the same four members: **schema-per-tenant** — `tableWall` declares nothing,
`connect` sets `search_path` to the tenant's schema at each `begin`,
`provision` creates the schema and migrates it, `secure` checks every
tenant schema is at the current migration, and cross-tenant work loops over
schemas. **Database-per-tenant** — `connect` keeps a pool per tenant and
picks it by scope, `provision` creates and migrates a database, `secure`
migrates each. `tenant_id` stays on every table in every mode.

## Frozen tenants

A tenant whose `frozen_at` is set is read only: the `begin` of each of its
transactions also runs `set_config('transaction_read_only', 'on', true)`
when the tenant's row is frozen, so every write of it fails in PostgreSQL
(25006, answered 503 `tenant_read_only`), from every instance, request and
job, and its reads go on. `Tenancy.setFrozen()` sets it; a move uses it
(modules/tenant-move). `Tenancy.restore()` puts back a tenant moved from
another server with its id (with `TENANCY=single`, only into a server with no
tenant yet).

## Variables

`TENANCY` (`multi` | `single`, `tenancy.config.ts`). `FIRST_START_SEED`
(`on`): the first start of a server with no tenant makes the default one
(and the access seed its administrator); the operator CLI sets it `off`, so
a server about to take a moved tenant stays empty. The database roles'
URLs are core/database's.

## Tests

`tenancy.e2e-spec.ts` (the wall in SQL and through the app, pooled
connections, requests, work over tenants, the migrate-time check),
`tenant-job.e2e-spec.ts`, `single-tenant.e2e-spec.ts`, `tenant-tables.e2e-spec.ts`
(global and nullRows tables); fixtures:
`test/fixtures/tenant-items*.ts`.

Not removable: the database's pool is this module's.
