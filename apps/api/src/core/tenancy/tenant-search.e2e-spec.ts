import type { NestNodeApplication } from '@nestjs/platform-node';
import { Client } from 'pg';
import { bootModules } from '../../../test/boot.js';
import { DatabaseModule } from '../database/database.module.js';
import { rowLevelSecurity } from './row-level-security.js';
import { TenancyModule } from './tenancy.module.js';
import { Tenancy } from './tenancy.service.js';

const TABLE = 'test_record_items';

/**
 * The word searches' functions (tenant-search.ts) on the records engine's
 * test table, as the app's role: what they find, by which index, and what
 * their own role may do. The search routes are tested where they are
 * (test/fixtures/test-items/test-items.search.e2e-spec.ts).
 */
describe('word searches under the wall (e2e)', () => {
  let boot: NestNodeApplication;
  let app: Client;
  let owner: Client;
  let big: string;
  let small: string;

  /** `count` rows of `tenant`, the oldest first, titled by `title` (an SQL expression over `n`). */
  const insert = async (tenant: string, count: number, title: string) => {
    const maintenance = new Client({
      connectionString: process.env.DATABASE_MAINTENANCE_URL,
    });
    await maintenance.connect();
    try {
      await maintenance.query(
        `insert into ${TABLE} (tenant_id, owner_id, title, deleted_at)
         select $1, 'user:1', ${title}, case when n = 1 then now() end
         from generate_series(1, $2::int) n`,
        [tenant, count],
      );
    } finally {
      await maintenance.end();
    }
  };

  beforeAll(async () => {
    boot = await bootModules(DatabaseModule, TenancyModule);
    const tenancy = boot.get(Tenancy);
    big = (await tenancy.create({ slug: 'ts-big', name: 'Big' })).id;
    small = (await tenancy.create({ slug: 'ts-small', name: 'Small' })).id;
    // `all` in every row, `few` in 6 (one of them in the bin), `new` in the
    // newest 6 alone, `old` in 20 rows no newest row is near, `theirs` in none.
    await insert(
      big,
      600,
      `concat_ws(' ', 'all', 'n' || n, case when n % 100 = 1 then 'few' end,
        case when n > 594 then 'new' end, case when n between 2 and 21 then 'old' end)`,
    );
    await insert(small, 30, `'theirs all few n' || n`);
    app = new Client({ connectionString: process.env.DATABASE_URL });
    owner = new Client({ connectionString: process.env.DATABASE_OWNER_URL });
    await Promise.all([app.connect(), owner.connect()]);
    await owner.query(`analyze ${TABLE}`);
  });
  afterAll(async () => {
    await Promise.all([app?.end(), owner?.end()]);
    await boot?.close();
  });

  /** What the function answers in a tenant (its rows by their `n`), and how often it asked the words' index. */
  async function search(
    tenant: string,
    words: string,
    { newest = 3, most = 10 } = {},
  ) {
    const asked = async () =>
      (
        await app.query<{ times: number }>(
          `select pg_stat_get_xact_numscans('${TABLE}_search_idx'::regclass)::int as times`,
        )
      ).rows[0]!.times;
    await app.query('begin read only');
    try {
      await app.query(`select set_config('app.tenant_id', $1, true)`, [tenant]);
      const before = await asked();
      const { rows } = await app.query<{ n: number[]; complete: boolean }>(
        `select complete, array(
           select substring(title from ' n(\\d+)')::int from unnest(ids) with ordinality as f(id, place)
           join ${TABLE} using (id) order by place) as n
         from tenant_search.${TABLE}(websearch_to_tsquery('simple', $1), $2, $3)`,
        [words, newest, most],
      );
      return { ...rows[0]!, asked: (await asked()) - before };
    } finally {
      await app.query('rollback');
    }
  }

  it('finds the live rows of the tenant alone, newest first, by the index', async () => {
    expect(await search(big, 'few')).toEqual({
      n: [501, 401, 301, 201, 101],
      complete: true,
      asked: 1,
    });
    expect(await search(big, 'few -n301 "all n101"')).toMatchObject({
      n: [101],
    });
    // Words of another tenant's rows; none at all; no tenant.
    for (const [tenant, words] of [
      [big, 'theirs'],
      [big, ''],
      ['', 'few'],
    ] as const) {
      expect(await search(tenant, words)).toMatchObject({
        n: [],
        complete: true,
      });
    }
  });

  it('gives the newest when more match than asked for', async () => {
    expect(await search(big, 'old')).toEqual({
      n: [21, 20, 19],
      complete: false,
      asked: 1,
    });
  });

  it('finds words common among the newest rows without the index, and asks it when they run out', async () => {
    expect(await search(big, 'all')).toEqual({
      n: [600, 599, 598],
      complete: false,
      asked: 0,
    });
    expect(await search(big, 'new', { newest: 100, most: 200 })).toEqual({
      n: [600, 599, 598, 597, 596, 595],
      complete: true,
      asked: 1,
    });
  });

  it('runs as a role that can only read the words', async () => {
    const { rows } = await owner.query(
      `select r.rolcanlogin or r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb as strong,
              has_column_privilege(r.oid, '${TABLE}', 'search', 'SELECT') as words,
              has_column_privilege(r.oid, '${TABLE}', 'title', 'SELECT') as title,
              has_table_privilege(r.oid, '${TABLE}', 'INSERT, UPDATE, DELETE') as writes,
              pg_has_role($1, r.oid, 'MEMBER') as app, pg_has_role(current_user, r.oid, 'USAGE') as inherited
       from pg_proc p join pg_roles r on r.oid = p.proowner
       where p.pronamespace = 'tenant_search'::regnamespace and p.proname = '${TABLE}'`,
      [app.user],
    );
    expect(rows).toEqual([
      {
        strong: false,
        words: true,
        title: false,
        writes: false,
        app: false,
        inherited: false,
      },
    ]);
  });

  describe('made at migrate', () => {
    /** Runs `change` as the tables' owner, then the setup, and what `after` asks; all rolled back. */
    async function migrated(change: string, after?: string) {
      await owner.query('begin');
      try {
        await owner.query(change);
        await rowLevelSecurity.secure(owner, { app: app.user!, log() {} });
        return after ? (await owner.query(after)).rows : 'passed';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await owner.query('rollback');
      }
    }

    it('refuses a searched table whose index is missing', async () => {
      expect(await migrated(`drop index ${TABLE}_search_idx`)).toMatch(
        /No word search of test_record_items: a valid GIN index/,
      );
    });

    it('takes back what a table searched no more had', async () => {
      expect(
        await migrated(
          `alter table ${TABLE} drop column search`,
          `select (select count(*)::int from pg_proc
                   where pronamespace = 'tenant_search'::regnamespace and proname = '${TABLE}') as functions,
                  (select count(*)::int from pg_policy where polname = '${TABLE}_search') as policies,
                  has_column_privilege(current_user || '_search', '${TABLE}', 'id', 'SELECT') as reads`,
        ),
      ).toEqual([{ functions: 0, policies: 0, reads: false }]);
    });

    it("keeps the policy for the functions' role alone", async () => {
      // Opened to everyone by hand: made again as it was.
      expect(
        await migrated(
          `alter policy ${TABLE}_search on ${TABLE} to public`,
          `select array(select rolname::text from pg_roles where oid = any(polroles)) = array[current_user || '_search'] as own
           from pg_policy where polname = '${TABLE}_search'`,
        ),
      ).toEqual([{ own: true }]);
      expect(
        await migrated(
          `create policy more on ${TABLE} for all to ${owner.user}_search using (true)`,
        ),
      ).toMatch(/unexpected permissive policy more/);
    });
  });
});
