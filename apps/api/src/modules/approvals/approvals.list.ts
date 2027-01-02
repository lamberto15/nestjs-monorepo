import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { QueryBuilder, union, unionAll } from 'drizzle-orm/pg-core';
import { listQuery } from '../../core/http/list-query.js';
import { principalKey, type Principal } from '../../iam/auth/principal.js';
import { approvalSchema } from './approvals.schemas.js';
import {
  APPROVAL_STATUSES,
  approvalAssignments,
  approvalDelegations,
  approvalRequests,
} from './approvals.tables.js';

const r = approvalRequests;
const a = approvalAssignments;
const qb = new QueryBuilder();

/** An assignment row of the request being filtered on, where `condition` holds. */
const anAssignment = (condition: SQL | undefined) =>
  exists(
    qb
      .select({ one: sql`1` })
      .from(a)
      .where(and(eq(a.requestId, r.id), condition)),
  );

/**
 * Pending on this user now: an assignment of the current stage, theirs or
 * of someone they stand in for (an active delegation).
 */
export function assignedTo(userId: string): SQL {
  const d = approvalDelegations;
  const active = and(
    eq(d.toUserId, userId),
    lte(d.startsAt, sql`now()`),
    gt(d.endsAt, sql`now()`),
  );
  // Whose assignments this user decides now: their own, and those of
  // whoever delegated to them (an active delegation, for this subject or all).
  const standsInFor = qb
    .select({ id: d.fromUserId })
    .from(d)
    .where(and(active, or(isNull(d.subject), eq(d.subject, r.subject))));
  // The same people whatever the subject, which names no request: PostgreSQL
  // starts from their few assignments, not from every pending request. (A
  // `select` needs a FROM in the builder.)
  const people = unionAll(
    qb.select({ id: sql<string>`${userId}::uuid` }).from(sql`(select 1)`),
    qb.select({ id: d.fromUserId }).from(d).where(active),
  );
  return and(
    eq(r.status, 'pending'),
    anAssignment(
      and(
        eq(a.round, r.round),
        eq(a.stage, r.currentStage),
        eq(a.status, 'pending'),
        inArray(a.approverId, people),
        or(eq(a.approverId, userId), inArray(a.approverId, standsInFor)),
      ),
    ),
  )!;
}

/**
 * Decided by this user: a decision of theirs on any stage of any round,
 * their own assignment or one they stood in for (`decidedBy`). The
 * inbox's history.
 */
export function decidedBy(userId: string): SQL {
  return anAssignment(eq(a.decidedBy, userId));
}

/**
 * Requests the principal takes part in: made them, was assigned, decided one,
 * or may decide one now. Their ids, each part found by its own index: an
 * `or` of the same conditions is asked of every request of the tenant.
 */
export function participates(principal: Principal): SQL {
  const made = eq(r.requester, principalKey(principal));
  if (principal.kind !== 'user') return made;
  return inArray(
    r.id,
    union(
      requestsWhere(made),
      qb
        .select({ id: a.requestId })
        .from(a)
        .where(
          or(eq(a.approverId, principal.id), eq(a.decidedBy, principal.id)),
        ),
      requestsWhere(assignedTo(principal.id)),
    ),
  );
}

/** What waits on the user: requests to decide now, and their own sent back for changes. */
export function waitsOn(userId: string, requester: string): SQL {
  return inArray(
    r.id,
    union(
      requestsWhere(assignedTo(userId)),
      requestsWhere(
        and(eq(r.status, 'changes_requested'), eq(r.requester, requester)),
      ),
    ),
  );
}

/** The ids of the requests where `condition` holds. */
const requestsWhere = (condition: SQL | undefined) =>
  qb.select({ id: r.id }).from(r).where(condition);

/**
 * The inbox's filters, sorts and fields. `assignedToMe`, `requestedByMe`
 * and `decidedByMe` depend on the caller: the list is made per request with them bound
 * (`approvalList(principal)`); `APPROVAL_LIST` documents it.
 */
export function approvalList(principal: Principal | null) {
  const mine = (condition: (principal: Principal) => SQL) => ({
    eq: (value: unknown) => {
      const matches = principal ? condition(principal) : sql`false`;
      return value ? matches : sql`not (${matches})`;
    },
  });
  return listQuery(
    {
      assignedToMe: {
        column: r.id,
        type: 'boolean',
        ops: ['eq'],
        conditions: mine((p) =>
          p.kind === 'user' ? assignedTo(p.id) : sql`false`,
        ),
      },
      requestedByMe: {
        column: r.requester,
        type: 'boolean',
        ops: ['eq'],
        conditions: mine((p) => eq(r.requester, principalKey(p))),
      },
      decidedByMe: {
        column: r.id,
        type: 'boolean',
        ops: ['eq'],
        conditions: mine((p) =>
          p.kind === 'user' ? decidedBy(p.id) : sql`false`,
        ),
      },
      status: {
        column: r.status,
        type: 'enum',
        values: APPROVAL_STATUSES,
        ops: ['eq', 'in', 'notIn'],
      },
      subject: { column: r.subject, type: 'string', ops: ['eq', 'in'] },
      action: { column: r.action, type: 'string', ops: ['eq', 'in'] },
      recordId: { column: r.recordId, type: 'string', ops: ['eq'] },
      requester: { column: r.requester, type: 'string', ops: ['eq'] },
      dueAt: {
        column: r.dueAt,
        type: 'datetime',
        ops: ['lt', 'lte', 'gte', 'isNull'],
        sortable: true,
      },
      createdAt: {
        column: r.createdAt,
        type: 'datetime',
        ops: ['gt', 'gte', 'lt', 'lte', 'between'],
        sortable: true,
      },
      updatedAt: {
        column: r.updatedAt,
        type: 'datetime',
        ops: ['gt', 'gte', 'lt', 'lte', 'between'],
        sortable: true,
      },
    },
    { select: Object.keys(approvalSchema.shape) },
  );
}

/** For the docs of GET /approvals (the filters' parameters). */
export const APPROVAL_LIST = approvalList(null);
