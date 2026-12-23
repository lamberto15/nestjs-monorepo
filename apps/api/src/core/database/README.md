# core/database

PostgreSQL 18 through Drizzle (`@nestjs/drizzle`), with transactions that
follow the call (nestjs-cls, `@nestjs-cls/transactional`).

- **In a service:** `@InjectTransaction() private readonly db: Database`
  (`database.ts`). Mark a write that must be atomic `@Transactional()`, or wrap
  it in `TransactionHost.withTransaction()`: every query it causes, in any
  service, joins the transaction. Use `afterCommit(fn)` (`after-commit.ts`) for
  in-process side effects that must run once after PostgreSQL commits and be
  dropped on rollback. They are not durable: a process that dies after the
  commit never runs them, so what must happen goes through the outbox
  (core/outbox, `Events`). The caller of `withTransaction()` (or of a
  `@Transactional()` method) waits for them. Under
  `Propagation.NotSupported` or `withoutTransaction()` inside a transaction,
  they wait for that outer commit (and go with its rollback); a raw
  `db.transaction()` is not seen: they run at once, or at an outer
  transaction's commit. `@InjectDrizzle()` is the database outside
  any transaction (health checks, what must outlive a rollback).
- **Tables:** `uuidPk()`, `at()` and `...timestamps()` (`columns.ts`).
  `secretColumns(table, [columns])` (`secret-columns.ts`), next to the table,
  names the columns holding a credential or its hash: no copy of the data
  (a tenant's export) takes them. `withholdColumns(table, [columns])`
  (`withheld-columns.ts`) withholds columns from the runtime app role at
  migrate time via column-level grants while leaving the maintenance role full
  access. It withholds SELECT by default; `{ privileges: ['update'] }` leaves
  them readable but not writable by the app, `['select', 'update']` both.
  With SELECT withheld, every query of the app that reads all the columns
  fails with `42501`: a bare `select()`, a bare `.returning()`, and the
  records engine's `RecordStore` (it reads whole rows), so such a table is
  queried with its columns named (`select({ id: t.id })`,
  `.returning({ id: t.id })`) and is no record feature's table.
- **Errors:** `databaseErrorKind(error)` (`database-errors.ts`):
  `unique_violation`, `foreign_key_violation`, `pool_exhausted`,
  `connection_lost` (down, restarting, out of reach, silent), `statement_timeout`,
  `read_only` (a frozen tenant or a break-glass read,
  core/tenancy), `invalid_text`, `deadlock` (`40P01`), `serialization_failure`
  (`40001`), or undefined.
- **Migrations:** change a `*.tables.ts`, `pnpm db:generate`, commit
  `drizzle/`. Applied as the owner at start when MIGRATE_ON_START is on (the
  default outside production), else once per deploy with `node dist/migrate`;
  under an advisory lock either way, then the months (below), the roles and
  the tenant wall (`migrateAll()`, `migrations.ts`). The pending migrations run in one
  transaction, started again when a lock isn't free within half a second (30
  times at most; every fifth waits long enough for PostgreSQL to stop an
  autovacuum); a migration whose one statement says
  `CONCURRENTLY` (an index on a large table, docs/development.md) runs on
  its own, outside it.
- **Tenancy:** the pool is core/tenancy's (`isolation.connect()`): every
  query is bound to the tenant scope of its context.

## Tables split by month

A log that grows by the million a day (calls, readings, events) is better kept
as one table a month: the newest month's index stays in memory however long
the history, and an old month goes at once instead of row by row. Below some
tens of millions of rows a plain table is as fast and simpler. `months.ts`
does the rest once the table is declared so
([modules/journal](../../modules/journal/README.md) is one):

1. In `*.tables.ts`, a `tenantTable()` with an `at()` column in its primary
   key, after what the table is read by:
   `primaryKey({ columns: [t.tenantId, t.recordId, t.at, t.id] })`.
2. `pnpm db:generate`, then by hand in the new migration, at the end of the
   `CREATE TABLE`: `) PARTITION BY RANGE ("at");`. drizzle-kit has no such
   clause; the table's later changes it writes as any other's.
3. Every migrate makes the months ahead: this one and the next 24,
   `partitions.<table>_2026_12`, in UTC. `partitions.<table>_rest` takes a row
   whose month has no table, and the next migrate moves it to one.

- **Give a query a range of `at`** where it has one: PostgreSQL opens only
  those months. Without, it opens them all, and a thousand of those a second
  is a lot of work.
- **To empty old months**, `monthsBefore()` and `emptyMonth()` in a job's
  `Tenancy.acrossTenants()`: the maintenance role may `TRUNCATE` a month, and
  that is all any role may do to one by its own name. Mind the legal holds
  first (`iam/holds`).
- **What such a table can't have:** a unique index or a foreign key to it
  without `at`, and an index built `CONCURRENTLY` (build it on each month,
  then on the table). A plain table doesn't become one: make a new table and
  copy the rows.

## Roles

The roles on one database (`roles.ts`, run after every migration):

- **DATABASE_URL**, the app's role (api, worker): no superuser, no
  BYPASSRLS, member of nothing, owns nothing, may CREATE nowhere; reads and
  writes every table of `public` and the owner's schemas, but the columns
  withheld from it (above; the audit log's). Made from its URL
  if missing; an existing role's attributes are checked, never changed. A
  superuser or BYPASSRLS role is refused at start.
- **DATABASE_OWNER_URL**, the owner: runs the migrations, makes the other
  roles (CREATEROLE is enough; a managed PostgreSQL's admin works). Only the
  migration needs it.
- **DATABASE_MAINTENANCE_URL**, the maintenance role (BYPASSRLS): cross-tenant
  maintenance (core/tenancy); it alone may empty a month (above). Workers
  only. An owner that is a superuser or has BYPASSRLS itself (the admin of
  some managed PostgreSQLs has) makes it; for another, a superuser makes it
  once by hand, as the error says.
- **`<owner role>_search`**, no login: the word searches run as it
  ([core/tenancy](../tenancy/README.md#word-searches)). The owner makes it.

- **Outside readers** (`readers.ts`): a read-only role for something
  outside the app (a BI tool, a reporting service, a proxy) that reads
  views and nothing else. A module declares it next to its views, in
  `<name>.readers.ts`, found by glob at migrate:

  ```ts
  export const REPORTING_READER = databaseReader({
    role: 'reporting_reader',
    views: [salesByMonth], // pgView()s of the module's *.tables.ts
    password: () => reportingConfig().readerPassword, // a secret() variable
  });
  ```

  The migrate step makes it as the others: LOGIN, no superuser, never
  BYPASSRLS, member of nothing, owning nothing, no TEMP privilege, SELECT on
  its `security_barrier` views and on nothing else (a view taken out of the
  declaration loses its grant), its password set when it no longer works (and
  if `pg_hba.conf` admits the reader only from its own host, migrate still
  applies password rotations and skips the live login check). Without its
  password the role is left alone.

  Row-level security still binds it by default: a view runs as the tables'
  owner, who is bound too, so a session sees nothing of a tenant table until
  it names a tenant, `select set_config('app.tenant_id', '<tenant id>', false)`,
  and then that tenant's rows alone (a view over tables without a wall shows
  every row). Not where the owner is a superuser or has BYPASSRLS (a managed
  PostgreSQL's admin may): the views then show every tenant's rows, and the
  migrate step logs it. Give the migrations an owner of their own there,
  `CREATE ROLE <owner> LOGIN CREATEROLE`, that owns the database. The wall is against bugs, not against a reader that knows a
  tenant's id: give a reader views of what it may see whichever tenant it
  names. Pass `acrossTenants: true` (requires `DATABASE_MAINTENANCE_URL`) to
  copy the views into `reader_across_tenants`, owned by the maintenance role
  (`BYPASSRLS`, `security_barrier = true`, hidden from the app role), with
  `search_path` pointing there; every migrate drops that schema first (a
  copy holds the columns it reads, which a migration may change) and makes
  the copies again after, so they stay gone once no reader asks for them.

  No TEMP privilege means PUBLIC's is revoked, once a reader is declared,
  which only the database's owner may do. Where the owner role is not it (a
  managed PostgreSQL's database made by its admin), run as the database's
  owner `REVOKE TEMP ON DATABASE <db> FROM PUBLIC` and
  `GRANT TEMP ON DATABASE <db> TO <owner role>`: the owner role keeps TEMP,
  which the tenant wall's check needs. A role a module no longer declares stays: drop it by hand
  (`DROP OWNED BY r; DROP ROLE r`, in each database).

Development needs nothing: outside production, the owner defaults to
compose.dev.yaml's superuser and the maintenance role to
`app_maintenance`, both on 127.0.0.1:5432/app; the first start makes the
roles. Every URL must name DATABASE_URL's server and database.

Variables (`database.config.ts`): DATABASE_URL, DATABASE_OWNER_URL,
DATABASE_MAINTENANCE_URL, DATABASE_POOL_MAX (10),
DATABASE_MAINTENANCE_POOL_MAX (3: the maintenance role's connections, on
top), DATABASE_POOL_TIMEOUT_MS (5000), DATABASE_STATEMENT_TIMEOUT_MS (30000),
DATABASE_IDLE_TX_TIMEOUT_MS (60000), DATABASE_APPLICATION_NAME (`api`),
MIGRATE_ON_START.

When the database fails over, the connections to the old server often die in
silence. One that gives no answer five seconds after
DATABASE_STATEMENT_TIMEOUT_MS is closed and replaced, so the app is back 35
seconds after the failover at the latest; a shorter statement timeout brings
it back sooner.

Tests: `database.e2e-spec.ts`, `migrations.e2e-spec.ts`,
`months.e2e-spec.ts`, `readers.e2e-spec.ts`, on the e2e harness
in `test/` (a template database per run, a copy per file, every app
connecting as the run's app role).
