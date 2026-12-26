import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { and, desc, getColumns, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Database } from '../../core/database/database.js';
import {
  excludes,
  headline,
  matches,
  rank,
  rankedMatches,
  textSearch,
  vectorOf,
} from '../records/full-text.js';
import type { RecordRegistration } from '../records/records.service.js';

/** The prefix of a snippet's column in a hit's row. */
export const SNIPPET = '__snippet_';

/**
 * The search's query over a record's table, in the caller's tenant and
 * transaction (`@InjectTransaction()`).
 */
@Injectable()
export class SearchRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  /**
   * The rows matching `q` and `filter`, best first, each with its `score`
   * and a `${SNIPPET}<field>` headline for each of `snippets`. `only`: the
   * fields matched, when not every searchable one.
   */
  async matches(
    table: RecordRegistration['feature']['table'],
    {
      only,
      q,
      filter,
      snippets,
      limit,
    }: {
      only?: readonly string[];
      q: string;
      filter: SQL | undefined;
      snippets: readonly string[];
      limit: number;
    },
  ) {
    const pg = table as unknown as PgTable;
    const vector = only
      ? vectorOf(only.map((name) => table[name]!))
      : table.search!;
    const rest = only ? and(filter, matches(vector, q)) : filter;
    // What matches in some fields matches in all of them, which the index
    // holds, but for an excluded word: a hidden field may have it.
    const search =
      only && excludes(q)
        ? { where: rest }
        : await textSearch(
            this.db,
            pg,
            { id: table.id, search: table.search! },
            q,
            rest,
          );
    const score = rank(vector, q);
    return (
      (await this.db
        // The whole row: the permission conditions (`mine`) read it.
        .select({
          ...getColumns(pg),
          score,
          ...Object.fromEntries(
            snippets.map((name) => [
              `${SNIPPET}${name}`,
              headline(table[name]!, q),
            ]),
          ),
        })
        .from(pg)
        // The best of the newest RANK_CAP matches: ranking reads every row it ranks.
        .where(await rankedMatches(this.db, pg, table.id, search))
        .orderBy(desc(score), desc(table.id))
        .limit(limit)) as Record<string, unknown>[]
    );
  }
}
