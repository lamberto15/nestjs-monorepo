import { BadRequestException } from '@nestjs/common';
import {
  and,
  type AnyColumn,
  desc,
  getTableName,
  inArray,
  type SQL,
  sql,
} from 'drizzle-orm';
import {
  type AnyPgColumn,
  customType,
  index,
  type PgTable,
} from 'drizzle-orm/pg-core';
import type { Database } from '../../core/database/database.js';
import type { FilterField, ListQuery } from '../../core/http/list-query.js';
import type { SortBy } from '../../core/http/list-sort.js';
import {
  countPage,
  type PageQuery,
  type PageTotal,
} from '../../core/http/pagination.js';
import { isolation } from '../../core/tenancy/tenant-isolation.js';

/**
 * Full-text search with PostgreSQL's own: a `tsvector` column generated
 * from a record's `.searchable()` fields, its index (README.md, "What a
 * search costs"), and `websearch_to_tsquery` for what people type
 * (`fast "dark mode" -legacy`). The `simple` configuration: every language,
 * no stemming (a template can't know the language of its data). The
 * record's table (record.ts), its list's `?q=` (record.list.ts) and the
 * global search (modules/search) use it.
 */

/** The column type: a text search vector. */
const tsvector = customType<{ data: string; driverData: string }>({
  dataType: () => 'tsvector',
});

/** A vector the database keeps from `columns` (their SQL names), for a table's declaration. */
export const searchVector = (name: string, columns: readonly string[]) =>
  tsvector(name).generatedAlwaysAs(
    (): SQL =>
      sql`to_tsvector('simple'::regconfig, ${sql.join(
        columns.map(
          (column) => sql`coalesce(${sql.identifier(column)}::text, '')`,
        ),
        sql` || ' ' || `,
      )})`,
  );

/**
 * The index word searches go by (newestMatches()): over the tenant and the
 * vector, of the rows `where` keeps. Written with the row: gathered first
 * (PostgreSQL's default, `fastupdate`), one save in thousands would write
 * them all and hold the others up for most of a second.
 */
export const searchIndex = (
  name: string,
  { tenantId, search }: { tenantId: AnyPgColumn; search: AnyPgColumn },
  where?: SQL,
) => {
  const words = index(name)
    .using('gin', tenantId, search)
    .with({ fastupdate: false });
  return where ? words.where(where) : words;
};

/** What people typed, as a query: words, "phrases", -exclusions, or. */
const searchQuery = (q: string) =>
  sql`websearch_to_tsquery('simple'::regconfig, ${q})`;

/** Whether `q` excludes a word (`-legacy`): a dash that no letter or digit comes before. */
export const excludes = (q: string) => /(?<![\p{L}\p{N}])-/u.test(q);

/** The rows whose vector matches `q`. */
export const matches = (vector: AnyColumn | SQL, q: string) =>
  sql`${vector} @@ ${searchQuery(q)}`;

/** How well a row matches `q`: 0 to 1, more is better. */
export const rank = (vector: AnyColumn | SQL, q: string) =>
  sql<number>`ts_rank(${vector}, ${searchQuery(q)})`;

/** A snippet of `text` around the matches of `q`, the matches in <b>…</b>. */
export const headline = (text: AnyColumn | SQL, q: string) =>
  sql<string>`ts_headline('simple'::regconfig, ${text}, ${searchQuery(q)}, 'MaxFragments=2, MaxWords=14, MinWords=6, StartSel=<b>, StopSel=</b>')`;

/**
 * A vector of `columns` made now, for a search that must not match the
 * stored vector's other fields (one the caller may not read).
 */
export const vectorOf = (columns: readonly (AnyColumn | SQL)[]) =>
  sql`to_tsvector('simple'::regconfig, concat_ws(' ', ${sql.join(
    columns.map((column) => sql`${column}::text`),
    sql`, `,
  )}))`;

/**
 * The list fields of a searchable table: `q` (`?q=words`, matching the
 * vector) and `rank` (`?sort=-rank`: the best match first; without a `q`
 * every rank is 0 and the id orders). `fields`: the record fields the
 * vector is made of, so field-level permissions refuse `q` to whoever may
 * read one of them on no record.
 */
export const searchFilters = (
  vector: AnyPgColumn,
  fields: readonly string[],
): Record<'q' | 'rank', FilterField> => ({
  q: {
    column: vector,
    type: 'string',
    ops: ['eq'],
    conditions: { eq: (value) => matches(vector, String(value)) },
    reads: fields,
  },
  rank: {
    column: (query) =>
      typeof query.q === 'string'
        ? rank(vector, query.q)
        : sql<number>`0::real`,
    type: 'number',
    ops: [],
    sortable: true,
    reads: fields,
  },
});

/**
 * The most matches a rank sort or the global search ranks, and a list with
 * a `q` counts: each reads every row up to there, so past this the caller
 * narrows `q`.
 */
export const RANK_CAP = 1_000;

type Reader = Pick<Database, 'select'>;

/**
 * The most matches a search takes from the index at once: a list of them,
 * filtered and sorted, still takes a few tens of milliseconds.
 */
const MATCH_CAP = 5_000;

/** A search of a table: its conditions, and what the index gave when it was asked. */
export interface TextSearch {
  /** The conditions, the words included: by `found`'s ids when they are complete. */
  where: SQL | undefined;
  /** The ids of the tenant's matches, newest first: all of them up to MATCH_CAP, else the newest RANK_CAP + 1. */
  found?: { ids: string[]; complete: boolean };
  /** The conditions beside the words. */
  rest?: SQL;
}

/** The rows of these ids: one parameter, however many. */
const among = (id: AnyPgColumn, ids: string[]) =>
  sql`${id} = any(${sql.param(ids)}::uuid[])`;

/**
 * A search of `table` for `q`, by its searchIndex(): the live rows matching
 * it, whoever may read them, held to `rest` (what the caller may read, the
 * list's other filters). Few matches are read by id; of many, a page is
 * found sooner in the list's own order.
 */
export async function textSearch(
  db: Reader,
  table: PgTable,
  { id, search }: { id: AnyPgColumn; search: AnyPgColumn },
  q: string,
  rest: SQL | undefined,
): Promise<TextSearch> {
  const [found] = await db
    .select({
      ids: sql<string[]>`ids`,
      complete: sql<boolean>`complete`,
    })
    .from(
      isolation.matching(getTableName(table), searchQuery(q), {
        newest: RANK_CAP + 1,
        most: MATCH_CAP,
      }),
    );
  const words = found?.complete ? among(id, found.ids) : matches(search, q);
  return { found, rest, where: and(rest, words) };
}

/** Whether the newest matches, of more than the index gave, all meet the other conditions: they then answer for them all. */
async function newestSuffice(
  db: Reader,
  table: PgTable,
  id: AnyPgColumn,
  { found, rest }: TextSearch,
) {
  if (!found || found.complete) return false;
  const kept = await db
    .select({ id })
    .from(table)
    .where(and(rest, among(id, found.ids)));
  return kept.length > RANK_CAP;
}

/** How many rows a search matches, up to RANK_CAP: undefined unless the query asks (`count=true`). */
export async function countMatches(
  db: Reader,
  table: PgTable,
  id: AnyPgColumn,
  search: TextSearch,
  query: PageQuery,
): Promise<PageTotal | undefined> {
  return query.count && (await newestSuffice(db, table, id, search))
    ? { total: RANK_CAP, totalCapped: true }
    : countPage(db, table, search.where, query, RANK_CAP);
}

/** Which of its matches a search ranks: the newest RANK_CAP. */
export async function rankedMatches(
  db: Reader,
  table: PgTable,
  id: AnyPgColumn,
  search: TextSearch,
): Promise<SQL | undefined> {
  if (search.found && (await newestSuffice(db, table, id, search))) {
    return among(id, search.found.ids.slice(0, RANK_CAP));
  }
  return inArray(
    id,
    db
      .select({ id })
      .from(table)
      .where(search.where)
      .orderBy(desc(id))
      .limit(RANK_CAP),
  );
}

/**
 * A 400 `search_too_broad` when `?sort=` ranks a `q` that matches more
 * than RANK_CAP records (counted without the cursor: the same answer on
 * every page). No query unless the sort ranks and there is a `q`.
 */
export async function refuseBroadRank(
  db: Reader,
  table: PgTable,
  id: AnyPgColumn,
  search: TextSearch,
  query: ListQuery,
): Promise<void> {
  const sort = query.sort as SortBy[] | undefined;
  if (
    !sort?.some((item) => item.name === 'rank') ||
    typeof query.q !== 'string' ||
    query.q === ''
  ) {
    return;
  }
  const total = await countMatches(db, table, id, search, {
    ...query,
    count: true,
  });
  if (total?.totalCapped) {
    throw new BadRequestException({
      code: 'search_too_broad',
      message: `More than ${RANK_CAP} records match: narrow q to sort by rank.`,
    });
  }
}
