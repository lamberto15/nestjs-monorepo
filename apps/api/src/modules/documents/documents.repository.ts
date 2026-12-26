import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import {
  and,
  desc,
  eq,
  inArray,
  lt,
  notExists,
  notInArray,
  or,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from '../../core/database/database.js';
import {
  afterCursor,
  type PageQuery,
  pageOffset,
  pageOrder,
} from '../../core/http/pagination.js';
import { notHeld } from '../../iam/holds/holds.tables.js';
import { type DocumentStatus, documents } from './documents.tables.js';

type NewDocument = typeof documents.$inferInsert;

const other = alias(documents, 'other');

/** The documents' queries, in the caller's transaction and tenant. */
@Injectable()
export class DocumentsRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async insert(values: NewDocument) {
    const [row] = await this.db.insert(documents).values(values).returning();
    return row!;
  }

  async findById(id: string) {
    const [row] = await this.db
      .select()
      .from(documents)
      .where(eq(documents.id, id));
    return row;
  }

  /** The requester's document of a record and locale in one of `statuses`. */
  async findOpen(
    document: Pick<
      NewDocument,
      'source' | 'recordId' | 'requestedBy' | 'locale'
    >,
    statuses: readonly DocumentStatus[],
  ) {
    const [row] = await this.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.source, document.source),
          eq(documents.recordId, document.recordId),
          eq(documents.requestedBy, document.requestedBy),
          eq(documents.locale, document.locale),
          inArray(documents.status, [...statuses]),
        ),
      );
    return row;
  }

  /**
   * The newest issued document of a record in this template, language,
   * time zone, fields (sorted), brand and template hash and record
   * `updated_at`. One issued before those were kept (NULL) never matches.
   */
  async findIssued(
    document: Pick<
      NewDocument,
      'subject' | 'recordId' | 'template' | 'locale' | 'timezone'
    > & { fields: string[]; brand: string; recordUpdatedAt: Date },
  ) {
    const [row] = await this.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.subject, document.subject),
          eq(documents.recordId, document.recordId),
          eq(documents.template, document.template),
          eq(documents.locale, document.locale),
          eq(documents.timezone, document.timezone),
          eq(documents.fields, document.fields),
          eq(documents.brand, document.brand),
          eq(documents.recordUpdatedAt, document.recordUpdatedAt),
          eq(documents.status, 'completed'),
        ),
      )
      .orderBy(desc(documents.createdAt))
      .limit(1);
    return row;
  }

  /** A page of a record's documents (one row more than the limit). */
  async ofRecord(subject: string, recordId: string, query: PageQuery) {
    return this.db
      .select()
      .from(documents)
      .where(
        and(
          eq(documents.subject, subject),
          eq(documents.recordId, recordId),
          afterCursor(documents.id, query),
        ),
      )
      .orderBy(...pageOrder(documents.id, query))
      .limit(query.limit + 1)
      .offset(pageOffset(query));
  }

  /**
   * Changes a document still in one of `statuses` (and held by `runToken`
   * when given); undefined when it no longer is.
   */
  async updateIn(
    id: string,
    statuses: readonly DocumentStatus[],
    values: Partial<NewDocument>,
    runToken?: string,
  ) {
    const [row] = await this.db
      .update(documents)
      .set(values)
      .where(
        and(
          eq(documents.id, id),
          inArray(documents.status, [...statuses]),
          runToken ? eq(documents.runToken, runToken) : undefined,
        ),
      )
      .returning();
    return row;
  }

  /**
   * Moves a record's documents to the one it is merged into. None shows
   * that one as it is now, so a request reuses none (`record_updated_at`
   * emptied). One in `open` stays when its requester has another there in
   * the same language: one at a time (documents_pending_idx).
   */
  async moveRecord(
    subject: string,
    from: string,
    to: string,
    open: readonly DocumentStatus[],
  ) {
    await this.db
      .update(documents)
      .set({ recordId: to, recordUpdatedAt: null })
      .where(
        and(
          eq(documents.subject, subject),
          eq(documents.recordId, from),
          or(
            notInArray(documents.status, [...open]),
            notExists(
              this.db
                .select({ id: other.id })
                .from(other)
                .where(
                  and(
                    eq(other.source, documents.source),
                    eq(other.recordId, to),
                    eq(other.requestedBy, documents.requestedBy),
                    eq(other.locale, documents.locale),
                    inArray(other.status, [...open]),
                  ),
                ),
            ),
          ),
        ),
      );
  }

  /** Deletes the records' documents. */
  async deleteOfRecords(subject: string, ids: readonly string[]) {
    await this.db
      .delete(documents)
      .where(
        and(
          eq(documents.subject, subject),
          inArray(documents.recordId, [...ids]),
        ),
      );
  }

  /** A page of the requester's documents, newest first, before `cursor`. */
  async ofRequester(
    requestedBy: string,
    cursor: string | undefined,
    limit: number,
  ) {
    return this.db
      .select()
      .from(documents)
      .where(
        and(
          eq(documents.requestedBy, requestedBy),
          cursor ? lt(documents.id, cursor) : undefined,
        ),
      )
      .orderBy(desc(documents.id))
      .limit(limit);
  }

  async renameRequester(from: string, to: string) {
    await this.db
      .update(documents)
      .set({ requestedBy: to })
      .where(
        and(
          eq(documents.requestedBy, from),
          notHeld(documents.subject, documents.recordId),
        ),
      );
  }
}
