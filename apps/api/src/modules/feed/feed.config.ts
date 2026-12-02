import { registerAs } from '@nestjs/config';
import { z } from 'zod';
import { readEnv } from '../../core/config/env.js';
import { integer } from '../../core/config/env.helpers.js';

export const schema = z.object({
  /** Events older than this many days leave the feed every night; a reader whose cursor is older must start over (410 feed_cursor_expired). */
  FEED_RETENTION_DAYS: integer(14, { min: 1 }),
});

export const feedConfig = registerAs('feed', () => {
  const env = readEnv(schema);
  return { retentionDays: env.FEED_RETENTION_DAYS };
});
