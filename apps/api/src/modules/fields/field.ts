import {
  boolean,
  date,
  integer,
  jsonb,
  numeric,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { MAX_TEXT_LENGTH } from '../../core/http/body-limit.js';
import {
  compareDecimals,
  DECIMAL_PATTERN,
  toDecimal,
} from '../money/decimal.js';
import {
  decimalSchema,
  moneyResponseSchema,
  moneySchema,
} from '../money/money.schemas.js';

/**
 * A feature's fields, declared once (`<x>.record.ts`): each field knows its
 * column, its API schemas and its list filter, and the feature's table,
 * schemas, list, mapping, revisions, exports and PDF are derived from the
 * declaration (fields.ts, fields.list.ts). Adding a column is a line here and
 * `pnpm db:generate`; a change to how a type works reaches every feature.
 *
 * ```ts
 * fields: {
 *   title: field.string().searchable(),
 *   total: field.money(),
 *   dueOn: field.date().optional(),
 *   status: field.enum(['draft', 'sent', 'paid']).default('draft'),
 *   code: field.string().unique(),
 *   customerId: field.ref(() => customers).optional(),
 * }
 * ```
 *
 * No Nest in this file: drizzle-kit loads it through schema.ts.
 */

export type FieldKind =
  | 'string'
  | 'text'
  | 'int'
  | 'decimal'
  | 'money'
  | 'bool'
  | 'date'
  | 'datetime'
  | 'enum'
  | 'json'
  | 'ref'
  | 'user';

/** A referenced table: its tenant and id columns (`tenantReference`). */
export interface Referenced {
  tenantId: AnyPgColumn;
  id: AnyPgColumn;
}

/** Metadata for a non-record table that `field.ref()` can point at (title column for `?include=` / pickers). */
export interface ReferenceTarget {
  subject: string;
  table: Referenced & Record<string, AnyPgColumn>;
  title?: AnyPgColumn;
  /** True when every signed-in tenant member or API client may read rows of this table (matching `@Can.Anyone()`). */
  anyoneReads?: boolean;
}

/** The subjects of the tables `tableHolds()` was called for, by table: what a `ref` field's list entry says its values are ids of. */
const SUBJECTS = new WeakMap<object, string>();
const TARGETS = new Map<string, ReferenceTarget>();

/** Remembers that `table` holds the records of `subject` (the record module and referenceable non-record tables call it). */
export function tableHolds(
  table: object,
  subject: string,
  options?: { title?: AnyPgColumn; anyoneReads?: boolean },
) {
  SUBJECTS.set(table, subject);
  if (options) {
    TARGETS.set(subject, {
      subject,
      table: table as Referenced & Record<string, AnyPgColumn>,
      title: options.title,
      anyoneReads: options.anyoneReads,
    });
  }
}

/** Returns the registered non-record reference target for `subject`, if any. */
export const referenceTargetOf = (
  subject: string,
): ReferenceTarget | undefined => TARGETS.get(subject);

/**
 * The subject of a `ref` field's target: a record's table knows its own; a
 * hand-written table is named in `field.ref(() => notes, 'Note')`.
 */
export function referencedSubject(f: AnyField): string | undefined {
  const target = f.options.ref?.();
  return f.options.refSubject ?? (target && SUBJECTS.get(target));
}

/**
 * One field. `C` the column builder (before NOT NULL), `I` the input schema
 * and `O` the output one (both for a value present), `Opt` optional (null
 * allowed), `Def` has a default (the insert may leave it out), `RO` read-only
 * (set by the service, never by a body).
 */
export class Field<
  K extends FieldKind = FieldKind,
  C = unknown,
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
  Opt extends boolean = boolean,
  Def extends boolean = boolean,
  RO extends boolean = false,
> {
  constructor(
    readonly kind: K,
    /** The column, named from the field (`dueOn` → `due_on`); null for money (two columns). */
    readonly makeColumn: ((name: string) => C) | null,
    readonly input: I,
    readonly output: O,
    readonly options: {
      optional: Opt;
      hasDefault: Def;
      /** Set by the service, not the API: no create or update body takes it, the response shows it. */
      readOnly: RO;
      defaultValue?: unknown;
      unique?: boolean;
      /** Unique among the records with the same value of this other field (`unique({ within })`). */
      uniqueWithin?: string;
      searchable?: boolean;
      /** `?sort=` may order by it, with an index behind it (`sortable()`). */
      sortable?: boolean;
      /** Duplicates are looked up by it, with an index behind it (`matchable()`). */
      matchable?: boolean;
      values?: readonly string[];
      ref?: () => Referenced;
      /** The subject the referenced table holds, when it isn't a record's table. */
      refSubject?: string;
      /** What deleting the referenced record does (a `ref` field): record-relations.ts. */
      onDelete?: OnDelete;
      /** Inclusive lower bound (`field.int` / `field.decimal`). */
      min?: number | string;
      /** Inclusive upper bound (`field.int` / `field.decimal`); a `field.string`'s length. */
      max?: number | string;
      /** Maximum fractional digits (`field.decimal`). */
      maxDecimals?: number;
    },
  ) {}

  /** May be left empty: null in the column, `null` or absent in the body. */
  optional(): Field<K, C, I, O, true, Def, RO> {
    return new Field(this.kind, this.makeColumn, this.input, this.output, {
      ...this.options,
      optional: true,
    });
  }

  /** The value a row gets when the body leaves it out (also what lets a new column join a table with rows). */
  default(value: z.input<I>): Field<K, C, I, O, Opt, true, RO> {
    return new Field(this.kind, this.makeColumn, this.input, this.output, {
      ...this.options,
      hasDefault: true,
      defaultValue: value,
    });
  }

  /**
   * Unique per tenant (a unique index on the tenant and the column): a
   * duplicate is a 409. `within` names another field of the record: unique
   * among the records with the same value of it (a code unique within its
   * product: `unique({ within: 'productId' })`); records with none of it
   * are not compared: make `within` a required field when every record
   * must be checked.
   */
  unique(options: { within?: string } = {}): Field<K, C, I, O, Opt, Def, RO> {
    return new Field(this.kind, this.makeColumn, this.input, this.output, {
      ...this.options,
      unique: true,
      ...(options.within !== undefined && { uniqueWithin: options.within }),
    });
  }

  /** Part of the record's full-text search (the `search` capability). */
  searchable(): Field<K, C, I, O, Opt, Def, RO> {
    return new Field(this.kind, this.makeColumn, this.input, this.output, {
      ...this.options,
      searchable: true,
    });
  }

  /**
   * `?sort=` may order by it. The table gets an index on (tenant, column,
   * id) for a sorted page to seek (fieldExtras), so a sort is a deliberate
   * index, not a scan any reader can ask for. String, int, decimal, bool,
   * date, datetime and enum fields.
   */
  sortable(): Field<K, C, I, O, Opt, Def, RO> {
    if (!SORTABLE.includes(this.kind)) {
      throw new Error(
        `field.${this.kind}().sortable(): a ${this.kind} field doesn't sort (${SORTABLE.join(', ')} do).`,
      );
    }
    // A sorted page's cursor carries the last row's value: a longer one
    // could make a nextCursor that `?cursor=` refuses (core/http/pagination.ts).
    if (
      this.kind === 'string' &&
      Number(this.options.max) > MAX_SORTED_STRING
    ) {
      throw new Error(
        `field.string(${this.options.max}).sortable(): a sorted string is at most ${MAX_SORTED_STRING} characters, so its list's cursor stays within the limit.`,
      );
    }
    return new Field(this.kind, this.makeColumn, this.input, this.output, {
      ...this.options,
      sortable: true,
    });
  }

  /**
   * Duplicates are looked up by it (modules/merge, modules/data-quality). The
   * table keeps the text without case or outer spaces in a column of its own,
   * with an index on (tenant, that column, id): matchKey(), fields.ts. A
   * string field; without it a lookup reads every record of the tenant.
   */
  matchable(): Field<K, C, I, O, Opt, Def, RO> {
    if (
      this.kind !== 'string' ||
      Number(this.options.max) > MAX_MATCHED_STRING
    ) {
      throw new Error(
        `field.${this.kind}().matchable(): only a string field of at most ${MAX_MATCHED_STRING} characters has an index to match by.`,
      );
    }
    return new Field(this.kind, this.makeColumn, this.input, this.output, {
      ...this.options,
      matchable: true,
    });
  }

  /**
   * Set by the service, never by the API: left out of the create, update and
   * bulk-update bodies (and so of imports and templates), kept in the table and
   * the response. The service gives it its value (a new row needs one unless it is optional).
   */
  readOnly(): Field<K, C, I, O, Opt, Def, true> {
    return new Field(this.kind, this.makeColumn, this.input, this.output, {
      ...this.options,
      readOnly: true,
    });
  }

  /**
   * A reference's delete rule (record-relations.ts): `restrict`, the
   * default, refuses deleting a record live ones refer to; `keep` lets it go
   * to the recycle bin with the references kept (optional fields only).
   */
  onDelete(rule: OnDelete): Field<K, C, I, O, Opt, Def, RO> {
    return new Field(this.kind, this.makeColumn, this.input, this.output, {
      ...this.options,
      onDelete: rule,
    });
  }
}

/** The longest `field.string()` that may sort: three in a cursor fit `?cursor=` (fields.spec.ts). */
export const MAX_SORTED_STRING = 200;

/** The longest `field.string()` that may match: at four bytes a character it fits an index entry (2,704 bytes). */
const MAX_MATCHED_STRING = 500;

/** The kinds `sortable()` takes: one column with an order people read. */
const SORTABLE: readonly FieldKind[] = [
  'string',
  'int',
  'decimal',
  'bool',
  'date',
  'datetime',
  'enum',
];

/** What deleting a referenced record does to the records referring to it. */
export type OnDelete = 'restrict' | 'keep';

/** Any field, whatever its types. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyField = Field<
  FieldKind,
  any,
  z.ZodType,
  z.ZodType,
  boolean,
  boolean,
  boolean
>;
/** A record's fields, by name (camelCase: the column is snake_case). */
export type Fields = Record<string, AnyField>;

const plain = <
  K extends FieldKind,
  C,
  I extends z.ZodType,
  O extends z.ZodType,
>(
  kind: K,
  makeColumn: (name: string) => C,
  input: I,
  output: O,
  extra: Omit<
    Partial<AnyField['options']>,
    'optional' | 'hasDefault' | 'readOnly'
  > = {},
) =>
  new Field<K, C, I, O, false, false, false>(kind, makeColumn, input, output, {
    optional: false,
    hasDefault: false,
    readOnly: false,
    ...extra,
  });

/** A person's key, as an owner's (`user:<uuid>`): what a `user` field holds. */
export const USER_KEY =
  /^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `dueOn` → `due_on`: a field's column name. */
export const columnName = (name: string) =>
  name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/**
 * A text field's `max`, refused over MAX_TEXT_LENGTH (core/http/body-limit.ts):
 * a longer one would pass its schema's `maxLength` and still be a 413.
 */
function textMax(kind: string, max: number) {
  if (!Number.isInteger(max) || max < 1 || max > MAX_TEXT_LENGTH) {
    throw new Error(
      `field.${kind}(${max}): the max is a whole number of characters, 1 to ${MAX_TEXT_LENGTH} (the request body limit leaves no more: core/http/body-limit.ts).`,
    );
  }
  return max;
}

/** What an int field's column (PostgreSQL `integer`) holds. */
const INT4 = { min: -2_147_483_648, max: 2_147_483_647 };

/** A calendar day that PostgreSQL's `date` holds: ISO 8601 has a year 0, it has none. */
export const daySchema = z.iso
  .date()
  .refine((day) => day >= '0001', 'Must be a day from the year 1 on.');

/** The field types. Each one's column, input and output, in one place. */
export const field = {
  /** Short text, trimmed, 1 to `max` characters (200; at most MAX_TEXT_LENGTH). */
  string: (max = 200) =>
    plain(
      'string',
      (name) => text(columnName(name)),
      z.string().trim().min(1).max(textMax('string', max)),
      z.string(),
      { max },
    ),
  /** Long text, up to `max` characters (10 000; at most MAX_TEXT_LENGTH, 30 000). */
  text: (max = 10_000) =>
    plain(
      'text',
      (name) => text(columnName(name)),
      z.string().max(textMax('text', max)),
      z.string(),
    ),
  /**
   * A whole number, between `min` and `max` inclusive: by default the
   * column's (`integer`) whole range, so a larger value's 400 names the
   * field, as the database's own refusal does not.
   */
  int: ({
    min = INT4.min,
    max = INT4.max,
  }: { min?: number; max?: number } = {}) => {
    for (const [name, bound] of Object.entries({ min, max })) {
      if (!Number.isInteger(bound) || bound < INT4.min || bound > INT4.max) {
        throw new Error(
          `field.int({ ${name}: ${bound} }): must be a whole number the integer column holds (${INT4.min} to ${INT4.max}).`,
        );
      }
    }
    if (min > max) {
      throw new Error(`field.int({ min: ${min}, max: ${max} }): min > max.`);
    }
    return plain(
      'int',
      (name) => integer(columnName(name)),
      z.number().int().min(min).max(max),
      z.number().int(),
      { min, max },
    );
  },
  /**
   * An exact decimal (rates, quantities), a string end to end: never money
   * (modules/money/README.md). Optional inclusive `min` and `max` (decimal
   * strings) and `maxDecimals`, the fraction's digits at most.
   */
  decimal: ({
    min,
    max,
    maxDecimals,
  }: { min?: string; max?: string; maxDecimals?: number } = {}) => {
    if (min !== undefined) toDecimal(min);
    if (max !== undefined) toDecimal(max);
    if (
      min !== undefined &&
      max !== undefined &&
      compareDecimals(min, max) > 0
    ) {
      throw new Error(
        `field.decimal({ min: "${min}", max: "${max}" }): min > max.`,
      );
    }
    if (
      maxDecimals !== undefined &&
      (!Number.isInteger(maxDecimals) || maxDecimals < 0)
    ) {
      throw new Error(
        `field.decimal({ maxDecimals: ${maxDecimals} }): must be an integer >= 0.`,
      );
    }
    // Zod runs every check even after the pattern failed: each refinement
    // leaves a non-decimal to the pattern's message instead of throwing.
    const decimal = (value: string) => DECIMAL_PATTERN.test(value);
    let input: z.ZodType<string> = decimalSchema;
    if (min !== undefined) {
      input = input.refine(
        (value) => !decimal(value) || compareDecimals(value, min) >= 0,
        `Must be at least ${min}.`,
      );
    }
    if (max !== undefined) {
      input = input.refine(
        (value) => !decimal(value) || compareDecimals(value, max) <= 0,
        `Must be at most ${max}.`,
      );
    }
    if (maxDecimals !== undefined) {
      input = input.refine(
        (value) => !decimal(value) || toDecimal(value).scale <= maxDecimals,
        `At most ${maxDecimals} decimal place(s).`,
      );
    }
    // OpenAPI has no bounds for a string: the description gives them.
    const bounds = [
      min !== undefined && `at least ${min}`,
      max !== undefined && `at most ${max}`,
      maxDecimals !== undefined && `at most ${maxDecimals} decimal place(s)`,
    ].filter(Boolean);
    if (bounds.length > 0) {
      input = input.meta({
        description: `A decimal string, ${bounds.join(', ')}.`,
      });
    }
    return plain(
      'decimal',
      (name) => numeric(columnName(name)),
      input,
      z.string(),
      {
        ...(min !== undefined && { min }),
        ...(max !== undefined && { max }),
        ...(maxDecimals !== undefined && { maxDecimals }),
      },
    );
  },
  /** An amount: minor units and its currency in two columns, `{ amount, currency }` in the API. */
  money: () =>
    new Field<
      'money',
      never,
      typeof moneySchema,
      typeof moneyResponseSchema,
      false,
      false,
      false
    >('money', null, moneySchema, moneyResponseSchema, {
      optional: false,
      hasDefault: false,
      readOnly: false,
    }),
  /** Yes or no; false unless sent. */
  bool: () =>
    new Field(
      'bool',
      (name: string) => boolean(columnName(name)),
      z.boolean(),
      z.boolean(),
      {
        optional: false as const,
        hasDefault: true as const,
        readOnly: false as const,
        defaultValue: false,
      },
    ),
  /** A calendar day, `2026-01-31`, no time zone. */
  date: () =>
    plain(
      'date',
      (name) => date(columnName(name), { mode: 'string' }),
      daySchema,
      z.iso.date(),
    ),
  /** A point in time (timestamptz to the millisecond, as `at()`; UTC in the API). */
  datetime: () =>
    plain(
      'datetime',
      (name) =>
        timestamp(columnName(name), {
          withTimezone: true,
          mode: 'date',
          precision: 3,
        }),
      z.iso.datetime(),
      z.iso.datetime(),
    ),
  /** One of a fixed list of values. */
  enum: <const V extends readonly [string, ...string[]]>(values: V) =>
    plain(
      'enum',
      (name) => text(columnName(name)).$type<V[number]>(),
      z.enum(values),
      z.enum(values),
      { values },
    ),
  /** A JSON value: a generic object by default, or typed and validated by `schema`. */
  json: <S extends z.ZodType = z.ZodRecord<z.ZodString, z.ZodUnknown>>(
    schema?: S,
  ) => {
    const resolved = (schema ?? z.record(z.string(), z.unknown())) as S;
    return plain(
      'json',
      (name) => jsonb(columnName(name)).$type<z.output<S>>(),
      resolved,
      resolved,
    );
  },
  /**
   * A record of another feature, in the same tenant (a composite key: never
   * another tenant's). Its list entry says the values are ids of that
   * record's subject; `subject` names it when the target is a hand-written
   * table, not a record's (`field.ref(() => notes, 'Note')`).
   */
  /**
   * A member of the tenant (an assignee), held as the owner is, by
   * their key (`user:<id>`). A write takes an active member only (422
   * `person_not_found`); lists name them and filter by them (`ref:
   * 'principal'`), exports write their name, imports take their email,
   * name or key. No database key: users are not the tenant's rows, and a
   * member who leaves stays named on the records they held.
   */
  user: () =>
    plain(
      'user',
      (name) => text(columnName(name)),
      z
        .string()
        .regex(USER_KEY, 'A member: `user:<id>`.')
        .meta({ example: 'user:0190a6a0-7c1e-7000-8000-00000000abcd' }),
      z.string(),
    ),
  ref: (target: () => Referenced, subject?: string) =>
    plain('ref', (name) => uuid(columnName(name)), z.uuid(), z.uuid(), {
      ref: target,
      ...(subject && { refSubject: subject }),
    }),
};
