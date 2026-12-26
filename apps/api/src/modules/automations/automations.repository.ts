import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import {
  and,
  count,
  desc,
  eq,
  gt,
  inArray,
  lt,
  ne,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Database } from '../../core/database/database.js';
import { changedRow } from '../../core/database/changed-row.js';
import type { ListQuery } from '../../core/http/list-query.js';
import {
  afterCursor,
  countPage,
  pageOrder,
} from '../../core/http/pagination.js';
import { outboxMessages } from '../../core/outbox/outbox-store.view.js';
import type { RecordRow, RecordTable } from '../records/record.js';
import {
  AUTOMATION_RULE_LIST,
  AUTOMATION_RUN_LIST,
} from './automations.lists.js';
import {
  type AutomationRule,
  automationRules,
  automationRuns,
} from './automations.tables.js';

type NewRule = typeof automationRules.$inferInsert;
type NewRun = typeof automationRuns.$inferInsert;

/** The automation rules' and runs' queries, in the caller's transaction and tenant. */
@Injectable()
export class AutomationsRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  /** A page of rules (one row more than the limit), and the total. */
  async page(query: ListQuery) {
    const where = AUTOMATION_RULE_LIST.where(query);
    return Promise.all([
      this.db
        .select()
        .from(automationRules)
        .where(and(where, afterCursor(automationRules.id, query)))
        .orderBy(...pageOrder(automationRules.id, query))
        .limit(query.limit + 1),
      countPage(this.db, automationRules, where, query),
    ]);
  }

  /** A rule, locked for the change when `lock`. */
  async findById(id: string, { lock = false } = {}) {
    const query = this.db
      .select()
      .from(automationRules)
      .where(eq(automationRules.id, id));
    const [rule] = await (lock ? query.for('update') : query);
    return rule;
  }

  /** A page of a rule's runs (one row more than the limit). */
  async runs(ruleId: string, query: ListQuery) {
    const where = and(
      eq(automationRuns.ruleId, ruleId),
      AUTOMATION_RUN_LIST.where(query),
    );
    return this.db
      .select()
      .from(automationRuns)
      .where(and(where, afterCursor(automationRuns.id, query)))
      .orderBy(...pageOrder(automationRuns.id, query))
      .limit(query.limit + 1);
  }

  async insert(values: NewRule) {
    const [row] = await this.db
      .insert(automationRules)
      .values(values)
      .returning();
    return row!;
  }

  async update(id: string, values: Partial<NewRule>) {
    return changedRow(
      await this.db
        .update(automationRules)
        .set(values)
        .where(eq(automationRules.id, id))
        .returning(),
    );
  }

  /** Disables the rule as it was read; undefined when it was disabled or changed since. */
  async disable({ id, version }: AutomationRule, disabledReason: string) {
    const [row] = await this.db
      .update(automationRules)
      .set({ status: 'disabled', disabledReason })
      .where(
        and(
          eq(automationRules.id, id),
          eq(automationRules.version, version),
          ne(automationRules.status, 'disabled'),
        ),
      )
      .returning();
    return row;
  }

  async delete(id: string) {
    changedRow(
      await this.db
        .delete(automationRules)
        .where(eq(automationRules.id, id))
        .returning({ id: automationRules.id }),
    );
  }

  /**
   * Holds the tenant's activations one at a time until the commit, so the
   * count of active rules a check reads stays true until the rule is
   * active. An advisory lock: Drizzle has no API for it.
   */
  async lockActivations(id: string) {
    await this.db
      .select({
        locked: sql`pg_advisory_xact_lock(hashtext('automation_rules:' || ${automationRules.tenantId}))`,
      })
      .from(automationRules)
      .where(eq(automationRules.id, id));
  }

  async countActive() {
    const [row] = await this.db
      .select({ active: count() })
      .from(automationRules)
      .where(eq(automationRules.status, 'active'));
    return row?.active ?? 0;
  }

  /** The active rules of a subject on a trigger, at most `limit`. */
  async activeRules(
    subject: string,
    trigger: NewRule['trigger'],
    limit: number,
  ) {
    return this.db
      .select({
        id: automationRules.id,
        version: automationRules.version,
        field: automationRules.field,
      })
      .from(automationRules)
      .where(
        and(
          eq(automationRules.subject, subject),
          eq(automationRules.status, 'active'),
          eq(automationRules.trigger, trigger),
        ),
      )
      .limit(limit);
  }

  /**
   * Rows of a record's table that `allowed` lets through, the most recently
   * changed first, at most `limit` (with `ids`: only those).
   */
  async records(
    table: RecordTable,
    allowed: SQL | undefined,
    { ids, limit }: { ids?: readonly string[]; limit: number },
  ) {
    return (await this.db
      .select()
      .from(table as unknown as PgTable)
      .where(and(allowed, ids ? inArray(table.id, [...ids]) : undefined))
      .orderBy(desc(table.updatedAt!), desc(table.id))
      .limit(limit)) as RecordRow[];
  }

  /** The runs a rule did (none that failed) since `since`, the newest first, at most `limit`. */
  async runsSince(ruleId: string, since: Date, limit: number) {
    return this.db
      .select({
        recordId: automationRuns.recordId,
        createdAt: automationRuns.createdAt,
      })
      .from(automationRuns)
      .where(this.doneSince(ruleId, since))
      .orderBy(desc(automationRuns.createdAt))
      .limit(limit);
  }

  /** How many runs a rule did (none that failed) since `since`. */
  async countRunsSince(ruleId: string, since: Date) {
    const [row] = await this.db
      .select({ runs: count() })
      .from(automationRuns)
      .where(this.doneSince(ruleId, since));
    return row?.runs ?? 0;
  }

  private doneSince(ruleId: string, since: Date) {
    return and(
      eq(automationRuns.ruleId, ruleId),
      eq(automationRuns.status, 'succeeded'),
      gt(automationRuns.createdAt, since),
    );
  }

  /** How many messages of this key the outbox holds: the runs that wait for their turn. */
  async countWaiting(key: string) {
    const [row] = await this.db
      .select({ waiting: count() })
      .from(outboxMessages)
      .where(eq(outboxMessages.key, key));
    return row?.waiting ?? 0;
  }

  async insertRun(values: NewRun) {
    await this.db.insert(automationRuns).values(values);
  }

  /** Deletes up to `limit` runs created before `before`; how many went. */
  async deleteRunsBefore(before: Date, limit: number) {
    const rows = await this.db
      .delete(automationRuns)
      .where(
        inArray(
          automationRuns.id,
          this.db
            .select({ id: automationRuns.id })
            .from(automationRuns)
            .where(lt(automationRuns.createdAt, before))
            .limit(limit),
        ),
      )
      .returning({ id: automationRuns.id });
    return rows.length;
  }
}
