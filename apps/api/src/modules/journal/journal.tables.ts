import { getColumns, sql } from 'drizzle-orm';
import { jsonb, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { at } from '../../core/database/columns.js';
import { withholdColumns } from '../../core/database/withheld-columns.js';
import { tenantTable } from '../../core/tenancy/tenant-tables.js';

/**
 * What happened to records of any type (the record by its permission subject
 * and id): calls, messages, statuses. Made for a table of a billion rows, so
 * it is split by month (core/database, "Tables split by month": its migration
 * says `PARTITION BY RANGE ("at")`) and its key is its one index: a record's
 * entries in the order they happened. Another index costs every row written.
 */
export const journalEntries = tenantTable(
  'journal_entries',
  {
    // Not uuidPk(): the key is composite. In order of writing, for entries of one moment.
    id: uuid('id')
      .notNull()
      .default(sql`uuidv7()`),
    /** The record's permission subject: `Note`. */
    subject: text('subject').notNull(),
    recordId: uuid('record_id').notNull(),
    /** When it happened: the past for one brought in, never the future. */
    at: at('at').notNull().defaultNow(),
    /** What happened, in the project's own word: `call`, `sms`, `status`. */
    kind: text('kind').notNull(),
    text: text('text'),
    data: jsonb('data').$type<Record<string, unknown>>(),
    /** Who wrote it: `user:<id>`, `client:<id>` or `system:<job>`. */
    author: text('author').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.recordId, t.at, t.id] })],
);

// Append-only for the app's role too, but for the record a merge moves an entry to.
const { recordId: _recordId, ...written } = getColumns(journalEntries);
withholdColumns(journalEntries, Object.values(written), {
  privileges: ['update'],
});
