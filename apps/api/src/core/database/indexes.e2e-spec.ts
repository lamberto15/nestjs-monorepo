import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The indexes of the migrated schema, read from PostgreSQL's catalog: every
 * table of the app and of the generator's fixture (test/fixtures), so a new
 * module or a generated feature is held to the same rules. The test data is
 * a few rows, where a missing index never shows: this is what catches one.
 * Raw SQL: the catalogs have no Drizzle API (and specs are outside the rule).
 */
let client: Client;

beforeAll(async () => {
  client = new Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await client.connect();
});

afterAll(() => client.end());

/**
 * Finds foreign keys in `public` that lack a covering index.
 * Covered: an index whose leading columns are the key's (in any order), or
 * for a tenant key `(tenant_id, x)` one leading with `x`. A partial index
 * also covers a `MATCH SIMPLE` key when every `AND`-conjunct of its predicate
 * is `<fk_col> IS NOT NULL` for a column in the key (rows outside the index
 * hold NULL and do not reference the parent).
 */
const UNCOVERED_FOREIGN_KEYS_SQL = `
  with fk as (
    select c.conrelid, c.conname, c.conkey, c.confmatchtype,
           array(select a.attnum from unnest(c.conkey) k(n)
                 join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n
                 where a.attname <> 'tenant_id') as own,
           array(select format('%I IS NOT NULL', a.attname)
                 from unnest(c.conkey) k(n)
                 join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n) as not_null_terms
    from pg_constraint c
    where c.contype = 'f' and c.connamespace = 'public'::regnamespace
  )
  select format('%s.%s (%s)', fk.conrelid::regclass, fk.conname,
           (select string_agg(attname, ', ') from pg_attribute
            where attrelid = fk.conrelid and attnum = any(fk.conkey))) as key
  from fk
  where not exists (
    select 1 from pg_index i
    where i.indrelid = fk.conrelid
      and (
        i.indpred is null
        or (
          fk.confmatchtype = 's'
          and not exists (
            select 1
            from unnest(string_to_array(pg_get_expr(i.indpred, i.indrelid), ' AND ')) term(expr)
            where not (trim(both '() ' from term.expr) = any(fk.not_null_terms))
          )
        )
      )
      and (
        ((i.indkey::int2[])[0:cardinality(fk.conkey) - 1] @> fk.conkey
         and (i.indkey::int2[])[0:cardinality(fk.conkey) - 1] <@ fk.conkey)
        or (cardinality(fk.own) between 1 and cardinality(fk.conkey) - 1
            and (i.indkey::int2[])[0] = any(fk.own))))
  order by 1`;

describe('the indexes', () => {
  it('cover every foreign key', async () => {
    const { rows } = await client.query<{ key: string }>(
      UNCOVERED_FOREIGN_KEYS_SQL,
    );
    expect(
      rows.map((row) => row.key),
      'Add an index on these keys in their table file (index(…).on(…)), then pnpm db:generate',
    ).toEqual([]);
  });

  it('accepts a partial index whose predicate is strictly IS NOT NULL on the FK, and rejects narrower ones', async () => {
    await client.query(`
      create table _idx_parent (id uuid primary key);
      create table _idx_child (
        id uuid primary key,
        parent_id uuid references _idx_parent(id),
        deleted_at timestamptz
      );
    `);
    try {
      // Narrower partial predicate (excludes non-null rows with deleted_at set): must be reported.
      await client.query(
        'create index _idx_child_narrow on _idx_child (parent_id) where parent_id is not null and deleted_at is null',
      );
      const narrow = await client.query<{ key: string }>(
        UNCOVERED_FOREIGN_KEYS_SQL,
      );
      expect(narrow.rows.map((row) => row.key)).toContain(
        '_idx_child._idx_child_parent_id_fkey (parent_id)',
      );

      // Strict IS NOT NULL on the FK column: covers every referencing row.
      await client.query('drop index _idx_child_narrow');
      await client.query(
        'create index _idx_child_partial on _idx_child (parent_id) where parent_id is not null',
      );
      const covered = await client.query<{ key: string }>(
        UNCOVERED_FOREIGN_KEYS_SQL,
      );
      expect(covered.rows.map((row) => row.key)).not.toContain(
        '_idx_child._idx_child_parent_id_fkey (parent_id)',
      );
    } finally {
      await client.query('drop table if exists _idx_child, _idx_parent');
    }
  });

  it('hold none that another already serves', async () => {
    // Redundant: a plain index whose columns lead another of the same
    // kind. It slows every write and serves no query the other doesn't.
    const { rows } = await client.query<{ redundant: string }>(`
      select format('%s (served by %s)', a.indexrelid::regclass, b.indexrelid::regclass) as redundant
      from pg_index a
      join pg_index b on b.indrelid = a.indrelid and b.indexrelid <> a.indexrelid
      join pg_class ca on ca.oid = a.indexrelid
      join pg_class cb on cb.oid = b.indexrelid
      where ca.relnamespace = 'public'::regnamespace
        and not a.indisunique and a.indpred is null and b.indpred is null
        and a.indexprs is null and b.indexprs is null and ca.relam = cb.relam
        and cardinality(a.indkey::int2[]) <= cardinality(b.indkey::int2[])
        and (b.indkey::int2[])[0:cardinality(a.indkey::int2[]) - 1] = a.indkey::int2[]
      order by 1`);
    expect(
      rows.map((row) => row.redundant),
      'Drop the redundant index from its table file, then pnpm db:generate',
    ).toEqual([]);
  });

  it('hold none that the tenant wall keeps every search from', async () => {
    // Under row-level security PostgreSQL seeks an index by leakproof
    // operators only; a GIN index (`@@`, `@>`, `?`) has none, so it slows
    // every write and serves no query of the app's role. The word searches'
    // starts with the tenant, whose `=` is one (core/tenancy/tenant-search.ts).
    const { rows } = await client.query<{ unused: string }>(`
      select i.indexrelid::regclass::text as unused
      from pg_index i
      join pg_class t on t.oid = i.indrelid
      where t.relnamespace = 'public'::regnamespace and t.relrowsecurity
        and not exists (
          select 1 from unnest(i.indclass::oid[]) as k(opclass)
          join pg_opclass c on c.oid = k.opclass
          join pg_amop a on a.amopfamily = c.opcfamily
          join pg_operator o on o.oid = a.amopopr
          join pg_proc p on p.oid = o.oprcode
          where p.proleakproof)
      order by 1`);
    expect(
      rows.map((row) => row.unused),
      'Drop the index from its table file, then pnpm db:generate',
    ).toEqual([]);
  });
});
