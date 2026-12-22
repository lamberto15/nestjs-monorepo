import { eq, sql, type AnyColumn } from 'drizzle-orm';
import { bigint, jsonb, pgSchema, text } from 'drizzle-orm/pg-core';
import { SUBJECT_HEADER, TENANT_HEADER } from './events.js';

/**
 * The outbox package's tables (`nest_outbox`, its Postgres store's schema
 * version 1), for what the package has no API for: counting and removing the
 * pending messages of a tenant (modules/ops) or of a person's undelivered
 * notifications (NotificationsService.settle()), counting those of a key
 * (modules/automations), and removing an erased subject's (OutboxRedaction).
 * Not a `*.tables.ts` file, so drizzle-kit never generates DDL for them: the
 * package's migration owns them. Only the columns used are declared.
 */
const store = pgSchema('nest_outbox');

export const outboxMessages = store.table('messages', {
  id: text('id').notNull(),
  topic: text('topic').notNull(),
  payload: jsonb('payload'),
  headers: jsonb('headers'),
  key: text('key'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  leaseUntil: bigint('lease_until', { mode: 'number' }),
});

export const outboxDeadLetters = store.table('dead_letters', {
  id: text('id').notNull(),
  topic: text('topic').notNull(),
  headers: jsonb('headers'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

/** A message of this tenant: Events.publish() names it in the headers. */
export const ofTenant = (headers: AnyColumn, tenantId: string) =>
  eq(sql`${headers}->>${TENANT_HEADER}`, tenantId);

/** A message about this subject: Events.publish(…, { subject }). */
export const ofSubject = (headers: AnyColumn, subject: string) =>
  eq(sql`${headers}->>${SUBJECT_HEADER}`, subject);
