# Changing the database

How to change a table, and how the change reaches every database. Migrations are generated from the tables, never written by hand.

## Change a table

1. Edit the `*.tables.ts`, or the fields in a feature's `<item>.record.ts`.
2. Generate:

   ```bash
   pnpm --filter api db:generate --name add-customer-phone
   ```

3. Read the SQL in `apps/api/drizzle/<timestamp>_add-customer-phone/`.
4. Commit that folder with the tables.

In development the API applies it at its next start. In production `node dist/migrate` does, once per deploy, before the new release starts ([deployment](deployment.md)).

A table declared with `tenantTable()` gets its row-level security policies in the same migration ([tenancy](tenancy.md)).

## Rules

- **Never edit, rename or delete a merged migration.** Databases that ran it keep the old version. CI fails the pull request.
- **Two releases to drop a column.** The migration runs while the old release still serves. Stop using the column in one release, and drop it in the next.
- **Two branches changed the same table?** Delete your migration, merge, and generate it again.
- **Changing rows of a tenant table:** row-level security binds the owner too (unless it is a superuser or has `BYPASSRLS`), so an `UPDATE` finds nothing. Put `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` before it, and `FORCE` after it.

On a pull request, CI reports drops, renames and type changes ([CI](ci.md)).

## Indexes

- **Index every foreign key.** A test fails without one.
- **Lead with what is compared for equality,** then what is sorted or ranged. On a tenant table `tenant_id` goes first, because PostgreSQL adds it to every query.
- **A background sweep** (`where status = … and at < …`) gets a partial index on its own condition.
- **A list on a table that grows without bound** gets a query-plan test (`apps/api/test/query-plans.ts`): it fails when a query reads the whole table.

A partial index covers a foreign key that may be empty when its condition is only `<the key's column> IS NOT NULL`.

### An index on a large table

Creating an index blocks writes to its table until the whole migration run commits. On a large table, build it while writes go on:

1. Declare the index as usual and generate. Keep it the only statement of its migration.
2. In the new `migration.sql`, write `CREATE INDEX CONCURRENTLY` in place of `CREATE INDEX`.
3. Commit.

If it fails, it leaves an `INVALID` index: `DROP INDEX CONCURRENTLY` it, then migrate again.

## What happens during a migration

- One process migrates at a time. A second one waits, and finds nothing to do.
- All pending migrations run in one transaction: they apply together or not at all. A `CONCURRENTLY` one runs alone, after those before it are saved.
- A statement that can't get its lock within half a second lets go of everything and starts again, up to 30 times. People using the app don't queue behind it.
- If it still fails, a long transaction is in the way (a backup, a report). Run it again once that has ended.

## Tables only the tests use

They have their own folder and command: `pnpm --filter api db:generate:fixtures` writes `apps/api/test/fixtures/drizzle/`.

## Next

[core/database](../apps/api/src/core/database/README.md): roles, transactions, and read-only access for outside readers.
