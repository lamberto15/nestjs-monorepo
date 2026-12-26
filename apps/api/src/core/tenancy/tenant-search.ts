import { type SQL, sql } from 'drizzle-orm';
import { type ClientBase, escapeIdentifier } from 'pg';

/**
 * Word searches under the wall. PostgreSQL seeks an index under row-level
 * security only by operators that can't leak a hidden row's value
 * ("leakproof"), and a word match (`@@`) is none: the search would read all
 * the tenant's rows. So every tenant table with a `search` vector gets a
 * function, `tenant_search.<table>()`. It runs as a role that reads that column
 * past the policies, keeps to the tenant by the setting they read, and
 * answers ids alone: whoever asked reads the rows by id, under the wall.
 *
 * Made after every migration from what the database has. The column's index
 * is the table's to declare (modules/records, searchIndex()): a GIN index
 * on (tenant_id, search).
 */
const SCHEMA = 'tenant_search';

/**
 * `tenant_search.<table>(query, newest, most)`: one row, the `ids` of the
 * tenant's rows that match, newest first, and whether they are `complete`: all
 * of them when no more than `most` match, else the newest `newest`.
 */
export const searchFunction = (
  table: string,
  query: SQL,
  { newest, most }: { newest: number; most: number },
): SQL =>
  sql`${sql.identifier(SCHEMA)}.${sql.identifier(table)}(${query}, ${newest}, ${most})`;

interface SearchedTable {
  table: string;
  /** Its index is there and whole. */
  indexed: boolean;
  /** The index's own condition (`deleted_at IS NULL`): the rows it holds. */
  predicate: string | null;
  /** The columns that condition reads. */
  columns: string[];
  /** Another index gives the tenant's rows newest first: (tenant_id, id). */
  ordered: boolean;
}

async function searchedTables(client: ClientBase) {
  const { rows } = await client.query<SearchedTable>(
    `select t.relname as "table", x.indexrelid is not null as indexed,
            pg_get_expr(x.indpred, x.indrelid) as predicate,
            array(select a.attname::text from pg_depend d
                  join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
                  where d.classid = 'pg_class'::regclass and d.objid = x.indexrelid
                    and d.refclassid = 'pg_class'::regclass and d.refobjid = t.oid
                  order by 1) as columns,
            exists (select 1 from pg_index o
                    join pg_attribute d on d.attrelid = t.oid and d.attnum = o.indkey[1] and d.attname = 'id'
                    where o.indrelid = t.oid and o.indisvalid and o.indpred is null
                      and o.indkey[0] = k.attnum) as ordered
     from pg_attribute v
     join pg_class t on t.oid = v.attrelid
     join pg_attribute k on k.attrelid = t.oid and k.attname = 'tenant_id'
     left join lateral (
       select i.* from pg_index i
       join pg_class c on c.oid = i.indexrelid
       join pg_am m on m.oid = c.relam and m.amname = 'gin'
       where i.indrelid = t.oid and i.indisvalid and i.indnkeyatts = 2
         and i.indkey[0] = k.attnum and i.indkey[1] = v.attnum
       limit 1) x on true
     where v.attname = 'search' and v.atttypid = 'tsvector'::regtype
       and t.relnamespace = 'public'::regnamespace and t.relkind in ('r', 'p')
       and t.relrowsecurity
     order by 1`,
  );
  const missing = rows.filter((row) => !row.indexed).map((row) => row.table);
  if (missing.length > 0) {
    throw new Error(
      `No word search of ${missing.join(', ')}: a valid GIN index on (tenant_id, search) is missing. Run pnpm db:generate and migrate again (an index a failed CREATE INDEX CONCURRENTLY left is dropped first).`,
    );
  }
  return rows;
}

/** The policy that lets the functions' role read a searched table. */
export const searchPolicy = (table: string) => `${table}_search`;

/** Rows looked at to learn how common the words are, and how many matches among them make them common. */
const SAMPLE = 200;
const COMMON = 5;

/**
 * The function of one table. The planner's statistics are of every tenant's
 * rows together: for a word common in one tenant and missing in another, it
 * would read the whole table for the second. So the tenant's newest rows are
 * asked first: where the words are common, the newest matches are among the
 * newest rows; else the index gives every match (`materialized`: the
 * planner may not walk the rows instead; `enable_seqscan`: nor the table).
 */
function functionOf(
  { table, predicate, ordered }: SearchedTable,
  tenant: string,
) {
  const rows = `from public.${escapeIdentifier(table)} where tenant_id = tenant and ${predicate ?? 'true'}`;
  const newestRows = `
    select count(*) into seen
    from (select search @@ query as hit ${rows} order by id desc limit ${SAMPLE}) as sample
    where hit;
    if seen >= ${COMMON} then
      ids := array(
        select id
        from (select id, search ${rows} order by id desc limit 4 * newest * ${SAMPLE} / seen) as recent
        where search @@ query order by id desc limit newest);
      if cardinality(ids) = newest then
        complete := false;
        return;
      end if;
    end if;`;
  return `create or replace function ${escapeIdentifier(SCHEMA)}.${escapeIdentifier(table)}(
      query tsquery, newest integer, most integer, out ids uuid[], out complete boolean)
    language plpgsql stable strict security definer
    set search_path = pg_catalog, pg_temp
    set plan_cache_mode = force_custom_plan
    set enable_seqscan = off
  as $search$
  declare
    tenant constant uuid := ${tenant};
    seen integer;
  begin${ordered ? newestRows : ''}
    ids := array(
      with matched as materialized (select id ${rows} and search @@ query)
      select id from matched order by id desc limit most + 1);
    complete := cardinality(ids) <= most;
    if not complete then
      ids := ids[1:newest];
    end if;
  end
  $search$`;
}

/**
 * The role the functions run as (the owner's own, as roles are the whole
 * server's), made when missing, and taken by the owner to make what is its.
 */
async function ensureSearchRole(client: ClientBase) {
  const { rows } = await client.query<{
    role: string;
    exists: boolean;
    unfit: boolean;
    settable: boolean;
  }>(
    `select o.role, r.oid is not null as exists,
            coalesce(r.rolcanlogin or r.rolsuper or r.rolbypassrls, false) as unfit,
            coalesce(pg_has_role(current_user, r.oid, 'SET'), false) as settable
     from (select (current_user || '_search')::name::text as role) o
     left join pg_roles r on r.rolname = o.role`,
  );
  const { role, exists, unfit, settable } = rows[0]!;
  const r = escapeIdentifier(role);
  if (unfit) {
    throw new Error(
      `Role "${role}" runs the word searches (core/tenancy/tenant-search.ts), so it may not log in, be a superuser or bypass row-level security: ALTER ROLE ${r} NOLOGIN NOSUPERUSER NOBYPASSRLS.`,
    );
  }
  if (!exists) await client.query(`create role ${r} nologin`);
  // Never inherited: the policies that let the role read would let the owner.
  if (!settable) {
    await client.query(
      `grant ${r} to current_user with set true, inherit false`,
    );
  }
  return role;
}

/** Lets the role read each searched table's words, and no table any more that is none. */
async function ensureSearchPolicies(
  client: ClientBase,
  role: string,
  tables: readonly SearchedTable[],
) {
  const r = escapeIdentifier(role);
  const { rows: policies } = await client.query<{
    table: string;
    policy: string;
    own: boolean;
  }>(
    `select c.relname as "table", p.polname as policy,
            p.polroles = array[$1::regrole::oid] as own
     from pg_policy p join pg_class c on c.oid = p.polrelid
     where c.relnamespace = 'public'::regnamespace
       and (p.polroles = array[$1::regrole::oid]
            or p.polpermissive and p.polname = c.relname || '_search')`,
    [r],
  );
  const kept = new Set<string>();
  for (const { table, policy, own } of policies) {
    if (own && tables.some((searched) => searched.table === table)) {
      kept.add(table);
      continue;
    }
    // A table searched no more, or another owner's role, in a database
    // restored on this server.
    const t = `public.${escapeIdentifier(table)}`;
    await client.query(`drop policy ${escapeIdentifier(policy)} on ${t}`);
    await client.query(`revoke all on ${t} from ${r}`);
  }
  await client.query(`grant usage on schema public to ${r}`);
  for (const { table, columns } of tables) {
    const t = `public.${escapeIdentifier(table)}`;
    const read = [...new Set(['id', ...columns])].map(escapeIdentifier);
    await client.query(`grant select (${read.join(', ')}) on ${t} to ${r}`);
    if (!kept.has(table)) {
      await client.query(
        `create policy ${escapeIdentifier(searchPolicy(table))} on ${t} for select to ${r} using (true)`,
      );
    }
  }
}

/**
 * Makes the role, its policies and the functions, as the tables' owner in
 * the migration's transaction; `tenant` is the current tenant as the
 * policies write it. Returns the role and the tables it reads, which the
 * wall's check then expects.
 */
export async function ensureSearch(
  client: ClientBase,
  { app, tenant }: { app: string; tenant: string },
) {
  const tables = await searchedTables(client);
  const role = await ensureSearchRole(client);
  const s = escapeIdentifier(SCHEMA);
  const a = escapeIdentifier(app);
  const r = escapeIdentifier(role);
  await ensureSearchPolicies(client, role, tables);
  const { rows: schemas } = await client.query<{ owner: string }>(
    `select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = $1`,
    [SCHEMA],
  );
  if (schemas[0] && schemas[0].owner !== role) {
    throw new Error(
      `Schema "${SCHEMA}" is "${schemas[0].owner}"'s, not "${role}"'s, as a restore without that role leaves it: DROP SCHEMA ${s} CASCADE as "${schemas[0].owner}" (it holds the word searches' functions alone), then migrate again.`,
    );
  }
  await client.query(`create schema if not exists ${s} authorization ${r}`);
  await client.query(`set local role ${r}`);
  await client.query(`grant usage on schema ${s} to ${a}`);
  for (const searched of tables) {
    await client.query(functionOf(searched, tenant));
    const f = `${s}.${escapeIdentifier(searched.table)}`;
    await client.query(`revoke all on function ${f} from public`);
    await client.query(`grant execute on function ${f} to ${a}`);
  }
  const { rows: stale } = await client.query<{ name: string }>(
    `select oid::regprocedure::text as name from pg_proc
     where pronamespace = $1::regnamespace and proname <> all($2::text[])`,
    [SCHEMA, tables.map(({ table }) => table)],
  );
  for (const { name } of stale) await client.query(`drop function ${name}`);
  await client.query('reset role');
  return { role, tables: new Set(tables.map(({ table }) => table)) };
}
