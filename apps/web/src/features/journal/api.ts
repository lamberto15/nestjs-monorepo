import { unwrap } from '@nestjs-monorepo/api-client';
import { call, type Schemas, panelKeys } from '@/components/records/panels/api';

export type JournalEntry = Schemas['JournalEntry'];

/** The journal's query key, under the record's panels (`panelKeys.all`). */
export const journalKeys = (base: string, id: string) =>
  [...panelKeys.all(base, id), 'journal'] as const;

/** A page, newest first: a record may have thousands of entries. */
export const listJournal = (base: string, id: string, cursor?: string) =>
  unwrap(
    call<Schemas['JournalPage']>('GET', base, '/journal', {
      params: { path: { id }, query: { limit: 20, cursor } },
    }),
  );

export const addJournalEntry = (
  base: string,
  id: string,
  body: { kind: string; text: string },
) =>
  unwrap(
    call<JournalEntry>('POST', base, '/journal', {
      params: { path: { id } },
      body,
    }),
  );
