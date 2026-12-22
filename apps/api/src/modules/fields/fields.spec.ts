import { randomUUID } from 'node:crypto';
import { getTableConfig, PgDialect, text } from 'drizzle-orm/pg-core';
import { tenantTable } from '../../core/tenancy/tenant-tables.js';
import { uuidPk } from '../../core/database/columns.js';
import { z } from 'zod';
import {
  JSON_BODY_LIMIT,
  MAX_TEXT_LENGTH,
} from '../../core/http/body-limit.js';
import { listQuery } from '../../core/http/list-query.js';
import { encodeCursor } from '../../core/http/list-sort.js';
import { field, MAX_SORTED_STRING, tableHolds } from './field.js';
import {
  fieldColumns,
  fieldExtras,
  fieldSamples,
  fieldSchemas,
  fieldValues,
  fieldView,
  matchKey,
  writableFields,
} from './fields.js';
import { fieldList } from './fields.list.js';

// A record's table is registered with its subject: a reference to it lists as ids of Customer.
const customers = tenantTable(
  'test_customers',
  { id: uuidPk(), name: text('name').notNull() },
  undefined,
  { referenced: true },
);
tableHolds(customers, 'Customer');
// A hand-written table is named by the field.
const places = tenantTable('test_places', { id: uuidPk() }, undefined, {
  referenced: true,
});

const FIELDS = {
  title: field.string().searchable().sortable(),
  notes: field.text().optional(),
  quantity: field.int(),
  total: field.money(),
  discount: field.money().optional(),
  paid: field.bool(),
  dueOn: field.date().optional(),
  sentAt: field.datetime().optional(),
  status: field.enum(['draft', 'sent', 'paid']).default('draft'),
  code: field.string().unique(),
  customerId: field.ref(() => customers).optional(),
};

const invoices = tenantTable(
  'test_invoices',
  {
    id: uuidPk(),
    ownerId: text('owner_id').notNull(),
    ...fieldColumns(FIELDS),
  },
  (table) => fieldExtras('test_invoices', table, FIELDS),
);

/** Fields declared once (field.ts): the table, schemas and mapping derived from them. */
describe('fields', () => {
  it('makes the columns: names, NOT NULL, defaults, money as two', () => {
    const config = getTableConfig(invoices);
    const columns = Object.fromEntries(config.columns.map((c) => [c.name, c]));
    expect(Object.keys(columns)).toEqual(
      expect.arrayContaining([
        'title',
        'notes',
        'quantity',
        'total_minor',
        'total_currency',
        'discount_minor',
        'paid',
        'due_on',
        'sent_at',
        'status',
        'code',
        'customer_id',
      ]),
    );
    expect(columns.title!.notNull).toBe(true);
    expect(columns.notes!.notNull).toBe(false);
    expect(columns.total_minor!.notNull).toBe(true);
    expect(columns.discount_minor!.notNull).toBe(false);
    expect(columns.paid!.default).toBe(false);
    expect(columns.status!.default).toBe('draft');
  });

  it("makes a unique field's per-tenant index and a reference's key within the tenant", () => {
    const config = getTableConfig(invoices);
    expect(config.indexes.map((i) => i.config.name)).toEqual(
      expect.arrayContaining([
        'test_invoices_code_idx',
        'test_invoices_customer_id_idx',
      ]),
    );
    expect(config.foreignKeys.map((k) => k.getName())).toContain(
      'test_invoices_customer_id_fk',
    );
    // A related list's range: the tenant, the reference, newest first.
    const reference = config.indexes.find(
      (i) => i.config.name === 'test_invoices_customer_id_idx',
    )!;
    expect(
      reference.config.columns.map((c) => (c as { name: string }).name),
    ).toEqual(['tenant_id', 'customer_id', 'id']);
    expect(reference.config.where).toBeUndefined();
  });

  it("makes a sortable field's index, leading with the tenant, then the column and the id; none for the others", () => {
    const names = getTableConfig(invoices).indexes.map((i) => i.config.name);
    const sort = getTableConfig(invoices).indexes.find(
      (i) => i.config.name === 'test_invoices_title_sort_idx',
    )!;
    expect(
      sort.config.columns.map((c) => (c as { name: string }).name),
    ).toEqual(['tenant_id', 'title', 'id']);
    expect(names.filter((name) => name?.endsWith('_sort_idx'))).toEqual([
      'test_invoices_title_sort_idx',
    ]);
  });

  it("pages past a sorted string at its longest: three in a cursor fit what ?cursor= takes; a longer one doesn't sort", () => {
    expect(() => field.string(MAX_SORTED_STRING + 1).sortable()).toThrow(
      /at most 200 characters/,
    );
    const sorted = {
      a: field.string().sortable(),
      b: field.string().sortable(),
      c: field.string().sortable(),
    };
    const t = tenantTable('test_sorted', {
      id: uuidPk(),
      ...fieldColumns(sorted),
    });
    const list = listQuery(fieldList(sorted, t as never));
    const { sort } = list.parse({ sort: 'a,b,c' });
    // JSON escapes a control character at six bytes: the worst case.
    const worst = '\u0001'.repeat(MAX_SORTED_STRING);
    const cursor = encodeCursor(sort!, {
      id: randomUUID(),
      a: worst,
      b: worst,
      c: worst,
    });
    expect(list.schema.safeParse({ sort: 'a,b,c', cursor }).success).toBe(true);
  });

  it('refuses sortable() on a kind that does not sort', () => {
    expect(() => field.text().sortable()).toThrow(/text field doesn't sort/);
    expect(() => field.money().sortable()).toThrow(/money field/);
    expect(() => field.ref(() => customers).sortable()).toThrow(/ref field/);
  });

  it('keeps a matchable text without case or outer spaces in a column of its own, with its index, and shows it in no view', () => {
    const fields = {
      title: field.string().matchable(),
      nickName: field.string(),
    };
    const table = tenantTable(
      'test_matched',
      { id: uuidPk(), ...fieldColumns(fields) },
      (t) => fieldExtras('test_matched', t, fields),
    );
    const { indexes } = getTableConfig(table);
    expect(
      indexes.map((i) => [
        i.config.name,
        i.config.columns.map((c) => (c as { name: string }).name),
      ]),
    ).toEqual([
      ['test_matched_title_match_idx', ['tenant_id', 'title_match_key', 'id']],
    ]);
    // A query compares by that column; by the same expression without one.
    const sqlOf = (name: string) =>
      new PgDialect().sqlToQuery(matchKey(table as never, name)).sql;
    expect(sqlOf('title')).toBe('"test_matched"."title_match_key"');
    expect(sqlOf('nickName')).toBe('lower(trim("test_matched"."nick_name"))');
    // It would tell the title to who may not read it.
    expect(
      fieldView(fields, {
        title: 'Acme',
        titleMatchKey: 'acme',
        nickName: 'A',
      }),
    ).toEqual({ title: 'Acme', nickName: 'A' });
  });

  it('refuses matchable() on a kind that is not a short text, and on one too long for an index', () => {
    for (const refused of [field.text(), field.int(), field.string(501)]) {
      expect(() => refused.matchable()).toThrow(/at most 500 characters/);
    }
    expect(field.string(500).matchable().options.matchable).toBe(true);
  });

  it('makes the unique index partial on live rows when the table has soft delete, plain otherwise', () => {
    const table = (name: string, softDelete: boolean) =>
      tenantTable(
        name,
        { id: uuidPk(), ...fieldColumns({ code: FIELDS.code }) },
        (t) => fieldExtras(name, t, { code: FIELDS.code }, softDelete),
      );
    const code = (softDelete: boolean) =>
      getTableConfig(table(`t_${softDelete}`, softDelete)).indexes.find((i) =>
        i.config.name?.endsWith('_code_idx'),
      )!.config;
    expect(code(false).unique).toBe(true);
    expect(code(false).where).toBeUndefined();
    expect(code(true).unique).toBe(true);
    expect(code(true).where).toBeDefined();
  });

  it('keeps a value unique within another field: the index leads with the tenant, then that field', () => {
    const scoped = {
      groupId: field.string().optional(),
      code: field.string().unique({ within: 'groupId' }),
    };
    const t = tenantTable(
      't_scoped',
      { id: uuidPk(), ...fieldColumns(scoped) },
      (table) => fieldExtras('t_scoped', table, scoped),
    );
    const code = getTableConfig(t).indexes.find(
      (i) => i.config.name === 't_scoped_code_idx',
    )!.config;
    expect(code.unique).toBe(true);
    expect(code.columns.map((c) => (c as { name: string }).name)).toEqual([
      'tenant_id',
      'group_id',
      'code',
    ]);
    const lone = { code: field.string().unique({ within: 'groupId' }) };
    expect(() =>
      getTableConfig(
        tenantTable(
          't_lone',
          { id: uuidPk(), ...fieldColumns(lone) },
          (table) => fieldExtras('t_lone', table, lone),
        ),
      ),
    ).toThrow('names no other field');
  });

  it('types the row and the insert exactly', () => {
    type Row = typeof invoices.$inferSelect;
    type Insert = typeof invoices.$inferInsert;
    expectTypeOf<Row['title']>().toEqualTypeOf<string>();
    expectTypeOf<Row['notes']>().toEqualTypeOf<string | null>();
    expectTypeOf<Row['totalMinor']>().toEqualTypeOf<bigint>();
    expectTypeOf<Row['discountMinor']>().toEqualTypeOf<bigint | null>();
    expectTypeOf<Row['status']>().toEqualTypeOf<'draft' | 'sent' | 'paid'>();
    expectTypeOf<Row['sentAt']>().toEqualTypeOf<Date | null>();
    // Defaulted and optional columns may be left out; required ones may not.
    expectTypeOf<Insert>()
      .toHaveProperty('status')
      .toEqualTypeOf<'draft' | 'sent' | 'paid' | undefined>();
    expectTypeOf<Insert['title']>().toEqualTypeOf<string>();
  });

  it('derives the schemas: required, optional (null or absent), defaulted (absent)', () => {
    const { create, update } = fieldSchemas(FIELDS);
    const body = fieldSamples(FIELDS).body();
    expect(create.parse(body)).toMatchObject({ title: 'title 1' });
    const { status: _status, notes: _notes, ...minimal } = body;
    expect(create.safeParse(minimal).success).toBe(true);
    const { title: _title, ...withoutTitle } = body;
    expect(create.safeParse(withoutTitle).success).toBe(false);
    expect(create.safeParse({ ...body, notes: null }).success).toBe(true);
    expect(update.safeParse({ quantity: 4 }).success).toBe(true);
    expect(
      create.safeParse({ ...body, ...fieldSamples(FIELDS).invalid }).success,
    ).toBe(false);
    type Create = ReturnType<typeof create.parse>;
    expectTypeOf<Create['notes']>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<Create['total']['amount']>().toEqualTypeOf<string>();
  });

  it('leaves a read-only field out of the create, update and sample bodies, and keeps it in the response', () => {
    const fields = {
      title: field.string(),
      status: field.enum(['draft', 'published']).readOnly(),
      publishedAt: field.datetime().optional().readOnly(),
    };
    const { create, update, response } = fieldSchemas(fields);
    expect(Object.keys(create.shape)).toEqual(['title']);
    expect(Object.keys(update.shape)).toEqual(['title']);
    expect(Object.keys(response)).toEqual(['title', 'status', 'publishedAt']);
    expect(Object.keys(fieldSamples(fields).body())).toEqual(['title']);
    // Unknown keys are dropped as before (the body schemas are not strict).
    expect(create.parse({ title: 'a', status: 'published' })).toEqual({
      title: 'a',
    });
    type Create = ReturnType<typeof create.parse>;
    expectTypeOf<keyof Create>().toEqualTypeOf<'title'>();
    expect(Object.keys(writableFields(fields))).toEqual(['title']);
    // Still a NOT NULL column.
    const table = tenantTable('test_read_only', {
      id: uuidPk(),
      ...fieldColumns(fields),
    });
    expect(
      getTableConfig(table).columns.find((c) => c.name === 'status')!.notNull,
    ).toBe(true);
  });

  it('bounds every text field under the request body limit, as maxLength in the schema', () => {
    const { create } = fieldSchemas(FIELDS);
    const json = z.toJSONSchema(create, { io: 'input' }) as {
      properties: Record<string, { maxLength?: number }>;
    };
    expect(json.properties.title!.maxLength).toBe(200);
    expect(json.properties.code!.maxLength).toBe(200);
    // `notes` is optional: null or a string, the string bounded.
    expect(JSON.stringify(json.properties.notes)).toContain(
      '"maxLength":10000',
    );
    expect(() => field.text(MAX_TEXT_LENGTH)).not.toThrow();
    expect(() => field.text(MAX_TEXT_LENGTH + 1)).toThrow(/body limit/);
    expect(() => field.string(MAX_TEXT_LENGTH + 1)).toThrow(/body limit/);
    expect(() => field.text(0)).toThrow(/1 to/);
    // One field at its longest, in a 3-byte script, still fits the body.
    expect(
      Buffer.byteLength(JSON.stringify({ body: '€'.repeat(MAX_TEXT_LENGTH) })),
    ).toBeLessThan(JSON_BODY_LIMIT);
  });

  it('writes money as minor units and currency, a datetime as a Date, and shows them back', () => {
    const values = fieldValues(FIELDS, {
      total: { amount: '19.99', currency: 'EUR' },
      discount: null,
      sentAt: '2026-01-31T09:00:00.000Z',
      title: 'A',
    });
    expect(values).toEqual({
      totalMinor: 1999n,
      totalCurrency: 'EUR',
      discountMinor: null,
      discountCurrency: null,
      sentAt: new Date('2026-01-31T09:00:00.000Z'),
      title: 'A',
    });
    const view = fieldView(FIELDS, {
      id: '1',
      totalMinor: 1999n,
      totalCurrency: 'EUR',
      discountMinor: null,
      discountCurrency: null,
    });
    expect(view).toEqual({
      id: '1',
      total: { amount: '19.99', currency: 'EUR' },
      discount: null,
    });
  });

  it('lists by each field as its type allows', () => {
    const list = fieldList(FIELDS, invoices as never) as Record<
      string,
      { type: string; ops: string[] }
    >;
    expect(list.title).toMatchObject({ type: 'string', sortable: true });
    // Sorted only with its index (`.sortable()`): the others filter only.
    for (const name of ['quantity', 'dueOn', 'sentAt', 'status', 'code']) {
      expect(list[name], name).not.toHaveProperty('sortable');
    }
    expect(list.totalCurrency).toMatchObject({
      type: 'string',
      ops: ['eq', 'in'],
      // Its permission is the money field's (field-level).
      reads: ['total'],
    });
    expect(list.title).not.toHaveProperty('reads');
    expect(list.notes!.ops).toContain('isNull');
    expect(list.status).toMatchObject({
      type: 'enum',
      values: ['draft', 'sent', 'paid'],
    });
    expect(list.meta).toBeUndefined();
  });

  it("says what a reference lists: its record's subject, or the one the field names", () => {
    const list = fieldList(FIELDS, invoices as never) as Record<
      string,
      { ref?: string }
    >;
    expect(list.customerId).toMatchObject({ type: 'uuid', ref: 'Customer' });
    // Plain fields say nothing.
    expect(list.title).not.toHaveProperty('ref');
    const named = fieldList(
      { placeId: field.ref(() => places, 'Place').optional() },
      invoices as never,
    ) as Record<string, { ref?: string }>;
    expect(named.placeId).toMatchObject({ ref: 'Place' });
    // A table that is neither: no guess.
    expect(() =>
      fieldList(
        { placeId: field.ref(() => places).optional() },
        invoices as never,
      ),
    ).toThrow(/field\.ref\(\(\) => table, 'Subject'\)/);
  });

  it('enforces field.int() bounds, field.decimal() bounds/maxDecimals, and typed field.json(schema)', () => {
    const configSchema = z.object({ retries: z.number().int().min(0) });
    const bounded = {
      priority: field.int({ min: 1, max: 5 }),
      rate: field.decimal({ min: '0', max: '100', maxDecimals: 2 }),
      config: field.json(configSchema),
    };
    const { create } = fieldSchemas(bounded);
    expect(
      create.parse({ priority: 3, rate: '12.50', config: { retries: 2 } }),
    ).toEqual({ priority: 3, rate: '12.50', config: { retries: 2 } });

    expect(
      create.safeParse({ priority: 0, rate: '12.50', config: { retries: 1 } })
        .success,
    ).toBe(false);
    expect(
      create.safeParse({ priority: 6, rate: '12.50', config: { retries: 1 } })
        .success,
    ).toBe(false);
    expect(
      create.safeParse({ priority: 3, rate: '-0.01', config: { retries: 1 } })
        .success,
    ).toBe(false);
    expect(
      create.safeParse({ priority: 3, rate: '100.01', config: { retries: 1 } })
        .success,
    ).toBe(false);
    expect(
      create.safeParse({ priority: 3, rate: '12.345', config: { retries: 1 } })
        .success,
    ).toBe(false);
    expect(
      create.safeParse({ priority: 3, rate: '12.50', config: { retries: -1 } })
        .success,
    ).toBe(false);

    // Invalid bounds fail at declaration time.
    expect(() => field.int({ min: 10, max: 5 })).toThrow(/min > max/);
    expect(() => field.decimal({ min: '10', max: '5' })).toThrow(/min > max/);
    expect(() => field.decimal({ maxDecimals: -1 })).toThrow(/maxDecimals/);

    const t = tenantTable('t_bounded', {
      id: uuidPk(),
      ...fieldColumns(bounded),
    });
    expectTypeOf<(typeof t.$inferSelect)['config']>().toEqualTypeOf<{
      retries: number;
    }>();
  });

  it('refuses a non-decimal against bounded decimals with a 400 issue, not a thrown error', () => {
    const rate = field.decimal({ min: '0', max: '100', maxDecimals: 2 }).input;
    const result = rate.safeParse('twelve');
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      expect.stringMatching(/decimal string/),
    ]);
    expect(z.toJSONSchema(rate)).toMatchObject({
      description: expect.stringMatching(
        /at least 0, at most 100, at most 2 decimal place/,
      ),
    });
  });

  it("bounds a plain field.int() to its integer column's range", () => {
    const count = field.int().input;
    expect(count.safeParse(2_147_483_647).success).toBe(true);
    expect(count.safeParse(2_147_483_648).success).toBe(false);
    expect(count.safeParse(-2_147_483_649).success).toBe(false);
    expect(() => field.int({ max: 2_147_483_648 })).toThrow(/integer column/);
  });

  it("refuses a day the date column doesn't hold: the year 0", () => {
    const day = field.date().input;
    expect(day.safeParse('0001-01-01').success).toBe(true);
    expect(day.safeParse('0000-12-31').success).toBe(false);
  });

  it('gives samples inside the bounds', () => {
    const bounded = {
      below: field.int({ max: -10 }),
      above: field.int({ min: 2_000_000_000 }),
      negative: field.int({ min: -50, max: -10 }).unique(),
      high: field.int({ min: 2_000_000_000 }).unique(),
      capped: field.decimal({ max: '5' }),
      whole: field.decimal({ min: '20', maxDecimals: 0 }),
    };
    const { create } = fieldSchemas(bounded);
    for (let i = 0; i < 20; i++) {
      expect(
        create.safeParse(fieldSamples(bounded).body()).error,
      ).toBeUndefined();
    }
    for (const name of Object.keys(bounded)) {
      const one = { [name]: bounded[name as keyof typeof bounded] };
      const { changed } = fieldSamples(one);
      expect(fieldSchemas(one).create.safeParse(changed).success).toBe(true);
    }
  });
});
