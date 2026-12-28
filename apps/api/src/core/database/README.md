# Database

PostgreSQL 18 through Drizzle (`@nestjs/drizzle`), with transactions that follow the call. It also runs the migrations and makes the database roles.

## What it does

- **Transactions follow the call** (nestjs-cls, `@nestjs-cls/transactional`): every query inside one joins it, in any service.
- **Every query is bound to the current tenant.** The connection pool is [core/tenancy](../tenancy/README.md)'s.
- **Migrations run under an advisory lock**, then make the months of split tables, the roles and the tenant wall.
- **The app role cannot bypass row-level security.** A superuser or `BYPASSRLS` role in `DATABASE_URL` is refused at start.
- **A dead connection is replaced.** One that gives no answer five seconds after `DATABASE_STATEMENT_TIMEOUT_MS` is closed. After a failover the app is back within 35 seconds, sooner with a shorter statement timeout.

## Use it

```ts
import { Transactional, InjectTransaction } from '@nestjs-cls/transactional';
import { afterCommit, type Database } from '../../core/database/database.js';

@Injectable()
export class InvoicesService {
  constructor(@InjectTransaction() private readonly db: Database) {}

  @Transactional()
  async issue(id: string) {
    // Every query here, and in the services it calls, is one transaction.
    await afterCommit(() => this.refreshCache(id));
  }
}
```

- **Atomic writes:** `@Transactional()`, or `TransactionHost.withTransaction()`.
- **Outside any transaction:** `@InjectDrizzle()`, for health checks and writes that must outlive a rollback.

`afterCommit(fn)` runs a side effect once, after PostgreSQL commits. A rollback drops it.

- **It is not durable.** A process that dies after the commit never runs it. What must happen goes through the outbox (core/outbox, `Events`).
- The caller of `withTransaction()`, or of a `@Transactional()` method, waits for it.
- Under `Propagation.NotSupported` or `withoutTransaction()` inside a transaction, it waits for the outer commit and goes with its rollback.
- A raw `db.transaction()` is not seen: the callback runs at once, or at an outer transaction's commit.

### Tables

- **Columns:** `uuidPk()`, `at()` and `...timestamps()` (`columns.ts`).
- **Secret columns:** `secretColumns(table, [columns])`, next to the table, names the columns holding a credential or its hash. No copy of the data takes them (a tenant's export).
- **Withheld columns:** `withholdColumns(table, [columns])` hides columns from the app role with column-level grants, applied at migrate. The maintenance role keeps full access.
  - It withholds `SELECT` by default. `{ privileges: ['update'] }` leaves them readable but not writable; `['select', 'update']` does both.
  - With `SELECT` withheld, every app query that reads all columns fails with `42501`: a bare `select()`, a bare `.returning()`, and the records engine's `RecordStore`.
  - Name the columns instead: `select({ id: t.id })`, `.returning({ id: t.id })`. Such a table cannot be a record feature's table.
  - Code that reads any table whole selects `readableColumns(table)`. A tenant's export leaves the withheld columns out; its [move](../../modules/tenant-move/README.md) takes them, as the maintenance role.
- **Tenant data:** declare it with `tenantTable()` ([core/tenancy](../tenancy/README.md)).

### Errors

`databaseErrorKind(error)` (`database-errors.ts`) returns one of these, or `undefined`:

| Kind | Cause |
|------|-------|
| `unique_violation` | A unique index or constraint refused the row. |
| `foreign_key_violation` | A foreign key refused the change. |
| `pool_exhausted` | No free connection in time. |
| `connection_lost` | PostgreSQL is down, restarting, full, out of reach or silent. |
| `statement_timeout` | PostgreSQL cancelled the statement. |
| `read_only` | A write on a frozen tenant or in a break-glass read ([core/tenancy](../tenancy/README.md)). |
| `invalid_text` | A value PostgreSQL cannot read or hold. |
| `lock_timeout` | A lock was not free within `lock_timeout`. |
| `deadlock` | PostgreSQL aborted one of two transactions (`40P01`). |
| `serialization_failure` | A concurrent commit conflicted (`40001`). |

### Migrations

1. Change a `*.tables.ts` file.
2. Run `pnpm db:generate`.
3. Commit `drizzle/`.

- **Applied at start** when `MIGRATE_ON_START` is on (the default outside production). In production, run `node dist/migrate` once per deploy. Both run as the owner.
- **One transaction** holds the pending migrations. When a lock is not free within half a second, it starts again, 30 times at most. Every fifth try waits long enough for PostgreSQL to stop an autovacuum.
- **`CONCURRENTLY`** (an index on a large table): make it the only statement of its migration. It runs on its own, outside the transaction ([development](../../../../../docs/development.md)).

## Tables split by month

A log that grows by the million a day (calls, readings, events) is better kept as one table a month. The newest month's index stays in memory, and an old month goes at once. Below some tens of millions of rows, a plain table is as fast and simpler. [modules/journal](../../modules/journal/README.md) is split this way.

1. In `*.tables.ts`, declare a `tenantTable()` with an `at()` column in its primary key, after what the table is read by: `primaryKey({ columns: [t.tenantId, t.recordId, t.at, t.id] })`.
2. Run `pnpm db:generate`. Then edit the new migration by hand: end the `CREATE TABLE` with `) PARTITION BY RANGE ("at");`. drizzle-kit has no such clause; it writes later changes as usual.
3. Every migrate makes this month and the next 24, `partitions.<table>_2026_12`, in UTC. `partitions.<table>_rest` takes a row whose month has no table, and the next migrate moves it.

- **Give a query a range of `at`** where it has one: PostgreSQL then opens only those months. Without it, it opens them all.
- **Empty old months** with `monthsBefore()` and `emptyMonth()`, in a transaction, in a job's `Tenancy.acrossTenants()`.
  - The maintenance role may `TRUNCATE` a month. That is all any role may do to a month by its own name.
  - Check the legal holds first (`iam/holds`).
- **Such a table cannot have** a unique index or a foreign key to it without `at`.
- **No `CONCURRENTLY` index on it:** build the index on each month, then on the table.
- **A plain table does not become one:** make a new table and copy the rows.

## Roles

The migrate step makes and checks these roles after every migration. Every URL must name `DATABASE_URL`'s server and database.

| Role | What it may do |
|------|----------------|
| `DATABASE_URL`, the app (api, worker) | No superuser, no `BYPASSRLS`, member of nothing, owns nothing, may `CREATE` nowhere. Reads and writes every table of `public` and the owner's schemas, except withheld columns (the audit log has some). |
| `DATABASE_OWNER_URL`, the owner | Runs the migrations and makes the other roles. `CREATEROLE` is enough; a managed PostgreSQL's admin works. Only the migration needs it. |
| `DATABASE_MAINTENANCE_URL`, maintenance | `BYPASSRLS`, for work across tenants ([core/tenancy](../tenancy/README.md)). It alone may empty a month. Give it to the migration, which makes the role, and to the workers. |
| `<owner role>_search` | No login. The [word searches](../tenancy/README.md#word-searches) run as it. The owner makes it. |

- **The app role is made from its URL** if missing. An existing role's attributes are checked, not changed. Two things are set on it: `LOGIN`, and its URL's password when that one can't connect.
- **The maintenance role** is made by an owner that is a superuser or has `BYPASSRLS` itself (some managed PostgreSQL admins do). Otherwise a superuser makes it once by hand, as the error says.
- **Development needs nothing.** Outside production, the owner defaults to the superuser of `compose.dev.yaml` and the maintenance role to `app_maintenance`, both on `DATABASE_URL`'s server and database. The first start makes the roles.

## Outside readers

A read-only role for something outside the app (a BI tool, a reporting service, a proxy). It reads views and nothing else. Declare it next to the views, in `<name>.readers.ts`, found by glob at migrate:

```ts
import { databaseReader } from '../../core/database/readers.js';

export const REPORTING_READER = databaseReader({
  role: 'reporting_reader',
  views: [salesByMonth], // pgView()s of the module's *.tables.ts
  password: () => reportingConfig().readerPassword, // a secret() variable
});
```

- **The role:** `LOGIN`, no superuser, never `BYPASSRLS`, member of nothing, owning nothing, no `TEMP` privilege.
- **Its grants:** `SELECT` on its `security_barrier` views and nothing else. A view taken out of the declaration loses its grant.
- **Its password** is set when it no longer works. If `pg_hba.conf` admits the reader only from its own host, migrate still applies rotations and skips the login check.
- **Without a password**, the role is left alone.
- **A role no module declares any more stays.** Drop it by hand in each database: `DROP OWNED BY r; DROP ROLE r`.

**Row-level security still binds a reader.** A view runs as the tables' owner, who is bound too.

- A session sees nothing of a tenant table until it names a tenant: `select set_config('app.tenant_id', '<tenant id>', false)`. Then it sees that tenant's rows alone.
- A view over tables without a wall shows every row.
- **Warning:** an owner that is a superuser or has `BYPASSRLS` (a managed PostgreSQL's admin may) is not bound. The views then show every tenant's rows, and the migrate step logs it. Give the migrations an owner of their own there: `CREATE ROLE <owner> LOGIN CREATEROLE`, which owns the database.
- **The wall is against bugs**, not against a reader that knows a tenant's id. Give a reader only views of what it may see, whichever tenant it names.

**Readers across tenants.** `acrossTenants: true` requires `DATABASE_MAINTENANCE_URL`.

- The views are copied into `reader_across_tenants`, owned by the maintenance role (`BYPASSRLS`, `security_barrier = true`), hidden from the app role.
- The reader's `search_path` points there.
- **The reader reads all along.** Every migrate makes the copies anew in a schema no reader is let in to, then puts them in the place of the last ones, in the transaction that checks the roles. If that fails, the reader keeps the last ones. Once no reader asks, they go.
- **Except through a migration that drops a column they read, or changes its type.** PostgreSQL refuses it while the copies are there, so it runs again with them dropped in its transaction. The reader's queries wait for it, then are refused until the migrate ends, which logs it.
  - If that migration fails, the copies are back. If a later step fails, the error says that the reader has none until a migrate finishes.
  - The pending migrations then run again from the first one. Put a long backfill, or an index built `CONCURRENTLY`, in another release.
- **A reader's long query** holds up a migration that alters its table, as any query does ([Migrations](#migrations)). The migrate also ends only once the queries on the last copies have.

**Revoking `TEMP`.** Once a reader is declared, `PUBLIC`'s `TEMP` privilege is revoked, which only the database's owner may do. If your owner role does not own the database (a managed PostgreSQL's admin made it), run this as the database's owner. The owner role keeps `TEMP`, which the tenant wall's check needs.

```sql
REVOKE TEMP ON DATABASE <db> FROM PUBLIC;
GRANT TEMP ON DATABASE <db> TO <owner role>;
```

## Settings

| Variable | Default | Does |
|----------|---------|------|
| `DATABASE_URL` | required | The database, as the app's role. A secret. |
| `DATABASE_OWNER_URL` | outside production, `app:app` | The owner, for migrations. A secret. |
| `DATABASE_MAINTENANCE_URL` | outside production, `app_maintenance` | The maintenance role; unset in production, cross-tenant work is refused. A secret. |
| `DATABASE_POOL_MAX` | `10` | Connections per process, plus one to renew the locks it holds; replicas times this must stay under `max_connections`. |
| `DATABASE_MAINTENANCE_POOL_MAX` | `3` | Maintenance connections per process, on top of the pool. |
| `DATABASE_POOL_TIMEOUT_MS` | `5000` | How long a query waits for a free connection. |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `30000` | PostgreSQL cancels a longer statement (`0`: never); migrations have no limit. |
| `DATABASE_IDLE_TX_TIMEOUT_MS` | `60000` | PostgreSQL ends a session idle in a transaction this long (`0`: never). |
| `DATABASE_APPLICATION_NAME` | `api` | The process's name in `pg_stat_activity`. |
| `MIGRATE_ON_START` | on outside production | Apply pending migrations at start (`on` or `off`). |
| `NODE_ENV` | none | `production` in a deployment: among other things, no migrations at start. |
