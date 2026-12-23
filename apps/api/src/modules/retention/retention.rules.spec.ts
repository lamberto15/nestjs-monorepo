import { Logger } from '@nestjs/common';
import { isNotNull, sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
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
