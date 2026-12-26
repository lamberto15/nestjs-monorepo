import { Logger } from '@nestjs/common';
import {
  and,
  eq,
  isNotNull,
  not,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import {
  boolean,
  index,
  PgDialect,
  pgTable,
  QueryBuilder,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { type RetentionRule, RetentionRules } from './retention.rules.js';
import {
  previewRetentionSchema,
  setRetentionSchema,
} from './retention.schemas.js';

const things = pgTable(
  'things',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id'),
    email: text('email'),
    createdAt: timestamp('created_at'),
    closedAt: timestamp('closed_at'),
  },
  (t) => [
    index('things_age_idx').on(t.tenantId, t.createdAt),
    index('things_closed_idx')
      .on(t.tenantId, t.closedAt)
      .where(isNotNull(t.email)),
  ],
);

const rule = (over: Partial<RetentionRule> = {}): RetentionRule => ({
  name: 'thing',
  label: 'Things',
  subject: 'Thing',
  table: things,
  ageColumn: things.createdAt,
  action: 'purge',
  defaultDays: 90,
  ...over,
});

// RetentionRules finds its rules by discovery at startup; `load()` is the check.
const rules = () => new RetentionRules(undefined as never);

describe('RetentionRules', () => {
  it('keeps the declared rules by name', () => {
    const registry = rules();
    registry.load([rule(), rule({ name: 'other' })]);
    expect(registry.all().map((r) => r.name)).toEqual(['thing', 'other']);
    expect(registry.find('thing')?.subject).toBe('Thing');
    expect(registry.find('missing')).toBeUndefined();
  });

  it('warns of a rule whose age no index of every row gives', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockReturnValue();
    try {
      rules().load([rule()]);
      expect(warn).not.toHaveBeenCalled();
      // Its index leaves rows out.
      rules().load([rule({ ageColumn: things.closedAt })]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/"thing".*\(tenant_id, closed_at\)/),
      );
    } finally {
      warn.mockRestore();
    }
  });

  describe('an index of only some rows', () => {
    const jobs = (condition?: SQL, bin = false) =>
      pgTable(
        'jobs',
        {
          id: uuid('id').primaryKey(),
          tenantId: uuid('tenant_id'),
          status: text('status'),
          urgent: boolean('urgent'),
          email: text('email'),
          endedAt: timestamp('ended_at'),
          ...(bin && { deletedAt: timestamp('deleted_at') }),
        },
        (t) => [index('jobs_idx').on(t.tenantId, t.endedAt).where(condition!)],
      );
    const { id, status, urgent, email, endedAt } = jobs();
    const done = eq(status, 'DONE');
    // What a hold keeps: a subquery, with an `and` of its own.
    const notHeld = notExists(
      new QueryBuilder()
        .select({ id: things.id })
        .from(things)
        .where(and(eq(things.id, id), eq(things.email, 'DONE'))),
    );
    const warns = (
      condition: SQL,
      over: Partial<RetentionRule>,
      bin?: boolean,
    ) => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockReturnValue();
      try {
        const table = jobs(condition, bin);
        rules().load([
          rule({
            table: table as RetentionRule['table'],
            ageColumn: table.endedAt,
            ...over,
          }),
        ]);
        return warn.mock.calls.length > 0;
      } finally {
        warn.mockRestore();
      }
    };

    // As PostgreSQL 18 planned each, on a table of 200,000 rows.
    it.each<[string, SQL, Partial<RetentionRule>, boolean?]>([
      ['its where', sql`${status} = 'DONE'`, { where: done }],
      ['a part of its where', done, { where: and(eq(urgent, true), done) }],
      ['a part beside a subquery', done, { where: and(done, notHeld) }],
      [
        'a part beside an or',
        done,
        { where: and(or(eq(urgent, true), isNotNull(email)), done) },
      ],
      [
        'a part beside a text with a parenthesis',
        done,
        { where: and(eq(email, "it's :("), done) },
      ],
      ['rows with a date', isNotNull(endedAt), {}],
      [
        'rows not yet anonymised',
        isNotNull(email),
        {
          action: 'anonymise',
          anonymise: { set: { email: null }, pending: isNotNull(email) },
        },
      ],
      ['the live rows', sql`deleted_at is null`, {}, true],
      [
        'its where among the live rows',
        sql`${status} = 'DONE'
          AND deleted_at IS NULL`,
        { where: done },
        true,
      ],
    ])('serves the rule: %s', (_, condition, over, bin) => {
      expect(warns(condition, over, bin)).toBe(false);
    });

    it.each<[string, SQL, Partial<RetentionRule>, boolean?]>([
      ['another where', sql`${status} = 'OPEN'`, { where: done }],
      ['another where among the live rows', done, {}, true],
      ['fewer rows', and(done, eq(urgent, true))!, { where: done }],
      ['one side of an or', done, { where: or(done, eq(urgent, true)) }],
      [
        'one side of an or in an and',
        done,
        { where: and(notHeld, or(done, eq(urgent, true))) },
      ],
      [
        'what its subquery asks of another table',
        sql`email = 'DONE'`,
        { where: and(done, notHeld) },
      ],
      [
        'what a not refuses',
        done,
        { where: not(and(eq(urgent, true), done)!) },
      ],
    ])('does not serve the rule: %s', (_, condition, over, bin) => {
      expect(warns(condition, over, bin)).toBe(true);
    });

    it('leaves the values of the rule’s own condition as parameters', () => {
      warns(done, { where: done });
      expect(new PgDialect().sqlToQuery(done).params).toEqual(['DONE']);
    });
  });

  it('refuses two rules of one name', () => {
    expect(() => rules().load([rule(), rule()])).toThrow(/named "thing"/);
  });

  it('refuses an anonymising rule that says nothing about what it writes', () => {
    expect(() => rules().load([rule({ action: 'anonymise' })])).toThrow(
      /anonymise: \{ set, pending \}/,
    );
    rules().load([
      rule({
        action: 'anonymise',
        anonymise: { set: { email: null }, pending: sql`email is not null` },
      }),
    ]);
  });

  it('refuses a default below the rule’s own minimum', () => {
    expect(() =>
      rules().load([rule({ defaultDays: 10, minDays: 30 })]),
    ).toThrow(/below its minimum/);
  });

  it('refuses files in a column of another table', () => {
    const others = pgTable('others', { fileKey: text('file_key') });
    expect(() => rules().load([rule({ files: [others.fileKey] })])).toThrow(
      /column of another table/,
    );
    rules().load([rule({ files: [things.email] })]);
  });
});

describe('setRetentionSchema', () => {
  it('takes the switch, and days when sent', () => {
    expect(setRetentionSchema.parse({ enabled: true })).toEqual({
      enabled: true,
    });
    expect(setRetentionSchema.parse({ enabled: false, days: 30 })).toEqual({
      enabled: false,
      days: 30,
    });
  });

  it('refuses no switch, zero days and fractions', () => {
    expect(setRetentionSchema.safeParse({}).success).toBe(false);
    expect(
      setRetentionSchema.safeParse({ enabled: true, days: 0 }).success,
    ).toBe(false);
    expect(
      setRetentionSchema.safeParse({ enabled: true, days: 1.5 }).success,
    ).toBe(false);
  });
});

describe('previewRetentionSchema', () => {
  it('reads days from the query string, optionally', () => {
    expect(previewRetentionSchema.parse({})).toEqual({});
    expect(previewRetentionSchema.parse({ days: '45' })).toEqual({ days: 45 });
    expect(previewRetentionSchema.safeParse({ days: '0' }).success).toBe(false);
  });
});
