import { Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { QueryBuilder } from 'drizzle-orm/pg-core';
import { ClsServiceManager } from 'nestjs-cls';
import { reportError } from '../../core/observability/report-error.js';
import { auditLog } from './audit.tables.js';

const AUDIT_RUN = 'auditRun';
const AT_END = 'auditRunAtEnd';
const logger = new Logger('AuditRun');

/**
 * Runs `work` as part of a run (a bulk run): every audit entry written
 * inside carries its id (`audit_log.run_id`), and what reacts to the
 * changes (a watcher's notification) can tell them apart from single edits.
 * nestjs-cls, as the tenant scope: a nested (`inherit`) context, so the
 * caller's own context is left as it was.
 */
export function inAuditRun<T>(runId: string, work: () => Promise<T>) {
  const cls = ClsServiceManager.getClsService();
  return cls.run({ ifNested: 'inherit' }, async () => {
    const atEnd: (() => Promise<void>)[] = [];
    cls.set(AUDIT_RUN, runId);
    cls.set(AT_END, atEnd);
    try {
      return await work();
    } finally {
      // What the run did is saved: a failure here must not fail it.
      for (const end of atEnd) {
        await end().catch((error: unknown) => {
          logger.error(`Run ${runId} could not end as it should`, error);
          reportError(error);
        });
      }
    }
  });
}

/**
 * Has the current run call `end` once its work is over, finished, cancelled
 * or failed: for what reacts to the whole run and not to each change. Not
 * durable: a process that dies meanwhile never calls it. A run saves in
 * transactions of its own, none around it.
 */
export function atAuditRunEnd(end: () => Promise<void>) {
  ClsServiceManager.getClsService()
    .get<(() => Promise<void>)[]>(AT_END)
    .push(end);
}

/** The id of the run the current work is part of, or undefined. */
export function currentAuditRun(): string | undefined {
  const cls = ClsServiceManager.getClsService();
  return cls.isActive()
    ? (cls.get(AUDIT_RUN) as string | undefined)
    : undefined;
}

/**
 * The ids of the records a run changed (the targets of its entries), as a
 * subquery: a record list's `?bulkRun=<id>`, the page a run's notification
 * opens. Row-level security keeps it to the tenant.
 */
export const auditRunTargets = (runId: string) =>
  new QueryBuilder()
    .select({ id: auditLog.targetId })
    .from(auditLog)
    .where(eq(auditLog.runId, runId));
