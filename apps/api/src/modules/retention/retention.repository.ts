import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  count,
  eq,
  inArray,
  isNull,
  lt,
  not,
  notInArray,
  or,
  type SQL,
} from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Database } from '../../core/database/database.js';
import { notHeld } from '../../iam/holds/holds.tables.js';
import { organizationalUnits } from '../../iam/organization/organization.tables.js';
import type { RetentionRule } from './retention.rules.js';
import {
  retentionPolicies,
  retentionUnitPolicies,
} from './retention.tables.js';

export type RetentionUnitScope = {
  /** Only rows belonging to this unit (a unit override run). */
  unitId?: string;
  /** Units with their own overrides, excluded from the tenant-wide policy. */
  excludeUnitIds?: readonly string[];
};

/** The rows of a rule older than the cutoff, still pending, within `scope`. */
const due = (rule: RetentionRule, cutoff: Date, scope?: RetentionUnitScope) => {
  let unitFilter: SQL | undefined;
  if (rule.unitColumn) {
    if (scope?.unitId) {
      unitFilter = eq(rule.unitColumn, scope.unitId);
    } else if (scope?.excludeUnitIds && scope.excludeUnitIds.length > 0) {
      unitFilter = or(
        isNull(rule.unitColumn),
        notInArray(rule.unitColumn, [...scope.excludeUnitIds]),
      );
    }
  }
  return and(
    lt(rule.ageColumn, cutoff),
    rule.where,
    unitFilter,
    rule.action === 'anonymise' ? rule.anonymise!.pending : undefined,
  );
};

/**
 * Retention's queries: the tenant's policies, per-unit overrides, and a rule's
 * due rows in the table it declares, in the caller's tenant and transaction
 * (`@InjectTransaction()`). A row under a legal hold is never due
 * (`notHeld`).
 */
@Injectable()
export class RetentionRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  policies() {
    return this.db.select().from(retentionPolicies);
  }

  async findPolicy(rule: string) {
    const [policy] = await this.db
      .select()
      .from(retentionPolicies)
      .where(eq(retentionPolicies.rule, rule));
    return policy;
  }

  async savePolicy(rule: string, days: number, enabled: boolean) {
    await this.db
      .insert(retentionPolicies)
      .values({ rule, days, enabled })
      .onConflictDoUpdate({
        target: [retentionPolicies.tenantId, retentionPolicies.rule],
        set: { days, enabled },
      });
  }

  /** The names of the tenant's enabled rules. */
  async enabledRules() {
    const rows = await this.db
      .select({ rule: retentionPolicies.rule })
      .from(retentionPolicies)
      .where(eq(retentionPolicies.enabled, true));
    return rows.map((row) => row.rule);
  }

  async finish(rule: string, lastCount: number) {
    await this.db
      .update(retentionPolicies)
      .set({ lastRunAt: new Date(), lastCount })
      .where(eq(retentionPolicies.rule, rule));
  }

  unitPolicies(rule: string) {
    return this.db
      .select()
      .from(retentionUnitPolicies)
      .where(eq(retentionUnitPolicies.rule, rule))
      .orderBy(asc(retentionUnitPolicies.unitId));
  }

  async findUnitPolicy(rule: string, unitId: string) {
    const [policy] = await this.db
      .select()
      .from(retentionUnitPolicies)
      .where(
        and(
          eq(retentionUnitPolicies.rule, rule),
          eq(retentionUnitPolicies.unitId, unitId),
        ),
      );
    return policy;
  }

  async saveUnitPolicy(
    rule: string,
    unitId: string,
    days: number,
    enabled: boolean,
  ) {
    await this.db
      .insert(retentionUnitPolicies)
      .values({ rule, unitId, days, enabled })
      .onConflictDoUpdate({
        target: [
          retentionUnitPolicies.tenantId,
          retentionUnitPolicies.rule,
          retentionUnitPolicies.unitId,
        ],
        set: { days, enabled, updatedAt: new Date() },
      });
  }

  async deleteUnitPolicy(rule: string, unitId: string) {
    const deleted = await this.db
      .delete(retentionUnitPolicies)
      .where(
        and(
          eq(retentionUnitPolicies.rule, rule),
          eq(retentionUnitPolicies.unitId, unitId),
        ),
      )
      .returning({ id: retentionUnitPolicies.id });
    return deleted.length > 0;
  }

  /** All unit ids that have an override (enabled or disabled) for `rule`. */
  async overriddenUnitIds(rule: string) {
    const rows = await this.db
      .select({ unitId: retentionUnitPolicies.unitId })
      .from(retentionUnitPolicies)
      .where(eq(retentionUnitPolicies.rule, rule));
    return rows.map((row) => row.unitId);
  }

  /** All enabled per-unit policies in the current tenant. */
  enabledUnitRules() {
    return this.db
      .select({
        rule: retentionUnitPolicies.rule,
        unitId: retentionUnitPolicies.unitId,
      })
      .from(retentionUnitPolicies)
      .where(eq(retentionUnitPolicies.enabled, true));
  }

  async finishUnit(rule: string, unitId: string, lastCount: number) {
    await this.db
      .update(retentionUnitPolicies)
      .set({ lastRunAt: new Date(), lastCount })
      .where(
        and(
          eq(retentionUnitPolicies.rule, rule),
          eq(retentionUnitPolicies.unitId, unitId),
        ),
      );
  }

  async unitExists(unitId: string) {
    const [row] = await this.db
      .select({ id: organizationalUnits.id })
      .from(organizationalUnits)
      .where(eq(organizationalUnits.id, unitId));
    return Boolean(row);
  }

  /** The due rows of a rule: those a run takes (`due`) and those a hold keeps (`held`). */
  async countDue(
    rule: RetentionRule,
    cutoff: Date,
    scope?: RetentionUnitScope,
  ) {
    const table: PgTable = rule.table;
    const condition = due(rule, cutoff, scope);
    const [free, held] = await Promise.all(
      [
        notHeld(rule.subject, rule.table.id),
        not(notHeld(rule.subject, rule.table.id)),
      ].map((kept) =>
        this.db
          .select({ count: count() })
          .from(table)
          .where(and(condition, kept))
          .then((rows) => rows[0]?.count ?? 0),
      ),
    );
    return { due: free, held };
  }

  /**
   * The ids of up to `limit` due rows not held, locked (and checked for
   * holds) in the same statement; rows another batch holds are skipped.
   */
  async lockDue(
    rule: RetentionRule,
    cutoff: Date,
    limit: number,
    scope?: RetentionUnitScope,
  ) {
    const id = rule.table.id;
    const rows = await this.db
      .select({ id })
      .from(rule.table as PgTable)
      .where(and(due(rule, cutoff, scope), notHeld(rule.subject, id)))
      .orderBy(asc(id))
      .limit(limit)
      .for('update', { skipLocked: true });
    return rows.map((row) => row.id as string);
  }

  async deleteRows(rule: RetentionRule, ids: string[]) {
    await this.db
      .delete(rule.table as PgTable)
      .where(inArray(rule.table.id, ids));
  }

  /** The stored files' keys these rows name in the rule's `files` columns. */
  async fileKeys(rule: RetentionRule, ids: string[]) {
    return this.keysIn(rule, inArray(rule.table.id, ids));
  }

  /** Of `keys`, those a row of the rule's table still names. */
  async namedKeys(rule: RetentionRule, keys: string[]) {
    const named = await this.keysIn(
      rule,
      or(...rule.files!.map((column) => inArray(column, keys))),
    );
    return new Set(named.filter((key) => keys.includes(key)));
  }

  private async keysIn(rule: RetentionRule, where: SQL | undefined) {
    const files = rule.files ?? [];
    if (files.length === 0) return [];
    const rows = await this.db
      .select(Object.fromEntries(files.map((column, i) => [`f${i}`, column])))
      .from(rule.table as PgTable)
      .where(where);
    return [
      ...new Set(
        rows
          .flatMap((row) => Object.values(row))
          .filter((key): key is string => typeof key === 'string' && !!key),
      ),
    ];
  }

  async anonymiseRows(rule: RetentionRule, ids: string[]) {
    await this.db
      .update(rule.table as PgTable)
      .set(rule.anonymise!.set as never)
      .where(inArray(rule.table.id, ids));
  }
}
