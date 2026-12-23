import { Injectable } from '@nestjs/common';
import { AuthorizationService } from '@nestjs/authorization';
import type { ListQuery } from '../../core/http/list-query.js';
import { toPage } from '../../core/http/pagination.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import { type Principal, principalKey } from '../../iam/auth/principal.js';
import { Records } from '../records/records.service.js';
import { JournalRepository } from './journal.repository.js';
import {
  type JournalEntryCreate,
  type JournalEntryView,
  journalEntryCreateSchema,
} from './journal.schemas.js';
import type { journalEntries } from './journal.tables.js';

type Entry = typeof journalEntries.$inferSelect;

/** An entry of any record, for `append()`. */
export type NewJournalEntry = JournalEntryCreate & {
  /** The record's permission subject: `Note`. */
  subject: string;
  recordId: string;
};

/**
 * A record's journal: what happened to it, written once and never changed.
 * Whoever may read the record reads it (a 404 otherwise, as for a missing
 * record), whoever may change the record adds to it. An entry has no audit
 * entry nor event of its own: it is the log, and there may be millions a day.
 */
@Injectable()
export class JournalService {
  constructor(
    private readonly repository: JournalRepository,
    private readonly records: Records,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  /** A page of a record's entries, newest first unless the query sorts. */
  async list(
    principal: Principal,
    subject: string,
    recordId: string,
    query: ListQuery,
  ) {
    await this.readable(principal, subject, recordId);
    const [rows, total] = await this.repository.list(subject, recordId, query);
    const page = toPage(rows, query, total);
    return { ...page, items: await this.views(page.items) };
  }

  /** Adds an entry to a record the principal may change. */
  async add(
    principal: Principal,
    subject: string,
    recordId: string,
    entry: JournalEntryCreate,
  ) {
    const row = await this.readable(principal, subject, recordId);
    const { policy } = this.records.of(subject).feature;
    await this.authorization.authorize(policy, 'update', principal, row);
    const [view] = await this.views(
      await this.repository.insert([
        { ...entry, subject, recordId, author: principalKey(principal) },
      ]),
    );
    return view!;
  }

  /**
   * Adds entries of any records in one insert (up to 5,000 or so: PostgreSQL
   * takes 65,535 values), for the project's own code that takes them from a
   * phone system or a queue. That code has checked the records; only the
   * entries' form is checked here, and they are the current tenant's.
   */
  async append(by: Principal, entries: readonly NewJournalEntry[]) {
    if (entries.length === 0) return;
    const author = principalKey(by);
    await this.repository.insert(
      entries.map(({ subject, recordId, at, ...rest }) => ({
        ...journalEntryCreateSchema.parse({ ...rest, at: at?.toISOString() }),
        subject,
        recordId,
        author,
      })),
    );
  }

  /** Records gone for good: their entries go with them (in that transaction). */
  async forget(subject: string, recordIds: readonly string[]) {
    if (recordIds.length === 0) return;
    await this.repository.deleteOfRecords(subject, recordIds);
  }

  /** A merge: the duplicate's entries are the survivor's. */
  async merge(subject: string, from: string, to: string) {
    await this.repository.moveRecord(subject, from, to);
  }

  /** The record, once the principal may read it (else a 404: its existence stays hidden). */
  private async readable(
    principal: Principal,
    subject: string,
    recordId: string,
  ) {
    const { store, feature } = this.records.of(subject);
    const row = await store.findOne(recordId, { visibleTo: principal });
    await this.authorization.authorize(feature.policy, 'read', principal, row);
    return row;
  }

  /** Entries as the API shows them, their authors named in one query. */
  private async views(rows: Entry[]): Promise<JournalEntryView[]> {
    const named = await this.audit.withActorNames(
      rows.map((row) => ({ actor: row.author })),
    );
    return rows.map(({ tenantId: _tenantId, ...row }, index) => ({
      ...row,
      at: row.at.toISOString(),
      authorName: named[index]!.actorName,
    }));
  }
}
