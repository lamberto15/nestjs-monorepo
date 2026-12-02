import { z } from 'zod';
import { DEFAULT_LIMIT, MAX_LIMIT } from '../../core/http/pagination.js';

export const feedQuerySchema = z.object({
  cursor: z
    .string()
    .regex(
      /^\d{1,15}$/,
      'A cursor of this feed: `nextCursor` or an item’s `cursor`.',
    )
    .transform(Number)
    .optional()
    .describe(
      '`nextCursor` of the previous page, or the `cursor` of the last item handled. Left out: from the oldest event kept.',
    ),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
});
export type FeedQuery = z.infer<typeof feedQuerySchema>;

export const feedEventSchema = z
  .object({
    /** The event's id: the same however often it is read. */
    id: z.uuid(),
    cursor: z
      .string()
      .meta({ example: '42' })
      .describe(
        'Where this event is in the feed: pass it as `cursor` to read what follows.',
      ),
    type: z.string().meta({ example: 'invoice.created' }),
    subject: z.string().meta({ example: 'Invoice' }),
    occurredAt: z.iso.datetime(),
    data: z
      .record(z.string(), z.unknown())
      .describe(
        'The public data of the event type (`GET /v1/webhook-event-types`), without the fields you may not read.',
      ),
  })
  .meta({ id: 'FeedEvent' });

export const feedPageSchema = z
  .object({
    items: z.array(feedEventSchema),
    nextCursor: z
      .string()
      .describe(
        'Never null: where to read from next, even when the page holds nothing you may read.',
      ),
    hasMore: z
      .boolean()
      .describe(
        'true: the page was full, read again at once; false: caught up, poll later.',
      ),
  })
  .meta({ id: 'FeedPage' });
