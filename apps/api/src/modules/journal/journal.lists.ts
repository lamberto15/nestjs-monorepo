import { listQuery } from '../../core/http/list-query.js';
import { journalEntrySchema } from './journal.schemas.js';
import { journalEntries } from './journal.tables.js';

/** What a record's journal can be filtered and sorted by: one record's entries are read, so no filter needs an index. */
export const JOURNAL_LIST = listQuery(
  {
    kind: { column: journalEntries.kind, type: 'string', ops: ['eq', 'in'] },
    author: {
      column: journalEntries.author,
      type: 'string',
      ops: ['eq', 'in'],
      ref: 'principal',
    },
    at: {
      column: journalEntries.at,
      type: 'datetime',
      ops: ['gt', 'gte', 'lt', 'lte', 'between'],
      sortable: true,
    },
  },
  { select: Object.keys(journalEntrySchema.shape), sort: '-at' },
);
