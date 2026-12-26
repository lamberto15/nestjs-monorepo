import { getTableName, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { type ClientBase, escapeIdentifier } from 'pg';
import { databaseErrorKind } from './database-errors.js';
import type { Database } from './database.js';

/*
 * Tables split by month: a table whose migration ends in
 * `PARTITION BY RANGE ("at")`, on one timestamptz column of its primary key
 * (README.md, "Tables split by month"). PostgreSQL keeps each month in a
 * table of its own: the newest one's index fits in memory however long the
 * history, and an old month goes at once instead of row by row.
 */

/** Where the months are: `partitions.<table>_2026_12`. No role of the app is let in: a month has no tenant wall of its own, its table has. */
export const MONTHS_SCHEMA = 'partitions';

/** Months made ahead, at every migrate: how long a deployment may go without one. */
const AHEAD = 24;

/** The start of the month `at` is in, or of the one `shift` months later, in UTC. */
export const monthStart = (at: Date, shift = 0) =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + shift));

/**
 * Makes the months of every table split by month, as the tables' owner: this
 * month and the next 24, and those `<table>_rest` holds rows of, which move
 * there (`_rest` takes a row whose month has no table: history brought in,
 * or more than 24 months without a migrate). A table busy for two seconds
 * keeps the months it has until the next migrate.
 */
export async function ensureMonths(
  client: ClientBase,
  log: (line: string) => void = () => {},
) {
  const { rows: tables } = await client.query<{ name: string; key: string }>(
    `select c.relname as name, a.attname as key
     from pg_partitioned_table p
     join pg_class c on c.oid = p.partrelid
     join pg_attribute a on a.attrelid = c.oid and a.attnum = p.partattrs[0]
     where c.relnamespace = 'public'::regnamespace
       and p.partstrat = 'r' and p.partnatts = 1 and a.atttypid = 'timestamptz'::regtype
     order by 1`,
  );
  if (tables.length === 0) return;
  await client.query(`create schema if not exists ${MONTHS_SCHEMA}`);
  for (const { name, key } of tables) {
    const of = (suffix: string) =>
      `${MONTHS_SCHEMA}.${escapeIdentifier(`${name}_${suffix}`)}`;
    const parent = `public.${escapeIdentifier(name)}`;
    const at = escapeIdentifier(key);
    const rest = of('rest');
    try {
      await client.query(`set lock_timeout = '2s'`);
      const { rows: found } = await client.query<{ missing: boolean }>(
        'select to_regclass($1) is null as missing',
        [rest],
      );
      if (found[0]!.missing) {
        await client.query(
          `create table ${rest} partition of ${parent} default`,
        );
      }
      const { rows: months } = await client.query<{
        label: string;
        from: string;
        to: string;
      }>(
        `select to_char(month at time zone 'UTC', 'YYYY_MM') as label,
                to_char(month at time zone 'UTC', 'YYYY-MM-DD"T00:00:00Z"') as from,
                to_char(month at time zone 'UTC' + interval '1 month', 'YYYY-MM-DD"T00:00:00Z"') as to
         from (select generate_series(date_trunc('month', now(), 'UTC'), date_trunc('month', now(), 'UTC') + interval '${AHEAD} months', '1 month', 'UTC')
               union select date_trunc('month', ${at}, 'UTC') from ${rest}) as months(month)
         where to_regclass(format('%I.%I', $1::text, $2 || to_char(month at time zone 'UTC', '_YYYY_MM'))) is null
         order by month`,
        [MONTHS_SCHEMA, name],
      );
      for (const { label, from, to } of months) {
        const month = of(label);
        // One transaction (several statements in one query). Attached, not
        // created in place: that would stop every read of the table.
        await client.query(
          `lock table ${rest} in access exclusive mode;
           create table ${month} (like ${parent} including defaults);
           with moved as (delete from ${rest} where ${at} >= '${from}' and ${at} < '${to}' returning *)
             insert into ${month} select * from moved;
           alter table ${parent} attach partition ${month} for values from ('${from}') to ('${to}')`,
        );
      }
      if (months.length > 0) {
        log(`Table "${name}": ${months.length} month(s) made.`);
      }
      // Row-level security on, with no policy: nobody but the owner reads a
      // month by its own name, whatever is granted (one made by hand too).
      // Read through its table, the table's policies are the ones that hold.
      const { rows: open } = await client.query<{ month: string }>(
        `select format('%I.%I', n.nspname, c.relname) as month
         from pg_inherits i join pg_class c on c.oid = i.inhrelid join pg_namespace n on n.oid = c.relnamespace
         where i.inhparent = $1::regclass and not c.relrowsecurity`,
        [parent],
      );
      for (const { month } of open) {
        await client.query(`alter table ${month} enable row level security`);
      }
    } catch (error) {
      if (databaseErrorKind(error) !== 'lock_timeout') throw error;
      log(`Table "${name}" is busy: its new months wait for the next migrate.`);
    } finally {
      await client.query('reset lock_timeout');
    }
  }
}

/** One month of a table split by month. */
export interface Month {
  /** Its table, in `partitions`. */
  name: string;
  from: Date;
  /** The start of the next one. */
  to: Date;
}

/**
 * The months of `table` that were over by `before`, oldest first.
 * @public for the job that empties the old months of a table (README.md)
 */
export async function monthsBefore(
  db: Database,
  table: PgTable,
  before: Date,
): Promise<Month[]> {
  // The catalog, which the query builder doesn't have.
  const { rows } = await db.execute<{ name: string }>(
    sql`select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid
        where i.inhparent = ${getTableName(table)}::regclass order by 1`,
  );
  return rows.flatMap(({ name }) => {
    const [, year, month] = /_(\d{4})_(\d{2})$/.exec(name) ?? [];
    if (!year || !month) return []; // `_rest`
    const from = new Date(Date.UTC(Number(year), Number(month) - 1));
    const to = monthStart(from, 1);
    return to <= before ? [{ name, from, to }] : [];
  });
}

/**
 * Empties a month at once, whatever it holds, as the maintenance role (the
 * one role that may). In a transaction: a table busy for two seconds is a
 * `lock_timeout`, so the reads behind this one don't wait for a long one.
 * @public as {@link monthsBefore}
 */
export async function emptyMonth(db: Database, { name }: Month) {
  await db.execute(sql`set local lock_timeout = '2s'`);
  // The builder has no TRUNCATE.
  await db.execute(
    sql`truncate ${sql.identifier(MONTHS_SCHEMA)}.${sql.identifier(name)}`,
  );
}
