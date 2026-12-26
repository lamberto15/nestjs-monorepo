import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { and, asc, desc, ilike, inArray, isNull, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { Database } from '../../core/database/database.js';
import { escapeLike } from '../../core/http/list-query.js';
import type { RecordRegistration } from '../records/records.service.js';
import type { ReferenceTarget } from '../fields/field.js';

/**
 * The query of a record's options (GET /v1/lists/{subject}/options), over
 * the record's own table, in the caller's tenant and transaction
 * (`@InjectTransaction()`).
 */
@Injectable()
export class ListsRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  /**
   * The ids of the live records among `id` (else all), whose `title`
   * column contains `q`, held to `filters`, by title then newest.
   */
  async optionIds(
    record: RecordRegistration,
    {
      id,
      q,
      title,
      filters,
      limit,
    }: {
      id?: string[];
      q?: string;
      title: string | null;
      filters: (SQL | undefined)[];
      limit: number;
    },
  ) {
    const table = record.feature.table as unknown as PgTable &
      Record<string, AnyPgColumn>;
    const column = title ? table[title] : undefined;
    // Without a title column a search has nothing to match.
    if (q && !column) return [];
    const rows = (await this.db
      .select({ id: table.id! })
      .from(table)
      .where(
        and(
          id ? inArray(table.id!, id) : undefined,
          q && column ? ilike(column, `%${escapeLike(q)}%`) : undefined,
          ...filters,
          table.deletedAt ? isNull(table.deletedAt) : undefined,
        ),
      )
      .orderBy(...(column ? [asc(column)] : []), desc(table.id!))
      .limit(id ? id.length : limit)) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** Option rows for a non-record reference target (`tableHolds(..., { title })`). */
  async targetOptions(
    target: ReferenceTarget,
    {
      id,
      q,
      filter,
      limit,
    }: {
      id?: string[];
      q?: string;
      filter?: SQL;
      limit: number;
    },
  ) {
    const column = target.title;
    if (q && !column) return [];
    const rows = (await this.db
      .select({
        id: target.table.id,
        ...(column && { title: column }),
      })
      .from(target.table as unknown as PgTable)
      .where(
        and(
          id ? inArray(target.table.id, id) : undefined,
          q && column ? ilike(column, `%${escapeLike(q)}%`) : undefined,
          filter,
        ),
      )
      .orderBy(...(column ? [asc(column)] : []), desc(target.table.id))
      .limit(id ? id.length : limit)) as { id: string; title?: unknown }[];
    return rows.map((row) => ({
      id: row.id,
      title: typeof row.title === 'string' ? row.title : null,
    }));
  }
}
