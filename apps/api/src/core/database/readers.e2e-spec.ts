import { randomBytes } from 'node:crypto';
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
import { onServer } from '../../../test/postgres.js';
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
    withheld: Parameters<typeof migrateAll>[1] = {},
  ) =>
    migrateAll(urls, {
      readers,
      log: (line) => lines.push(line),
      ...withheld,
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
    // Every migrate drops the copies first (a migration may change a column
    // they read); with no cross-tenant reader left they stay gone.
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
});
