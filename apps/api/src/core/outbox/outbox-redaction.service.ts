import { Injectable } from '@nestjs/common';
import { OutboxRedactionRepository } from './outbox-redaction.repository.js';

/**
 * Redacts personal data in `nest_outbox` (pending messages and dead letters)
 * on tenant or subject erasure so erased payloads do not linger until
 * `OUTBOX_DEAD_LETTER_RETENTION_DAYS`.
 */
@Injectable()
export class OutboxRedaction {
  constructor(private readonly repository: OutboxRedactionRepository) {}

  /** Scrubs every dead letter belonging to `tenantId`. */
  redactTenantDeadLetters(tenantId: string) {
    return this.repository.redactDeadLettersOfTenant(tenantId);
  }

  /**
   * Scrubs pending messages and dead letters tagged with `{ subject }`
   * (from `Events.publish(..., { subject })`) in `tenantId`.
   */
  redactSubject(tenantId: string, subject: string) {
    return this.repository.redactSubject(tenantId, subject);
  }
}
