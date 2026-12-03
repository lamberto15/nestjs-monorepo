import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import type { MigrationConfig } from 'drizzle-orm/migrator';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';
import { isolation } from '../tenancy/tenant-isolation.js';
import {
  type DatabaseReader,
  findDatabaseReaders,
  readerRoles,
} from './readers.js';
import {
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

/**
 * Applies the pending migrations of `config` (drizzle/ by default) to the
 * database at `url`, each once, recorded in `drizzle.__drizzle_migrations`.
 * Drizzle's migrator takes no lock, so it runs under an advisory lock in one
 * transaction: several instances starting together (or a deploy's
 * `node dist/migrate` and an instance) don't race; the second waits, then
 * finds nothing left to apply. Used by migrate.ts, by MIGRATE_ON_START and
 * by the e2e tests' template database.
 */
export async function migrateDatabase(
  url: string,
  config: MigrationConfig = { migrationsFolder: MIGRATIONS_FOLDER },
) {
  // No module has a table yet, so drizzle-kit wrote no folder.
  if (!existsSync(config.migrationsFolder)) {
    return;
  }
  const db = drizzle({ connection: { connectionString: url, max: 1 } });
  try {
    await db.transaction(async (tx) => {
      // Neither has a query-builder form. A migration may rewrite a large
      // table: no statement timeout for it.
      await tx.execute(sql`set local statement_timeout = 0`);
      await tx.execute(sql`select pg_advisory_xact_lock(${MIGRATION_LOCK})`);
      // In the transaction: the migrator's own transaction becomes a savepoint.
      await migrate(tx as unknown as NodePgDatabase, config);
    });
  } finally {
    await db.$client.end();
  }
}

/**
 * Brings the database up to this version, as its owner, one run at a time:
 * drops the cross-tenant readers' copies (made again after), applies every
 * migration folder (drizzle/ by default), then the app's roles, the declared
 * readers' (readers.ts: every `*.readers.ts` by default) and the tenant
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
  try {
    // One run at a time, from the drop to the roles: another instance's drop
    // must not fall between this run's copies and their check. A session
    // lock, as the steps commit on connections of their own; it goes with
    // the session.
    await client.query(
      `select pg_advisory_lock(hashtext('nestjs-monorepo:migrate'))`,
    );
    await dropCrossTenantViews(client);
    for (const config of migrations) {
      await migrateDatabase(ownerUrl, config);
    }
    await ensureRoles(
      { ...urls, ownerUrl },
      (owner, write) => isolation.secure(owner, write),
      log,
      readerRoles(readers ?? (await findDatabaseReaders()), log),
      withheld ?? (await findWithheldColumns()),
    );
  } finally {
    await client.end();
  }
}
