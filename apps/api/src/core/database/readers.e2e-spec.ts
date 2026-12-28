import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { Client } from 'pg';
import { inject } from 'vitest';
import { bootModules } from '../../../test/boot.js';
import {
  TenantItemsModule,
  TenantItemsService,
} from '../../../test/fixtures/tenant-items.js';
import { TENANT_ITEMS_READER } from '../../../test/fixtures/tenant-items.readers.js';
import { tenantItemNames } from '../../../test/fixtures/tenant-items.tables.js';
import { migrationsFolder, onServer } from '../../../test/postgres.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { Tenancy } from '../tenancy/tenancy.service.js';
import { DatabaseModule } from './database.module.js';
import { migrateAll } from './migrations.js';
import { databaseReader, findDatabaseReaders } from './readers.js';

/** The error PostgreSQL refused with. */
const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: { code?: string }) => error.code,
  );

/**
 * A declared outside reader, made by the migrate step on this file's
 * database: it reads its view, as row-level security lets it, and nothing
 * else.
 */
describe('outside readers (e2e)', () => {
  const role = `${inject('databasePrefix')}_reader_${randomBytes(3).toString('hex')}`;
  const crossRole = `${inject('databasePrefix')}_xreader_${randomBytes(3).toString('hex')}`;
  let password = randomBytes(12).toString('hex');
  const crossPassword = randomBytes(12).toString('hex');
  const reader = databaseReader({
    role,
    views: [tenantItemNames],
    password: () => password,
  });
  const crossReader = databaseReader({
    role: crossRole,
    views: [tenantItemNames],
    acrossTenants: true,
    password: () => crossPassword,
  });
  const urls = {
    ownerUrl: process.env.DATABASE_OWNER_URL!,
    appUrl: process.env.DATABASE_URL!,
    maintenanceUrl: process.env.DATABASE_MAINTENANCE_URL,
  };
  const lines: string[] = [];
  const migrate = (
    readers = [reader],
    options: Parameters<typeof migrateAll>[1] = {},
  ) =>
    migrateAll(urls, {
      readers,
      log: (line) => lines.push(line),
      ...options,
    });
  let app: NestNodeApplication;
  let a: string;

  /** A session as a reader; `tenantId` names the tenant it reads. */
  async function asRole<T>(
    readerRole: string,
    readerPassword: string,
    work: (client: Client) => Promise<T>,
    tenantId?: string,
  ) {
    const url = new URL(urls.ownerUrl);
    url.username = readerRole;
    url.password = readerPassword;
    const client = new Client({ connectionString: url.toString() });
    await client.connect();
    try {
      if (tenantId) {
        await client.query(`select set_config('app.tenant_id', $1, false)`, [
          tenantId,
        ]);
      }
      return await work(client);
    } finally {
      await client.end();
    }
  }
  const asReader = <T>(
    work: (client: Client) => Promise<T>,
    tenantId?: string,
  ) => asRole(role, password, work, tenantId);
  const names = (client: Client) =>
    client
      .query<{ name: string }>(
        'select name from test_tenant_item_names order by name',
      )
      .then(({ rows }) => rows.map((row) => row.name));

  beforeAll(async () => {
    app = await bootModules(DatabaseModule, TenancyModule, TenantItemsModule);
    const tenancy = app.get(Tenancy);
    const items = app.get(TenantItemsService);
    a = (await tenancy.create({ slug: 'a', name: 'A' })).id;
    const b = (await tenancy.create({ slug: 'b', name: 'B' })).id;
    await tenancy.run(a, () => items.add('a1'));
    await tenancy.run(b, () => items.add('b1'));
    await migrate();
  });
  afterAll(async () => {
    await app?.close();
    // A role is the server's: its grants go first, as the superuser.
    const database = new URL(urls.ownerUrl).pathname.slice(1);
    const server = new URL(inject('postgresUrl'));
    server.pathname = `/${database}`;
    for (const r of [role, crossRole]) {
      await onServer(
        server.toString(),
        `drop owned by "${r}"; drop role if exists "${r}"`,
      ).catch(() => undefined);
    }
  });

  it('is made by the migrate step: a login without BYPASSRLS or membership', async () => {
    expect(lines).toContain(`Role "${role}" created.`);
    const client = new Client({ connectionString: urls.ownerUrl });
    await client.connect();
    try {
      const { rows } = await client.query(
        `select rolcanlogin, rolbypassrls, rolsuper,
                (select count(*)::int from pg_auth_members where member = r.oid) as memberships
         from pg_roles r where rolname = $1`,
        [role],
      );
      expect(rows).toEqual([
        {
          rolcanlogin: true,
          rolbypassrls: false,
          rolsuper: false,
          memberships: 0,
        },
      ]);
    } finally {
      await client.end();
    }
  });

  it('reads its view behind the tenant wall: nothing without a tenant, then that tenant alone', async () => {
    expect(await asReader(names)).toEqual([]);
    expect(await asReader(names, a)).toEqual(['a1']);
  });

  it('reads nothing else, writes nothing, has no TEMP privilege, and reads a security_barrier view', async () => {
    await asReader(async (client) => {
      expect(
        await codeOf(client.query('select * from test_tenant_items')),
      ).toBe('42501');
      expect(
        await codeOf(
          client.query(`delete from test_tenant_item_names where name = 'a1'`),
        ),
      ).toBe('42501');
      expect(await codeOf(client.query('create temp table nope (x int)'))).toBe(
        '42501',
      );
    }, a);
  });

  it('supports acrossTenants views owned by maintenance without exposing them to the app role', async () => {
    await migrate([reader, crossReader]);
    // Without naming a tenant, the cross-tenant reader sees every tenant's rows.
    expect(await asRole(crossRole, crossPassword, names)).toEqual(['a1', 'b1']);
    await asRole(crossRole, crossPassword, async (client) => {
      // Still cannot read the underlying table or create temp tables.
      expect(
        await codeOf(client.query('select * from test_tenant_items')),
      ).toBe('42501');
      expect(await codeOf(client.query('create temp table nope (x int)'))).toBe(
        '42501',
      );
    });
    // The runtime app role cannot access the cross-tenant mirror view.
    const appClient = new Client({ connectionString: urls.appUrl });
    await appClient.connect();
    try {
      expect(
        await codeOf(
          appClient.query(
            'select * from reader_across_tenants.test_tenant_item_names',
          ),
        ),
      ).toBe('42501');
    } finally {
      await appClient.end();
    }
    // With no cross-tenant reader left, its copies go.
    await migrate([reader]);
    const owner = new Client({ connectionString: urls.ownerUrl });
    await owner.connect();
    try {
      const { rows } = await owner.query(
        `select 1 from pg_namespace where nspname = 'reader_across_tenants'`,
      );
      expect(rows).toEqual([]);
    } finally {
      await owner.end();
    }
  });

  it('can withhold declared columns from the runtime app role while keeping other columns usable', async () => {
    await migrate([reader], {
      withheld: [
        {
          schema: 'public',
          table: 'test_tenant_items',
          columns: ['name'],
          privileges: ['select'],
        },
      ],
    });
    const appClient = new Client({ connectionString: urls.appUrl });
    await appClient.connect();
    try {
      await appClient.query('begin');
      await appClient.query(`select set_config('app.tenant_id', $1, true)`, [
        a,
      ]);
      // Non-withheld column works.
      const ids = await appClient.query('select id from test_tenant_items');
      expect(ids.rows).toHaveLength(1);
      // Withheld column is refused by PostgreSQL.
      expect(
        await codeOf(appClient.query('select name from test_tenant_items')),
      ).toBe('42501');
      await appClient.query('rollback');
    } finally {
      await appClient.end();
    }
    // Restore full privileges for subsequent tests.
    await migrate([reader], { withheld: [] });
  });

  it('migrates again as it was, a rotated password set, a view no longer declared taken back', async () => {
    lines.length = 0;
    await migrate();
    expect(lines).toContain(`Role "${role}" checked.`);
    password = randomBytes(12).toString('hex');
    await migrate();
    expect(lines).toContain(`Role "${role}" checked, password set.`);
    expect(await asReader(names, a)).toEqual(['a1']);
    await migrate([{ ...reader, views: [] }]);
    expect(await asReader((client) => codeOf(names(client)), a)).toBe('42501');
    await migrate();
  });

  it('is left alone without its password, and refused as another role of the app', async () => {
    lines.length = 0;
    await migrate([{ ...reader, password: () => undefined }]);
    expect(lines).toContain(
      `Reader "${role}" left alone: its password is not set.`,
    );
    const app = new URL(urls.appUrl).username;
    await expect(migrate([{ ...reader, role: app }])).rejects.toThrow(
      /is another role of the app/,
    );
  });

  it('finds the declarations by glob: every export of a *.readers.ts file', async () => {
    expect(
      await findDatabaseReaders(
        fileURLToPath(new URL('../../../test/fixtures', import.meta.url)),
      ),
    ).toEqual([TENANT_ITEMS_READER]);
    // Every reader declared in src/ (if any) has a role, views and password getter.
    for (const declared of await findDatabaseReaders()) {
      expect(typeof declared.role).toBe('string');
      expect(Array.isArray(declared.views)).toBe(true);
      expect(typeof declared.password).toBe('function');
    }
  });

  describe('a cross-tenant reader, while a migrate runs', () => {
    const both = [reader, crossReader];
    const owner = new Client({ connectionString: urls.ownerUrl });
    const asCross = <T>(work: (client: Client) => Promise<T>) =>
      asRole(crossRole, crossPassword, work);
    /** A migrate that applies these migrations too, each once in this file. */
    const migrating = async (migrations: Record<string, string>) => {
      const folder = migrationsFolder(migrations);
      try {
        await migrate(both, {
          migrations: [
            {
              migrationsFolder: folder,
              migrationsTable: '__reader_migrations',
            },
          ],
        });
      } finally {
        rmSync(folder, { recursive: true });
      }
    };
    /** The view and its table changed as drizzle-kit writes it: the view dropped first, and made again. */
    const changing = (...statements: string[]) =>
      [
        'drop view "test_tenant_item_names"',
        ...statements,
        'create view "test_tenant_item_names" as (select "id", "tenant_id", "name" from "test_tenant_items")',
      ].join(';--> statement-breakpoint\n');
    const replaced = [
      'alter table "test_tenant_items" drop column "name"',
      `alter table "test_tenant_items" add column "name" text default 'new'`,
    ];
    const schemas = async () =>
      (
        await owner.query<{ name: string }>(
          `select nspname as name from pg_namespace where nspname like 'reader\\_%' order by 1`,
        )
      ).rows.map(({ name }) => name);

    beforeAll(async () => {
      await owner.connect();
      await migrate(both);
    });
    afterAll(() => owner.end());

    it('reads all along: while a migration is under way, and as its copies are replaced', async () => {
      await owner.query('select pg_advisory_lock(96)');
      let running = true;
      const migrated = migrating({
        '20260101000000_waits': 'select pg_advisory_xact_lock(96)',
      }).finally(() => {
        running = false;
      });
      await asCross(async (client) => {
        await vi.waitFor(async () => {
          const { rowCount } = await owner.query(
            `select from pg_locks l join pg_database d on d.oid = l.database
             where d.datname = current_database() and l.locktype = 'advisory'
               and l.objid = 96 and not l.granted`,
          );
          expect(rowCount).toBe(1);
        }, 10_000);
        expect(await names(client)).toEqual(['a1', 'b1']);
        await owner.query('select pg_advisory_unlock(96)');
        // One session that never pauses, until the run has ended.
        while (running) expect(await names(client)).toEqual(['a1', 'b1']);
        expect(await names(client)).toEqual(['a1', 'b1']);
      });
      await migrated;
      expect(await schemas()).toEqual(['reader_across_tenants']);
    });

    it('is not held up by a long query of another on the copies being replaced', async () => {
      await asCross(async (long) => {
        await long.query('begin');
        expect(await names(long)).toEqual(['a1', 'b1']);
        const migrated = migrate(both);
        await vi.waitFor(
          async () =>
            expect(await schemas()).toEqual([
              'reader_across_tenants',
              'reader_across_tenants_last',
            ]),
          10_000,
        );
        expect(await asCross(names)).toEqual(['a1', 'b1']);
        // Nobody is let in to the ones on their way out.
        expect(
          await asCross((client) =>
            codeOf(
              client.query(
                'select from reader_across_tenants_last.test_tenant_item_names',
              ),
            ),
          ),
        ).toBe('42501');
        await long.query('commit');
        await migrated;
      });
      expect(await schemas()).toEqual(['reader_across_tenants']);
    });

    it('keeps its copies when the roles are refused, and is let in to no others', async () => {
      await expect(
        migrate(both, {
          withheld: [
            {
              schema: 'public',
              table: 'test_tenant_items',
              columns: ['nope'],
              privileges: ['select'],
            },
          ],
        }),
      ).rejects.toThrow('has no column(s) nope');
      expect(await asCross(names)).toEqual(['a1', 'b1']);
      const { rows } = await owner.query(
        `select r.role from unnest($1::name[]) as r(role)
         where has_schema_privilege(r.role, 'reader_across_tenants_next', 'usage')`,
        [[crossRole, role, new URL(urls.appUrl).username]],
      );
      expect(rows).toEqual([]);
      await migrate(both);
      expect(await schemas()).toEqual(['reader_across_tenants']);
    });

    it('has new copies after a migration that changed the type of a column they read', async () => {
      lines.length = 0;
      await migrating({
        '20260101000001_type': changing(
          'alter table "test_tenant_items" alter column "name" type varchar(200)',
        ),
      });
      expect(lines).toContainEqual(
        expect.stringContaining('changed what the cross-tenant readers read'),
      );
      expect(await asCross(names)).toEqual(['a1', 'b1']);
      expect(await asReader(names, a)).toEqual(['a1']);
    });

    it('keeps its copies when such a migration fails', async () => {
      await expect(
        migrating({
          '20260101000002_fails': changing(...replaced, 'select 1 / 0'),
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect(await asCross(names)).toEqual(['a1', 'b1']);
    });

    it('is refused, and the error says so, when the run fails after such a migration; the next one gives it back', async () => {
      await expect(
        migrating({
          '20260101000003_column': changing(...replaced),
          '20260101000004_index':
            'create index concurrently "nope_idx" on "nope" ("name")',
        }),
      ).rejects.toThrow('refused until a migrate finishes');
      expect(await asCross((client) => codeOf(names(client)))).toBe('42501');
      await migrate(both);
      expect(await asCross(names)).toEqual(['new', 'new']);
    });
  });
});
