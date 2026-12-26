import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { and, isNull, lt, or } from 'drizzle-orm';
import type { Database } from '../database/database.js';
import {
  ofSubject,
  ofTenant,
  outboxDeadLetters,
  outboxMessages,
} from './outbox-store.view.js';

/** A message no relay holds: never leased, or its lease ran out. */
const notLeased = (now: number) =>
  or(isNull(outboxMessages.leaseUntil), lt(outboxMessages.leaseUntil, now));

/**
 * Removes an erased tenant's or subject's messages from `nest_outbox`, in the
 * caller's transaction: `@nestjs/outbox` purges by age only. Deleted, not
 * rewritten: a rewritten payload would still be delivered, and fail every
 * handler's schema. A message a relay holds now is left to finish.
 */
@Injectable()
export class OutboxRedactionRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async deleteDeadLettersOfTenant(tenantId: string) {
    const deleted = await this.db
      .delete(outboxDeadLetters)
      .where(ofTenant(outboxDeadLetters.headers, tenantId))
      .returning({ id: outboxDeadLetters.id });
    return deleted.length;
  }

  async deleteSubject(tenantId: string, subject: string, now: number) {
    const messages = await this.db
      .delete(outboxMessages)
      .where(
        and(
          ofTenant(outboxMessages.headers, tenantId),
          ofSubject(outboxMessages.headers, subject),
          notLeased(now),
        ),
      )
      .returning({ id: outboxMessages.id });
    const deadLetters = await this.db
      .delete(outboxDeadLetters)
      .where(
        and(
          ofTenant(outboxDeadLetters.headers, tenantId),
          ofSubject(outboxDeadLetters.headers, subject),
        ),
      )
      .returning({ id: outboxDeadLetters.id });
    return { messages: messages.length, deadLetters: deadLetters.length };
  }
}
