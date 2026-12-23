import { z } from 'zod';
import { publishSchemas } from '../../core/http/openapi.js';
import { pageSchema } from '../../core/http/pagination.js';

/** The longest text of an entry, in characters, and the most `data` it takes, as JSON. */
export const MAX_ENTRY_TEXT = 4_000;
const MAX_ENTRY_DATA = 8_000;

/** Clocks differ: how far ahead of this server's an entry's may be. */
export const CLOCK_SKEW_MS = 5 * 60_000;
/** No entry is older: a mistyped year is not kept. */
const OLDEST = Date.UTC(2000, 0);

/** Body of `POST …/journal`. */
export const journalEntryCreateSchema = z.object({
  kind: z
    .string()
    .max(50)
    .regex(/^[a-z0-9][a-z0-9._-]*$/)
    .describe('What happened, in your own word: `call`, `sms`, `status`.')
    .meta({ example: 'call' }),
  text: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ENTRY_TEXT)
    .optional()
    .meta({ example: 'No answer, will try again after lunch.' }),
  data: z
    .record(z.string().min(1).max(100), z.unknown())
    .refine((data) => JSON.stringify(data).length <= MAX_ENTRY_DATA, {
      message: `takes at most ${MAX_ENTRY_DATA} characters of JSON`,
    })
    .optional()
    .describe(
      `Its details, up to ${MAX_ENTRY_DATA} characters of JSON. Shown, never searched.`,
    )
    .meta({ example: { seconds: 42, outcome: 'no-answer' } }),
  at: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .refine(
      (date) =>
        date.getTime() >= OLDEST &&
        date.getTime() <= Date.now() + CLOCK_SKEW_MS,
      { message: 'is when it happened: from 2000 on, and not in the future' },
    )
    .optional()
    .describe('When it happened; now when left out. Never in the future.'),
});
export type JournalEntryCreate = z.infer<typeof journalEntryCreateSchema>;

/** An entry of a record's journal, as the API shows it. */
export const journalEntrySchema = z
  .object({
    id: z.string(),
    subject: z.string().meta({ example: 'Note' }),
    recordId: z.string(),
    at: z.iso.datetime().describe('When it happened.'),
    kind: z.string().meta({ example: 'call' }),
    text: z.string().nullable(),
    data: z.record(z.string(), z.unknown()).nullable(),
    author: z
      .string()
      .describe('Who wrote it: `user:<id>`, `client:<id>` or `system:<job>`.'),
    authorName: z
      .string()
      .nullable()
      .describe(
        "The author's name now; null for a system job, a deleted account, or anyone the tenant never had.",
      )
      .meta({ example: 'Maya Patel' }),
  })
  .meta({ id: 'JournalEntry' });
export type JournalEntryView = z.infer<typeof journalEntrySchema>;

/** A page of entries (`GET …/journal`). */
export const journalPageSchema = pageSchema(journalEntrySchema).meta({
  id: 'JournalPage',
});

// The record panels type their answers from these, with or without a feature.
publishSchemas('journal', journalPageSchema);
