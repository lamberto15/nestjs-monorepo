import { bigint, jsonb, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { at } from '../../core/database/columns.js';
import { tenantTable } from '../../core/tenancy/tenant-tables.js';

/**
 * A tenant's public domain events, in the order they were written here:
 * `position` is 1, 2, 3… with no gap, taken from `feed_heads` in the
 * transaction that inserts the row (FeedService.append). Old rows go by
 * age, oldest positions first (FeedRetentionJob).
 */
export const feedEvents = tenantTable(
  'feed_events',
  {
    /** The outbox message's id: the event's own, the same on every redelivery. */
    id: uuid('id').primaryKey(),
    position: bigint('position', { mode: 'number' }).notNull(),
    /** `testItem.created`: a type of the webhooks catalog. */
    type: text('type').notNull(),
    /** The public data (the declaration's `data` schema), unredacted: redacted per reader. */
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    /** When the event was published, in the transaction of its change. */
    occurredAt: at('occurred_at').notNull(),
  },
  (t) => [
    // Reading after a cursor, and the sweep's oldest-first delete.
    uniqueIndex('feed_events_position_idx').on(t.tenantId, t.position),
  ],
);

/**
 * One row per tenant: the last position taken. The writer's increment
 * locks it until its transaction ends, so positions commit in order.
 */
export const feedHeads = tenantTable(
  'feed_heads',
  {
    position: bigint('position', { mode: 'number' }).notNull().default(0),
  },
  (t) => [uniqueIndex('feed_heads_tenant_idx').on(t.tenantId)],
);
