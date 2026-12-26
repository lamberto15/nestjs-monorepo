import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { getColumnTable, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  getTableConfig,
  PgDialect,
  type PgTable,
} from 'drizzle-orm/pg-core';

/**
 * How long a kind of record is kept, declared by the module that owns it in
 * its own imports (`RetentionModule.forFeature()`):
 *
 * ```ts
 * RetentionModule.forFeature({
 *   name: 'note',
 *   label: 'Notes',
 *   subject: 'Note',
 *   table: notes,
 *   ageColumn: notes.createdAt,
 *   action: 'purge',
 *   defaultDays: 730,
 *   minDays: 30,
 * })
 * ```
 *
 * A rule does nothing until a tenant turns it on (`PUT /v1/retention/rules/{name}`,
 * `Access.manageRetention`); the tenant may then choose its days, not below
 * `minDays`. Records under a legal hold are never touched.
 */
export interface RetentionRule {
  /** Unique; the route's key: `note`. */
  readonly name: string;
  /** Shown to the administrator: `Notes`. */
  readonly label: string;
  /** The records' permission subject, what a legal hold names: `Note`. */
  readonly subject: string;
  /** The tenant table (it needs an `id`; `deletedAt`: it has a recycle bin). */
  readonly table: PgTable & { id: AnyPgColumn; deletedAt?: AnyPgColumn };
  /** How old a record is: the column that dates it. An index on (tenant_id, it) gives the due rows. */
  readonly ageColumn: AnyPgColumn;
  /**
   * `purge` deletes the rows (and what refers to them: `@RecordPurge()`);
   * `anonymise` keeps the rows and overwrites what identifies a person.
   */
  readonly action: 'purge' | 'anonymise';
  /** The days a tenant starts from when it turns the rule on. */
  readonly defaultDays: number;
  /** The shortest a tenant may set (default 1). */
  readonly minDays?: number;
  /** Only these rows are ever due (a closed record, say). */
  readonly where?: SQL;
  /**
   * `anonymise` only: the values written (`{ email: null }`) and the
   * condition of a row not yet written (`isNotNull(table.email)`), so a row
   * is anonymised once.
   */
  readonly anonymise?: {
    readonly set: Record<string, unknown>;
    readonly pending: SQL;
  };
  /**
   * Text columns of `table` holding the key of a stored file (modules/storage).
   * A file goes when no row of the table names it any more: purged, or
   * anonymised by a `set` that empties the column. Deleted after the batch
   * commits (`RETENTION_EVENTS.filesReleased`).
   */
  readonly files?: readonly AnyPgColumn[];
  /**
   * Optional column of `table` referencing `organizational_units.id` (`unitId`
   * / `groupId`). When set, administrators may configure per-unit retention
   * overrides (`PUT /v1/retention/rules/{name}/units/{unitId}`) that take
   * precedence over the tenant-wide rule for rows in that unit.
   */
  readonly unitColumn?: AnyPgColumn;
}

/**
 * One rule, as `RetentionModule.forFeature()` provides it in the declaring
 * module; RetentionRules discovers every one. Serialized as its name: Nest
 * hashes a dynamic module's providers, and a rule holds tables.
 */
export class RetentionRegistration {
  constructor(readonly rule: RetentionRule) {}

  toJSON() {
    return `retention#${this.rule.name}`;
  }
}

const dialect = new PgDialect();

/** What `text` joins with `and`, itself when with `or`; what is in parentheses or quotes joins nothing. */
function joined(text: string): string[] {
  const parts = [''];
  let depth = 0;
  /** Whether the parenthesis it starts with closes at its end. */
  let enclosed = text.startsWith('(');
  for (const [token] of text.matchAll(/'[^']*'| and | or |[^]/g)) {
    if (token === '(') depth++;
    else if (token === ')') depth--;
    else if (depth === 0) {
      enclosed = false;
      if (token === ' or ') return [text];
      if (token === ' and ') {
        parts.push('');
        continue;
      }
    }
    parts[parts.length - 1] += token;
  }
  if (enclosed) return joined(text.slice(1, -1).trim());
  return parts.length > 1
    ? parts.flatMap((part) => joined(part.trim()))
    : parts;
}

/**
 * The terms `condition` joins with `and`, as SQL text with their values, bare
 * column names, lower case and single spaces: an index and a rule may each
 * write one their own way. One joined in another way (`or`, `not (…)`, a
 * subquery) stays whole.
 */
const terms = (condition: SQL) =>
  // In a `sql` of its own: inlineParams() marks what it is called on.
  joined(
    dialect
      .sqlToQuery(sql`${condition}`.inlineParams())
      .sql.toLowerCase()
      .replace(/"\w+"\.|"/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  );

/** What a run asks of a row beside its age: that it has one, that it is live (it reads a recycle bin apart), and the rule's own conditions. */
const asked = ({ table, ageColumn, where, anonymise }: RetentionRule) =>
  [
    isNotNull(ageColumn),
    table.deletedAt && isNull(table.deletedAt),
    where,
    anonymise?.pending,
  ].flatMap((condition) => (condition ? terms(condition) : []));

/** Whether an index gives a tenant's rows by age: every row, or only such as the rule asks for, when PostgreSQL uses it too. */
const readByAge = (rule: RetentionRule) =>
  getTableConfig(rule.table).indexes.some(({ config: { columns, where } }) => {
    const [tenant, age] = columns.map((c) => ('name' in c ? c.name : ''));
    return (
      tenant === 'tenant_id' &&
      age === rule.ageColumn.name &&
      (!where || terms(where).every((term) => asked(rule).includes(term)))
    );
  });

/** The declared rules, found at startup and refused when inconsistent. */
@Injectable()
export class RetentionRules implements OnModuleInit {
  private readonly logger = new Logger('Retention');
  private readonly rules = new Map<string, RetentionRule>();

  constructor(private readonly discovery: DiscoveryService) {}

  onModuleInit() {
    this.load(
      this.discovery
        .getProviders()
        .flatMap((wrapper) =>
          wrapper.instance instanceof RetentionRegistration
            ? [wrapper.instance.rule]
            : [],
        ),
    );
  }

  load(rules: readonly RetentionRule[]) {
    for (const rule of new Set(rules)) {
      if (this.rules.has(rule.name)) {
        throw new Error(`Two retention rules are named "${rule.name}".`);
      }
      if (rule.action === 'anonymise' && !rule.anonymise) {
        throw new Error(
          `The retention rule "${rule.name}" anonymises: declare what it writes (anonymise: { set, pending }).`,
        );
      }
      if (rule.files?.some((column) => getColumnTable(column) !== rule.table)) {
        throw new Error(
          `The retention rule "${rule.name}" names files in a column of another table.`,
        );
      }
      if (rule.unitColumn && getColumnTable(rule.unitColumn) !== rule.table) {
        throw new Error(
          `The retention rule "${rule.name}" names a unitColumn of another table.`,
        );
      }
      if (rule.defaultDays < (rule.minDays ?? 1)) {
        throw new Error(
          `The retention rule "${rule.name}" starts below its minimum.`,
        );
      }
      if (!readByAge(rule)) {
        this.logger.warn(
          `The retention rule "${rule.name}" reads its whole table for every batch: give it an index on (tenant_id, ${rule.ageColumn.name}), modules/retention/README.md, "Declaring a rule".`,
        );
      }
      this.rules.set(rule.name, rule);
    }
  }

  all() {
    return [...this.rules.values()];
  }

  find(name: string) {
    return this.rules.get(name);
  }
}
