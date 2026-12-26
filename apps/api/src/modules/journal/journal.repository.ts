import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import {
  emptyMonth,
  type Month,
  monthsBefore,
  monthStart,
} from '../../core/database/months.js';
import type { ListQuery } from '../../core/http/list-query.js';
import {
  afterCursor,
  countPage,
  pageOffset,
  pageOrder,
} from '../../core/http/pagination.js';
import { afterKey } from '../../core/tenancy/table-paging.js';
import { legalHolds, notHeld } from '../../iam/holds/holds.tables.js';
import { JOURNAL_LIST } from './journal.lists.js';
import { CLOCK_SKEW_MS } from './journal.schemas.js';
import { journalEntries } from './journal.tables.js';

export type NewEntry = typeof journalEntries.$inferInsert;

/** Months a newest-first page looks in before it looks in all of them. */
const RECENT_MONTHS = 3;

/** Held entries put back when their month is emptied; they pass through memory. */
const MOST_HELD = 10_000;

/** Entries an insert takes: PostgreSQL has 65,535 values for them. */
const INSERTED = 5_000;

/** The first and the last a uuid can be. */
const FIRST = '00000000-0000-0000-0000-000000000000';
const LAST = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

/** The order of one tenant's entries, as the key has them. */
const KEY = [journalEntries.recordId, journalEntries.at, journalEntries.id];
type Key = [recordId: string, at: Date, id: string];

const ofRecords = (subject: string, recordIds: readonly string[]) =>
  and(
    eq(journalEntries.subject, subject),
    inArray(journalEntries.recordId, [...recordIds]),
  );

/** The journal's queries, in the caller's transaction and tenant, but for the retention's across tenants. */
@Injectable()
export class JournalRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async insert(entries: NewEntry[]) {
    return this.db.insert(journalEntries).values(entries).returning();
  }

  /**
   * A page of a record's entries (one row more than the limit), and the
   * total when asked. Newest first, the last three months are read before
   * all of them: most pages end there, and a month left out is a table
   * PostgreSQL doesn't open (five times the pages a second with 37 months).
   */
  async list(subject: string, recordId: string, query: ListQuery) {
    const where = and(
      ofRecords(subject, [recordId]),
      JOURNAL_LIST.where(query),
    );
    const [sort] = query.sort ?? [];
    const last = query.after?.[0];
    // Nothing happened after now, nor after the last row of the page before.
    const newest = last
      ? new Date(last as string)
      : new Date(Date.now() + CLOCK_SKEW_MS);
    const until = sort?.desc
      ? lt(journalEntries.at, monthStart(newest, 1))
      : undefined;
    const page = (from?: SQL) =>
      this.db
        .select()
        .from(journalEntries)
        .where(and(where, from, until, afterCursor(journalEntries.id, query)))
        .orderBy(...pageOrder(journalEntries.id, query))
        .limit(query.limit + 1)
        .offset(pageOffset(query));
    const recent = until
      ? await page(
          gte(journalEntries.at, monthStart(newest, 1 - RECENT_MONTHS)),
        )
      : [];
    return Promise.all([
      recent.length > query.limit ? recent : page(),
      countPage(this.db, journalEntries, where, query),
    ]);
  }

  /** A merge: the duplicate's entries move to the survivor. */
  async moveRecord(subject: string, from: string, to: string) {
    await this.db
      .update(journalEntries)
      .set({ recordId: to })
      .where(ofRecords(subject, [from]));
  }

  async deleteOfRecords(subject: string, recordIds: readonly string[]) {
    await this.db.delete(journalEntries).where(ofRecords(subject, recordIds));
  }

  /** Every tenant's months that were over by `before`. */
  monthsBefore(before: Date) {
    return monthsBefore(this.db, journalEntries, before);
  }

  /**
   * Empties a month of every tenant at once, in a transaction, but for what
   * legal holds keep: that is put back. Whether it did: not when nothing else
   * is in it, nor when holds keep more than MOST_HELD entries of it.
   */
  async emptyMonth(month: Month) {
    const inMonth = and(
      gte(journalEntries.at, month.from),
      lt(journalEntries.at, month.to),
    );
    const ofHold = this.db
      .select()
      .from(journalEntries)
      .where(
        and(
          inMonth,
          eq(journalEntries.tenantId, legalHolds.tenantId),
          eq(journalEntries.subject, legalHolds.subject),
          // The held record, or every one: a range of the key either way.
          gte(
            journalEntries.recordId,
            sql`coalesce(${legalHolds.recordId}, ${FIRST})`,
          ),
          lte(
            journalEntries.recordId,
            sql`coalesce(${legalHolds.recordId}, ${LAST})`,
          ),
        ),
      )
      // Its order keeps PostgreSQL to the key: with a thousand holds it read
      // the whole month instead (87 million entries, past the time limit).
      .orderBy(...KEY.map((column) => asc(column)))
      .limit(MOST_HELD + 1)
      .as('entry');
    const held = await this.db
      .select()
      .from(legalHolds)
      .crossJoinLateral(ofHold)
      .where(isNull(legalHolds.releasedAt))
      .limit(MOST_HELD + 1);
    if (held.length > MOST_HELD) return false;
    // Each once: a record may be under two holds.
    const kept = [
      ...new Map(held.map(({ entry }) => [entry.id, entry])).values(),
    ];
    const some = await this.db
      .select({ id: journalEntries.id })
      .from(journalEntries)
      .where(inMonth)
      .limit(kept.length + 1);
    if (some.length <= kept.length) return false;
    await emptyMonth(this.db, month);
    for (let from = 0; from < kept.length; from += INSERTED) {
      await this.insert(kept.slice(from, from + INSERTED));
    }
    return true;
  }

  /**
   * Deletes the current tenant's entries from before `before`, but a held
   * record's, among the next `limit` after `after` in the order of the key.
   * Returns the last one looked at, to go on from; undefined at the end.
   */
  async deleteBefore(before: Date, limit: number, after?: Key) {
    const old = and(
      lt(journalEntries.at, before),
      after && afterKey(KEY, after),
    );
    const [last] = await this.db
      .select({
        recordId: journalEntries.recordId,
        at: journalEntries.at,
        id: journalEntries.id,
      })
      .from(journalEntries)
      .where(old)
      .orderBy(...KEY.map((column) => asc(column)))
      .offset(limit - 1)
      .limit(1);
    const key: Key | undefined = last && [last.recordId, last.at, last.id];
    await this.db
      .delete(journalEntries)
      .where(
        and(
          old,
          key && upToKey(key),
          notHeld(journalEntries.subject, journalEntries.recordId),
        ),
      );
    return key;
  }
}

/** Up to and with a key, as `afterKey()` is what comes after it. */
const upToKey = (key: Key) =>
  sql`(${sql.join(KEY, sql`, `)}) <= (${sql.join(
    key.map((value, index) => sql.param(value, KEY[index])),
    sql`, `,
  )})`;
