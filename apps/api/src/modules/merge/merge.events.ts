import { defineEvent } from '../../core/outbox/events.js';
import { type RecordDeclaration, recordKey } from '../records/record.js';

/** What a merge tells other modules. */
export interface RecordMergedPayload {
  subject: string;
  /** The survivor: what the duplicate's rows move to. */
  id: string;
  duplicateId: string;
  by: string;
}

/**
 * `<item>.merged`, published in the merge's transaction and delivered after
 * it commits. A module that keeps rows by (subject, record id) may subscribe,
 * with no import of this module (a record add-on uses RecordHooks.merged):
 * `@OnDomainEvent(defineEvent<RecordMergedPayload>('invoice.merged'), { consumer: 'tags-merge' })`.
 */
export const mergeEvents = (record: RecordDeclaration) => ({
  merged: defineEvent<RecordMergedPayload>(`${recordKey(record)}.merged`),
});
