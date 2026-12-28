import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import {
  type MigrationConfig,
  type MigrationMeta,
  readMigrationFiles,
} from 'drizzle-orm/migrator';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { bigint, pgSchema, serial, text } from 'drizzle-orm/pg-core';
// What drizzle-orm/node-postgres/migrator runs on every migration of the
// folder, here given the list: the only way to apply them in parts.
import { migrate } from 'drizzle-orm/pg-core/async/session';
import { Client } from 'pg';
import { isolation } from '../tenancy/tenant-isolation.js';
import { databaseErrorKind } from './database-errors.js';
import { ensureMonths } from './months.js';
import {
  type DatabaseReader,
  findDatabaseReaders,
  readerRoles,
} from './readers.js';
import {
  countCrossTenantViews,
  type DatabaseUrls,
  dropCrossTenantViews,
  ensureRoles,
  type WithheldColumnRule,
} from './roles.js';
import { findWithheldColumns } from './withheld-columns.js';

/**
 * The migrations `pnpm db:generate` writes from the tables: apps/api/drizzle,
 * the same path from src/core/database and dist/core/database.
 */
export const MIGRATIONS_FOLDER = fileURLToPath(
  new URL('../../../drizzle', import.meta.url),
);

/**
 * The schema this build migrates to: its last migration's name and a digest
 * of every name in order, so two builds with the same last migration and a
 * different history differ too. What a tenant's move checks on both servers
 * (modules/tenant-move): rows only go between the same schema.
 */
export function schemaVersion(folder = MIGRATIONS_FOLDER) {
  const names = existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];
  return {
    latest: names.at(-1) ?? '',
    digest: createHash('sha256').update(names.join('\n')).digest('hex'),
  };
}

/** The advisory lock key of the migrations (any constant other apps don't use). */
const MIGRATION_LOCK = 7_300_421_019;

/** A statement PostgreSQL refuses inside a transaction block (25001). */
const CONCURRENTLY = /\bconcurrently\b/i;

/**
 * How long a statement of the migrations waits for a lock before their
 * transaction lets go of all it has and starts again, up to LOCK_ATTEMPTS
 * times: an ALTER TABLE queued behind a long transaction holds up every query
 * of its table meanwhile. Under PostgreSQL's `deadlock_timeout` (1 s), so a
 * request that waits for one table and has another is never the one aborted.
 * Every fifth attempt waits past it: only then does PostgreSQL stop an
 * autovacuum that is in the way, which can take hours on a large table.
 */
const LOCK_TIMEOUT = '500ms';
const LOCK_TIMEOUT_PAST_VACUUM = '1500ms';
const LOCK_ATTEMPTS = 30;
const LOCK_PAUSE_MS = 1_000;

/**
 * What PostgreSQL refuses a change of a column with while a view reads it:
 * dropped (2BP01), or of another type (0A000). Drizzle wraps its error.
 */
const READ_BY_A_VIEW = new Set(['2BP01', '0A000']);
const readByAView = (error: unknown) =>
  READ_BY_A_VIEW.has(
    String((error as { cause?: { code?: unknown } } | null)?.cause?.code),
  );

/** Runs a transaction, which sets the lock timeout it is given, again until it has its locks. */
async function untilLocked<T>(run: (lockTimeout: string) => Promise<T>) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run(
        `set local lock_timeout = '${attempt % 5 ? LOCK_TIMEOUT : LOCK_TIMEOUT_PAST_VACUUM}'`,
      );
    } catch (error) {
      const kind = databaseErrorKind(error);
      if (
        attempt === LOCK_ATTEMPTS ||
        (kind !== 'lock_timeout' && kind !== 'deadlock')
      ) {
        throw error;
      }
      await setTimeout(LOCK_PAUSE_MS);
    }
  }
}

/**
 * Takes a session's advisory lock, asking again until it is free. Never
 * `pg_advisory_lock()`: a statement that waits holds a snapshot, and the
 * CREATE INDEX CONCURRENTLY of the instance that has the lock waits for every
 * older snapshot to go: both would wait for ever.
 */
async function waitForSessionLock(client: Client, key: string) {
  for (;;) {
    const { rows } = await client.query<{ taken: boolean }>(
      `select pg_try_advisory_lock(${key}) as taken`,
    );
    if (rows[0]!.taken) return;
    await setTimeout(LOCK_PAUSE_MS);
  }
}

/** Drizzle's bookkeeping table (`drizzle.__drizzle_migrations` by default). */
const migrationsTable = (config: MigrationConfig) =>
  pgSchema(config.migrationsSchema ?? 'drizzle').table(
    config.migrationsTable ?? '__drizzle_migrations',
    {
      id: serial('id'),
      hash: text('hash').notNull(),
      createdAt: bigint('created_at', { mode: 'number' }),
      name: text('name'),
    },
  );

/**
 * Applies the pending migrations of `config` (drizzle/ by default) to the
 * database at `url`, each once, in name order, recorded in
 * `drizzle.__drizzle_migrations`. Drizzle's migrator takes no lock, so it
 * runs under an advisory lock: several instances starting together (or a
 * deploy's `node dist/migrate` and an instance) don't race; the second
 * waits, then finds nothing left to apply. The pending migrations run in one
 * transaction with no statement timeout (a migration may rewrite a large
 * table), started again when it can't have a lock (LOCK_TIMEOUT), except one
 * that says CONCURRENTLY (an index built
 * without blocking writes): PostgreSQL refuses it in a transaction, so it
 * runs on its own, between the others, and holds that one statement. When
 * one changes a column the cross-tenant readers' copies read, the
 * transaction starts again with the copies dropped first (roles.ts): they
 * are back if it fails. Used
 * by migrate.ts, by MIGRATE_ON_START and by the e2e tests' template
 * database.
 */
export async function migrateDatabase(
  url: string,
  config: MigrationConfig = { migrationsFolder: MIGRATIONS_FOLDER },
) {
  // No module has a table yet, so drizzle-kit wrote no folder.
  if (!existsSync(config.migrationsFolder)) {
    return;
  }
  const client = new Client({
    connectionString: url,
    application_name: 'migrate',
  });
  await client.connect();
  const db = drizzle({ client });
  const inTransaction = async (migrations: MigrationMeta[]) => {
    const apply = (dropCopies: boolean) =>
      untilLocked((lockTimeout) =>
        db.transaction(async (tx) => {
          await tx.execute(sql.raw(lockTimeout));
          // `client` is the transaction's own connection.
          if (dropCopies) await dropCrossTenantViews(client);
          // In the transaction: the migrator's own transaction becomes a savepoint.
          await migrate(migrations, tx as unknown as NodePgDatabase, config);
        }),
      );
    try {
      await apply(false);
    } catch (error) {
      if (!readByAView(error) || !(await countCrossTenantViews(client))) {
        throw error;
      }
      await apply(true);
    }
  };
  try {
    // Session-wide: a CONCURRENTLY migration runs outside a transaction.
    await waitForSessionLock(client, String(MIGRATION_LOCK));
    // No query-builder form.
    await db.execute(sql`set statement_timeout = 0`);
    const batch: MigrationMeta[] = [];
    for (const migration of readMigrationFiles(config)) {
      if (!migration.sql.some((statement) => CONCURRENTLY.test(statement))) {
        batch.push(migration);
        continue;
      }
      // The ones before it first (this also makes the bookkeeping table).
      await inTransaction(batch.splice(0));
      await applyOutsideTransaction(db, migration, config);
    }
    await inTransaction(batch);
  } finally {
    await client.end();
  }
}

/**
 * A CONCURRENTLY migration, unless applied: its statement, then its record,
 * as drizzle's migrator writes it. One statement only: outside a
 * transaction, a failure after the first of several could not run again.
 * Its failure leaves an INVALID index behind: drop it, then migrate again.
 */
async function applyOutsideTransaction(
  db: NodePgDatabase,
  migration: MigrationMeta,
  config: MigrationConfig,
) {
  const table = migrationsTable(config);
  const [applied] = await db
    .select({ id: table.id })
    .from(table)
    .where(eq(table.name, migration.name!));
  if (applied) {
    return;
  }
  if (migration.sql.length !== 1) {
    throw new Error(
      `Migration ${migration.name}: a CONCURRENTLY statement runs outside a transaction, so it must be the only statement of its migration.`,
    );
  }
  await db.execute(sql.raw(migration.sql[0]!));
  await db.insert(table).values({
    hash: migration.hash,
    createdAt: migration.folderMillis,
    name: migration.name,
  });
}

/**
 * Brings the database up to this version, as its owner, one run at a time:
 * applies every migration folder (drizzle/ by default), then the months of
 * the tables split by month (months.ts), the app's roles, the declared
 * readers' (readers.ts: every `*.readers.ts` by default) with the
 * cross-tenant readers' copies, and the tenant
 * wall (roles.ts), which stop it when they don't hold. What `node
 * dist/migrate` and MIGRATE_ON_START run, and the e2e tests' template.
 */
export async function migrateAll(
  urls: Partial<DatabaseUrls> & { appUrl: string },
  {
    migrations = [{ migrationsFolder: MIGRATIONS_FOLDER }],
    log = () => {},
    readers,
    withheld,
  }: {
    migrations?: MigrationConfig[];
    log?: (line: string) => void;
    readers?: DatabaseReader[];
    withheld?: WithheldColumnRule[];
  } = {},
) {
  const { ownerUrl } = urls;
  if (!ownerUrl) {
    throw new Error(
      'Migrating needs DATABASE_OWNER_URL: the migrations run as the tables\' owner, not as the app (core/database/README.md, "Roles").',
    );
  }
  const client = new Client({
    connectionString: ownerUrl,
    application_name: 'migrate',
  });
  await client.connect();
  let copies = 0;
  const lostCopies = async () => (await countCrossTenantViews(client)) < copies;
  try {
    // One run at a time, from the migrations to the roles: another instance's
    // must not fall between this run's copies and their check. A session
    // lock, as the steps commit on connections of their own; it goes with
    // the session.
    await waitForSessionLock(client, `hashtext('nestjs-monorepo:migrate')`);
    copies = await countCrossTenantViews(client);
    for (const config of migrations) {
      await migrateDatabase(ownerUrl, config);
    }
    if (await lostCopies()) {
      log(
        'A migration changed what the cross-tenant readers read: their queries are refused until this run ends.',
      );
    } else {
      // From here on the copies are only replaced.
      copies = 0;
    }
    await ensureMonths(client, log);
    const roles = readerRoles(readers ?? (await findDatabaseReaders()), log);
    const columns = withheld ?? (await findWithheldColumns());
    await untilLocked((lockTimeout) =>
      ensureRoles(
        { ...urls, ownerUrl },
        async (owner, settings) => {
          // A policy locks its table until the transaction ends.
          await owner.query(lockTimeout);
          await isolation.secure(owner, settings);
        },
        log,
        roles,
        columns,
      ),
    );
  } catch (error) {
    if (copies > 0 && (await lostCopies().catch(() => false))) {
      throw new Error(
        `A migration of this run changed what the cross-tenant readers read, and the run then failed: their queries are refused until a migrate finishes. ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    await client.end();
  }
}
