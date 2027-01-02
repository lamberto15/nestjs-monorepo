import { eq, ilike, or, sql, type SQLWrapper } from 'drizzle-orm';
import { QueryBuilder } from 'drizzle-orm/pg-core';
import { escapeLike, listQuery } from '../../core/http/list-query.js';
import { apiClients, memberships, users } from '../auth/auth.tables.js';
import { auditLog } from '../audit/audit.tables.js';
import { SIGN_IN_ACTIONS } from '../audit/sign-in-actions.js';

/**
 * Entries whose actor matches a LIKE pattern: the label the entry stored
 * (an address, `admin as user`, a client's name, `System: …`), or the
 * current name or address of the member, or the name of the API client, it
 * names. A member counts only through a membership in the entry's tenant, a
 * client only of that tenant: the entries are the caller's tenant's (row-level
 * security), so another tenant's people never match.
 *
 * Who matches is read once (`in`, which refers to no entry), then the log:
 * an `exists` under the `or` is asked again for every entry.
 */
const actorMatches = (pattern: string) =>
  or(
    ilike(auditLog.actorLabel, pattern),
    actorIn(
      new QueryBuilder()
        .select({
          tenantId: memberships.tenantId,
          actor: sql`'user:' || ${users.id}::text`,
        })
        .from(users)
        .innerJoin(memberships, eq(memberships.userId, users.id))
        .where(or(ilike(users.name, pattern), ilike(users.email, pattern))),
    ),
    actorIn(
      new QueryBuilder()
        .select({
          tenantId: apiClients.tenantId,
          actor: sql`'client:' || ${apiClients.id}::text`,
        })
        .from(apiClients)
        .where(ilike(apiClients.name, pattern)),
    ),
  )!;

/** The entry's tenant and actor are a row of `actors`. `sql`: Drizzle's inArray() takes one column. */
const actorIn = (actors: SQLWrapper) =>
  sql`(${auditLog.tenantId}, ${auditLog.actor}) in ${actors}`;

/** What GET /v1/access/audit can be filtered, sorted and narrowed by. */
export const AUDIT_LIST = listQuery(
  {
    action: {
      column: auditLog.action,
      type: 'string',
      ops: ['eq', 'in', 'notIn', 'startsWith'],
      sortable: true,
    },
    actor: {
      column: auditLog.actor,
      type: 'string',
      ops: ['eq', 'in'],
      ref: 'principal',
    },
    // Who acted, by name or address rather than key: `?actorLabel.contains=ada`.
    actorLabel: {
      column: auditLog.actorLabel,
      type: 'string',
      ops: ['eq', 'contains', 'startsWith'],
      conditions: {
        eq: (value) => actorMatches(escapeLike(value as string)),
        contains: (value) => actorMatches(`%${escapeLike(value as string)}%`),
        startsWith: (value) => actorMatches(`${escapeLike(value as string)}%`),
      },
    },
    targetType: {
      column: auditLog.targetType,
      type: 'string',
      ops: ['eq', 'in', 'isNull'],
    },
    targetId: { column: auditLog.targetId, type: 'string', ops: ['eq'] },
    // A bulk run's entries (`runId=<id>`), or none of any run (`runId.isNull=true`).
    runId: { column: auditLog.runId, type: 'uuid', ops: ['eq', 'isNull'] },
    at: {
      column: auditLog.at,
      type: 'datetime',
      ops: ['gt', 'gte', 'lt', 'lte', 'between'],
      sortable: true,
    },
  },
  {
    select: [
      'id',
      'tenantId',
      'at',
      'actor',
      'actorLabel',
      'actorName',
      'action',
      'targetType',
      'targetId',
      'details',
      'ip',
      'runId',
    ],
  },
);

const signInMethod = sql<string>`${auditLog.details}->>'method'`;
const signInResult = sql<string>`case when ${auditLog.action} = ${SIGN_IN_ACTIONS.succeeded} then 'success' else 'failure' end`;

/**
 * What GET /v1/access/sign-ins can be filtered, sorted and narrowed by: the
 * sign-ins of this tenant's members (successes and wrong passwords), by
 * user, method and result. Rows of the audit log that `signInEntries` (the
 * partial indexes' predicate) selects; row-level security keeps them to the
 * tenant.
 */
export const SIGN_IN_LIST = listQuery(
  {
    user: {
      column: auditLog.actor,
      type: 'string',
      ops: ['eq', 'in'],
      ref: 'principal',
    },
    method: {
      column: signInMethod,
      type: 'string',
      ops: ['eq', 'in', 'startsWith'],
    },
    result: {
      column: signInResult,
      type: 'enum',
      values: ['success', 'failure'],
      ops: ['eq'],
      conditions: {
        eq: (value) =>
          eq(
            auditLog.action,
            value === 'success'
              ? SIGN_IN_ACTIONS.succeeded
              : SIGN_IN_ACTIONS.failed,
          ),
      },
    },
    ip: { column: auditLog.ip, type: 'string', ops: ['eq'] },
    at: {
      column: auditLog.at,
      type: 'datetime',
      ops: ['gt', 'gte', 'lt', 'lte', 'between'],
      sortable: true,
    },
  },
  {
    select: [
      'id',
      'at',
      'user',
      'userLabel',
      'userName',
      'result',
      'method',
      'via',
      'userAgent',
      'ip',
    ],
  },
);
