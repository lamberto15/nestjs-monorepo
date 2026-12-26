import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDrizzleToken } from '@nestjs/drizzle';
import { count, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgSchema, serial, text } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { inject } from 'vitest';
import { bootModules } from '../../../test/boot.js';
import { FIXTURE_MIGRATIONS } from '../../../test/fixtures/test-items.tables.js';
import { createDatabase, databaseUrl } from '../../../test/postgres.js';
import { DatabaseModule } from './database.module.js';
import type { Database } from './database.js';
import {
  MIGRATIONS_FOLDER,
  migrateAll,
  migrateDatabase,
} from './migrations.js';

/** Drizzle's bookkeeping table `name`, read with the query builder. */
const migrationsTable = (name: string) =>
  pgSchema('drizzle').table(name, { id: serial('id'), name: text('name') });

/** How many migrations `table` records on the database at `url`, 0 when it doesn't exist. */
async function applied(url: string, table: string) {
  const db = drizzle({ connection: url });
  try {
    const [row] = await db.select({ n: count() }).from(migrationsTable(table));
    return row!.n;
  } catch (error) {
    // undefined_table: nothing was ever migrated with this table.
    if ((error as { cause?: { code?: string } }).cause?.code === '42P01') {
      return 0;
    }
    throw error;
  } finally {
    await db.$client.end();
  }
}

const folders = (folder: string) =>
  existsSync(folder)
    ? readdirSync(folder).filter((name) =>
        existsSync(`${folder}/${name}/migration.sql`),
      ).length
    : 0;

/** A fresh, empty database for one test, owned by the run's owner role, and its URL as each role. */
async function empty() {
  const database = await createDatabase(
    inject('postgresUrl'),
    inject('databasePrefix'),
    undefined,
    inject('ownerRole'),
  );
  return {
    ...database,
    ownerUrl: databaseUrl(inject('ownerUrl'), database.name),
    appUrl: databaseUrl(inject('appUrl'), database.name),
    maintenanceUrl: databaseUrl(inject('maintenanceUrl'), database.name),
  };
}

const ALL = [{ migrationsFolder: MIGRATIONS_FOLDER }, FIXTURE_MIGRATIONS];

describe('migrations (e2e)', () => {
  it('applies every pending migration once, and again finds nothing to do', async () => {
    const database = await empty();
    try {
      const expected = folders(FIXTURE_MIGRATIONS.migrationsFolder);
      expect(expected).toBeGreaterThan(0);
      // The fixtures' tables refer to the app's (tenants).
      await migrateDatabase(database.ownerUrl);
      await migrateDatabase(database.ownerUrl, FIXTURE_MIGRATIONS);
      await migrateDatabase(database.ownerUrl, FIXTURE_MIGRATIONS);
      expect(
        await applied(database.url, FIXTURE_MIGRATIONS.migrationsTable),
      ).toBe(expected);
    } finally {
      await database.drop();
    }
  });

  /** A migrations folder of its own: `migration.sql` per name. */
  function folder(migrations: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), 'migrations-'));
    for (const [name, text] of Object.entries(migrations)) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'migration.sql'), text);
    }
    return root;
  }

  it("leaves an extension's tables to it, as a managed PostgreSQL's admin makes them", async () => {
    const database = await empty();
    const admin = new pg.Client({
      connectionString: databaseUrl(inject('postgresUrl'), database.name),
    });
    try {
      await admin.connect();
      // Views of the superuser's in `public`: one anyone may read, one the owner may not touch.
      await admin.query(
        'create extension pg_stat_statements; create extension pg_buffercache',
      );
      await migrateAll(database, { migrations: ALL });
      const role = new URL(database.appUrl).username;
      const { rows } = await admin.query<{ name: string; may: boolean }>(
        `select name, has_table_privilege($1, name, 'insert') as may
         from unnest(array['tenants', 'pg_stat_statements', 'pg_buffercache']) as name order by 1`,
        [role],
      );
      expect(rows).toEqual([
        { name: 'pg_buffercache', may: false },
        { name: 'pg_stat_statements', may: false },
        { name: 'tenants', may: true },
      ]);
    } finally {
      await admin.end();
      await database.drop();
    }
  }, 60_000);

  it('says, without DATABASE_MAINTENANCE_URL, that the maintenance role is not made', async () => {
    const database = await empty();
    const lines: string[] = [];
    try {
      await migrateAll(
        { ownerUrl: database.ownerUrl, appUrl: database.appUrl },
        { migrations: ALL, log: (line) => lines.push(line) },
      );
      expect(
        lines.filter((line) => line.startsWith('DATABASE_MAINTENANCE_URL')),
      ).toHaveLength(1);
    } finally {
      await database.drop();
    }
  }, 60_000);

  it('lets go of its locks when a transaction in progress has one it needs, and starts again', async () => {
    const database = await empty();
    const first = {
      '20260101000000_probe': `CREATE TABLE "probe" ("id" integer);--> statement-breakpoint
CREATE TABLE "probe_other" ("id" integer);`,
    };
    const both = {
      ...first,
      '20260101000001_columns': `ALTER TABLE "probe" ADD COLUMN "a" integer;--> statement-breakpoint
ALTER TABLE "probe_other" ADD COLUMN "a" integer;`,
    };
    const roots = [folder(first), folder(both)];
    const migrationsTable = '__probe_migrations';
    const request = new pg.Client({ connectionString: database.ownerUrl });
    const watcher = new pg.Client({ connectionString: database.ownerUrl });
    try {
      await migrateDatabase(database.ownerUrl, {
        migrationsFolder: roots[0]!,
        migrationsTable,
      });
      await Promise.all([request.connect(), watcher.connect()]);
      await request.query('begin; select from "probe_other"');
      const migrated = migrateDatabase(database.ownerUrl, {
        migrationsFolder: roots[1]!,
        migrationsTable,
      });
      await vi.waitFor(async () => {
        const { rowCount } = await watcher.query(
          `select from pg_locks where relation = 'probe_other'::regclass and not granted`,
        );
        expect(rowCount).toBe(1);
      });
      // The migration has this one and waits for the other: a deadlock, if it kept waiting.
      await request.query('select from "probe"');
      await request.query('commit');
      await migrated;
      expect(await applied(database.url, migrationsTable)).toBe(2);
    } finally {
      await Promise.all([request.end(), watcher.end()]);
      for (const root of roots) rmSync(root, { recursive: true });
      await database.drop();
    }
  });

  it('lets go of its locks when a read holds up a search policy, and starts again', async () => {
    const database = await empty();
    const read = new pg.Client({ connectionString: database.ownerUrl });
    const another = new pg.Client({ connectionString: database.ownerUrl });
    try {
      await migrateAll(database, { migrations: ALL });
      await Promise.all([read.connect(), another.connect()]);
      const searched = async () =>
        (
          await another.query<{ table: string }>(
            `select tablename as "table" from pg_policies where policyname = tablename || '_search' order by 1`,
          )
        ).rows.map(({ table }) => table);
      const tables = await searched();
      const last = pg.escapeIdentifier(tables.at(-1)!);
      // As in a database that never had them (before 0.15.0).
      for (const table of tables) {
        await another.query(
          `drop policy ${pg.escapeIdentifier(`${table}_search`)} on ${pg.escapeIdentifier(table)}`,
        );
      }

      await read.query(`begin; select from ${last}`);
      const migrated = migrateAll(database, { migrations: ALL });
      await vi.waitFor(async () => {
        const { rowCount } = await another.query(
          `select from pg_locks where relation = $1::regclass and not granted`,
          [last],
        );
        expect(rowCount).toBe(1);
      }, 10_000);
      // Queues behind the migration, for no longer than that waits.
      await another.query(`set lock_timeout = '5s'; select from ${last}`);
      await read.query('commit');
      await migrated;
      expect(await searched()).toEqual(tables);
    } finally {
      await Promise.all([read.end(), another.end()]);
      await database.drop();
    }
  }, 60_000);

  describe('a CONCURRENTLY migration', () => {
    it('runs outside the transaction, in order, once; the others with a lock timeout', async () => {
      const database = await empty();
      const migrationsFolder = folder({
        '20260101000000_probe': `CREATE TABLE "probe" ("id" integer PRIMARY KEY, "title" text);--> statement-breakpoint
CREATE TABLE "probe_lock_timeout" AS SELECT current_setting('lock_timeout') AS "value";`,
        '20260101000001_probe_index': `CREATE INDEX CONCURRENTLY "probe_title_idx" ON "probe" ("title");`,
        '20260101000002_after': `CREATE TABLE "probe_after" ("id" integer);`,
      });
      const config = {
        migrationsFolder,
        migrationsTable: '__probe_migrations',
      };
      const db = drizzle({ connection: database.ownerUrl });
      try {
        await migrateDatabase(database.ownerUrl, config);
        await migrateDatabase(database.ownerUrl, config);
        expect(await applied(database.url, config.migrationsTable)).toBe(3);
        const { rows } = await db.execute<{ valid: boolean; timeout: string }>(
          sql`select (select i.indisvalid from pg_index i where i.indexrelid = 'probe_title_idx'::regclass) as valid,
            (select value from probe_lock_timeout) as timeout`,
        );
        expect(rows[0]).toEqual({ valid: true, timeout: '500ms' });
      } finally {
        await db.$client.end();
        rmSync(migrationsFolder, { recursive: true });
        await database.drop();
      }
    });

    it('is refused with any other statement, before anything of it runs', async () => {
      const database = await empty();
      const migrationsFolder = folder({
        '20260101000000_probe': `CREATE TABLE "probe" ("id" integer PRIMARY KEY, "title" text);`,
        '20260101000001_mixed': `CREATE INDEX CONCURRENTLY "probe_title_idx" ON "probe" ("title");--> statement-breakpoint
CREATE TABLE "probe_after" ("id" integer);`,
      });
      const config = {
        migrationsFolder,
        migrationsTable: '__probe_migrations',
      };
      try {
        await expect(
          migrateDatabase(database.ownerUrl, config),
        ).rejects.toThrow(/20260101000001_mixed: a CONCURRENTLY statement/);
        expect(await applied(database.url, config.migrationsTable)).toBe(1);
      } finally {
        rmSync(migrationsFolder, { recursive: true });
        await database.drop();
      }
    });
  });

  it('lets instances starting together migrate without a race (advisory lock)', async () => {
    const database = await empty();
    try {
      await Promise.all(
        [1, 2, 3].map(() => migrateAll(database, { migrations: ALL })),
      );
      expect(
        await applied(database.url, FIXTURE_MIGRATIONS.migrationsTable),
      ).toBe(folders(FIXTURE_MIGRATIONS.migrationsFolder));
    } finally {
      await database.drop();
    }
  });

  it('lets instances starting together build an index CONCURRENTLY: the ones that wait hold no snapshot', async () => {
    const database = await empty();
    const probe = {
      migrationsFolder: folder({
        '20260101000000_probe': `CREATE TABLE "probe" ("id" integer PRIMARY KEY, "title" text);`,
        '20260101000001_probe_index': `CREATE INDEX CONCURRENTLY "probe_title_idx" ON "probe" ("title");`,
      }),
      migrationsTable: '__probe_migrations',
    };
    try {
      await Promise.all(
        [1, 2, 3].map(() =>
          migrateAll(database, { migrations: [...ALL, probe] }),
        ),
      );
      expect(await applied(database.url, probe.migrationsTable)).toBe(2);
    } finally {
      rmSync(probe.migrationsFolder, { recursive: true });
      await database.drop();
    }
  }, 30_000);

  describe('MIGRATE_ON_START', () => {
    const VARIABLES = [
      'DATABASE_URL',
      'DATABASE_OWNER_URL',
      'DATABASE_MAINTENANCE_URL',
      'MIGRATE_ON_START',
    ];
    const saved = { ...process.env };
    afterEach(() => {
      for (const name of VARIABLES) process.env[name] = saved[name];
    });

    const useDatabase = (database: Awaited<ReturnType<typeof empty>>) =>
      Object.assign(process.env, {
        DATABASE_URL: database.appUrl,
        DATABASE_OWNER_URL: database.ownerUrl,
        DATABASE_MAINTENANCE_URL: database.maintenanceUrl,
      });

    async function bootOn(
      migrateOnStart: string | undefined,
      database: Awaited<ReturnType<typeof empty>>,
    ) {
      useDatabase(database);
      if (migrateOnStart === undefined) delete process.env.MIGRATE_ON_START;
      else process.env.MIGRATE_ON_START = migrateOnStart;
      const app = await bootModules(DatabaseModule);
      // The app's pool is on the database it was given.
      app.get<Database>(getDrizzleToken());
      await app.close();
    }

    // drizzle/ appears with the first module's tables: until then, there is
    // nothing for the start to apply.
    const noAppMigrations = folders(MIGRATIONS_FOLDER) === 0;

    it.skipIf(noAppMigrations)(
      'applies drizzle/ at start, by default outside production',
      async () => {
        const database = await empty();
        try {
          await bootOn(undefined, database);
          expect(await applied(database.url, '__drizzle_migrations')).toBe(
            folders(MIGRATIONS_FOLDER),
          );
        } finally {
          await database.drop();
        }
      },
    );

    it('applies nothing when off', async () => {
      const database = await empty();
      try {
        // No table at all, so the app's role checks pass: the start reads none.
        await bootOn('off', database);
        expect(await applied(database.url, '__drizzle_migrations')).toBe(0);
      } finally {
        await database.drop();
      }
    });

    it.skipIf(noAppMigrations)(
      'node dist/migrate applies drizzle/ as DATABASE_OWNER_URL',
      async () => {
        const database = await empty();
        try {
          useDatabase(database);
          await import('../../migrate.js');
          expect(await applied(database.url, '__drizzle_migrations')).toBe(
            folders(MIGRATIONS_FOLDER),
          );
        } finally {
          await database.drop();
        }
      },
    );
  });
});
