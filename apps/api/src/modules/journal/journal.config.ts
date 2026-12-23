import { registerAs } from '@nestjs/config';
import { z } from 'zod';
import { optional } from '../../core/config/env.helpers.js';
import { readEnv } from '../../core/config/env.js';

export const schema = z.object({
  /** Journal entries are kept this many full months, besides the current one (a legal hold keeps its record's); every night at 03:05 UTC the older ones go. Unset: for good. */
  JOURNAL_KEEP_MONTHS: optional().pipe(
    z.coerce.number<string | undefined>().int().min(1).optional(),
  ),
});

export const journalConfig = registerAs('journal', () => {
  const env = readEnv(schema);
  return { keepMonths: env.JOURNAL_KEEP_MONTHS };
});
