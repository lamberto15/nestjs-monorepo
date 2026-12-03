import { Injectable } from '@nestjs/common';
import { OutboxRedactionRepository } from './outbox-redaction.repository.js';

/**
 * Removes erased personal data from `nest_outbox` (pending messages and dead
 * letters) at the erasure, rather than when OUTBOX_DEAD_LETTER_RETENTION_DAYS
 * runs out. Runs in the caller's transaction.
 */
@Injectable()
export class OutboxRedaction {
  constructor(private readonly repository: OutboxRedactionRepository) {}

  /** Deletes every dead letter of `tenantId`. */
  deleteTenantDeadLetters(tenantId: string) {
    return this.repository.deleteDeadLettersOfTenant(tenantId);
  }

  /**
   * Deletes the pending messages (none a relay holds now) and dead letters
   * of `tenantId` tagged with `subject` (`Events.publish(…, { subject })`).
   */
  deleteSubject(tenantId: string, subject: string) {
    return this.repository.deleteSubject(tenantId, subject, Date.now());
  }
}
