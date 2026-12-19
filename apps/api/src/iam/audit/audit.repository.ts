import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { and, eq, inArray, isNotNull, like, lt, not, or } from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import type { AuditHold } from './audit-holds.js';
import { auditLog } from './audit.tables.js';

/**
 * The entries a hold covers: those about its records (target type the
 * subject, `TestItem`, or its camel case, `user`), and for a person
 * (`User`) also what they did. Never null: a null target is not covered.
 */
const covered = ({ subject, recordId }: AuditHold) => {
  const about = and(
    isNotNull(auditLog.targetType),
    inArray(auditLog.targetType, [
      subject,
      subject.charAt(0).toLowerCase() + subject.slice(1),
    ]),
    recordId === null
      ? undefined
      : and(isNotNull(auditLog.targetId), eq(auditLog.targetId, recordId)),
  )!;
  if (subject !== 'User') return about;
  return or(
    about,
    recordId === null
      ? like(auditLog.actor, 'user:%')
      : eq(auditLog.actor, `user:${recordId}`),
  )!;
};

/**
 * The queries of the audit log, in the ambient transaction
 * (`@InjectTransaction()`) and the current tenant; `db` names another
 * transaction, as AuditService.record() lets its callers do.
 */
@Injectable()
export class AuditRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async insert(values: typeof auditLog.$inferInsert, db: Database = this.db) {
    await db.insert(auditLog).values(values);
  }

  /**
   * Deletes up to `limit` entries older than `before`, but those a legal
   * hold of `holds` covers; returns their ids.
   */
  deleteOlderThan(
    before: Date,
    limit: number,
    holds: readonly AuditHold[] = [],
  ) {
    const old = this.db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          lt(auditLog.at, before),
          ...holds.map((hold) => not(covered(hold))),
        ),
      )
      .limit(limit);
    return this.db
      .delete(auditLog)
      .where(inArray(auditLog.id, old))
      .returning({ id: auditLog.id });
  }
}
