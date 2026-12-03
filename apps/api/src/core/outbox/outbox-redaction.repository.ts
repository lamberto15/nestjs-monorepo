import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { jsonb, pgSchema, text } from 'drizzle-orm/pg-core';
import type { Database } from '../database/database.js';
import { SUBJECT_HEADER, TENANT_HEADER } from './events.js';

/**
 * Minimal Drizzle schema for `@nestjs/outbox`'s `nest_outbox` tables
 * (owned by drizzle/20261117163241_background-stores). Not a `*.tables.ts`
 * file so drizzle-kit never emits DDL for them.
 */
const store = pgSchema('nest_outbox');

const outboxMessages = store.table('messages', {
  id: text('id').primaryKey(),
  payload: jsonb('payload'),
  headers: jsonb('headers').notNull(),
  lastError: text('last_error'),
  history: jsonb('history').notNull(),
});

const outboxDeadLetters = store.table('dead_letters', {
  id: text('id').primaryKey(),
  payload: jsonb('payload'),
  headers: jsonb('headers').notNull(),
  lastError: text('last_error'),
  history: jsonb('history').notNull(),
});

const REDACTED_PAYLOAD = { redacted: true };

/**
 * Scrubs payloads and error histories in `nest_outbox` for an erased tenant or
 * subject. Custom because `@nestjs/outbox` exposes time-based purge only.
 */
@Injectable()
export class OutboxRedactionRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async redactDeadLettersOfTenant(tenantId: string): Promise<number> {
    const updated = await this.db
      .update(outboxDeadLetters)
      .set({ payload: REDACTED_PAYLOAD, lastError: null, history: [] })
      .where(eq(sql`${outboxDeadLetters.headers}->>${TENANT_HEADER}`, tenantId))
      .returning({ id: outboxDeadLetters.id });
    return updated.length;
  }

  async redactSubject(
    tenantId: string,
    subject: string,
  ): Promise<{ messages: number; deadLetters: number }> {
    const [messages, deadLetters] = await Promise.all([
      this.db
        .update(outboxMessages)
        .set({ payload: REDACTED_PAYLOAD, lastError: null, history: [] })
        .where(
          and(
            eq(sql`${outboxMessages.headers}->>${TENANT_HEADER}`, tenantId),
            eq(sql`${outboxMessages.headers}->>${SUBJECT_HEADER}`, subject),
          ),
        )
        .returning({ id: outboxMessages.id }),
      this.db
        .update(outboxDeadLetters)
        .set({ payload: REDACTED_PAYLOAD, lastError: null, history: [] })
        .where(
          and(
            eq(sql`${outboxDeadLetters.headers}->>${TENANT_HEADER}`, tenantId),
            eq(sql`${outboxDeadLetters.headers}->>${SUBJECT_HEADER}`, subject),
          ),
        )
        .returning({ id: outboxDeadLetters.id }),
    ]);
    return { messages: messages.length, deadLetters: deadLetters.length };
  }
}
