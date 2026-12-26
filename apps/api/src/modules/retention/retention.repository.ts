import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  count,
  eq,
  exists,
  getColumns,
  inArray,
  isNotNull,
  isNull,
  lt,
  not,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  alias,
  getTableConfig,
  type PgColumn,
  type PgTable,
  QueryBuilder,
} from 'drizzle-orm/pg-core';
import type { Database } from '../../core/database/database.js';
import { tenantTables } from '../../core/tenancy/tenant-tables.js';
import { notHeld } from '../../iam/holds/holds.tables.js';
import { organizationalUnits } from '../../iam/organization/organization.tables.js';
import type { RetentionRule } from './retention.rules.js';
import {
  retentionPolicies,
  retentionUnitPolicies,
} from './retention.tables.js';
import { changedRow } from '../../core/database/changed-row.js';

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

/** `table`'s own column: a key declared in its extra config names a copy of it. */
const columnOf = (table: PgTable, { name }: PgColumn) =>
  Object.values(getColumns(table)).find((column) => column.name === name)!;

/**
 * The conditions of a row a purge can't delete because another one needs it,
 * one per foreign key that refuses the delete: `restrict`, or a required
 * reference. An optional one is not among them: RecordPurges empties it first.
 *
 * shortcut: only keys to the row itself, follow the `cascade` ones too when a row that goes with a record is needed elsewhere
 */
const needs = (rule: RetentionRule): SQL[] =>
  tenantTables().flatMap(({ table }) =>
    getTableConfig(table).foreignKeys.flatMap((key) => {
      const { columns, foreignTable, foreignColumns } = key.reference();
      if (rule.action !== 'purge' || foreignTable !== rule.table) return [];
      // Named apart: a row may refer to another of its own table.
      const other = alias(table, 'needing');
      const refuses =
        key.onDelete === 'restrict' ||
        ((key.onDelete ?? 'no action') === 'no action' &&
          columns.every((column) => columnOf(other, column).notNull));
      if (!refuses) return [];
      return exists(
        new QueryBuilder()
          .select({ one: sql`1` })
          .from(other)
          .where(
            and(
              ...columns.map((column, i) =>
                eq(
                  columnOf(other, column),
                  columnOf(rule.table, foreignColumns[i]!),
                ),
              ),
            ),
          ),
      );
    }),
  );

/**
 * A rule's rows in the parts its table's indexes hold: the live ones, then
 * the recycle bin's (the records engine's indexes leave those out).
 */
const parts = ({ table: { deletedAt } }: RetentionRule) =>
  deletedAt ? [isNull(deletedAt), isNotNull(deletedAt)] : [undefined];

/** The rows a run may take: not under a legal hold, and needed by no other. */
const free = (rule: RetentionRule) =>
  and(
    notHeld(rule.subject, rule.table.id),
    ...needs(rule).map((need) => not(need)),
  );

/**
 * Retention's queries: the tenant's policies, per-unit overrides, and a rule's
 * due rows in the table it declares, in the caller's tenant and transaction
 * (`@InjectTransaction()`). A row under a legal hold (`notHeld`), or that
 * another row needs, is never taken.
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
    changedRow(
      await this.db
        .delete(retentionUnitPolicies)
        .where(
          and(
            eq(retentionUnitPolicies.rule, rule),
            eq(retentionUnitPolicies.unitId, unitId),
          ),
        )
        .returning({ id: retentionUnitPolicies.id }),
    );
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

  /**
   * The due rows of a rule, each counted once: those a run takes (`due`),
   * those a hold keeps (`held`) and those another row needs (`referenced`).
   */
  async countDue(
    rule: RetentionRule,
    cutoff: Date,
    scope?: RetentionUnitScope,
  ) {
    const table: PgTable = rule.table;
    const condition = due(rule, cutoff, scope);
    const unheld = notHeld(rule.subject, rule.table.id);
    const [taken, held, referenced] = await Promise.all(
      [
        free(rule),
        not(unheld),
        and(unheld, or(...needs(rule)) ?? sql`false`),
      ].map(async (which) => {
        const counts = await Promise.all(
          parts(rule).map((part) =>
            this.db
              .select({ count: count() })
              .from(table)
              .where(and(condition, which, part)),
          ),
        );
        return counts.reduce((sum, [row]) => sum + row!.count, 0);
      }),
    );
    return { due: taken!, held: held!, referenced: referenced! };
  }

  /**
   * The ids of up to `limit` due rows nothing keeps, locked (and checked) in
   * the same statement; rows another batch holds are skipped. By age, as the
   * rule's index gives them: by id, PostgreSQL may walk the whole table to
   * find the last few.
   */
  async lockDue(
    rule: RetentionRule,
    cutoff: Date,
    limit: number,
    scope?: RetentionUnitScope,
  ) {
    const id = rule.table.id;
    const ids: string[] = [];
    for (const part of parts(rule)) {
      const rows = await this.db
        .select({ id })
        .from(rule.table as PgTable)
        .where(and(due(rule, cutoff, scope), free(rule), part))
        .orderBy(asc(rule.ageColumn), asc(id))
        .limit(limit - ids.length)
        .for('update', { skipLocked: true });
      ids.push(...rows.map((row) => row.id as string));
      if (ids.length === limit) break;
    }
    return ids;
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
