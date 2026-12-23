import { randomUUID } from 'node:crypto';
import { TransactionHost } from '@nestjs-cls/transactional';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { eq, sql } from 'drizzle-orm';
import { bootModules } from '../../../test/boot.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import {
  createTestItem,
  type Headers,
  type Member,
  mergeTestItems,
  recordsTenant,
  testItemModules,
} from '../../../test/records.js';
import type {
  Database,
  DatabaseTransactions,
} from '../../core/database/database.js';
import { monthStart } from '../../core/database/months.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { systemPrincipal } from '../../iam/auth/principal.js';
import { legalHolds } from '../../iam/holds/holds.tables.js';
import { PeopleModule } from '../people/people.module.js';
import { Records } from '../records/records.service.js';
import { JOURNAL_LIST } from './journal.lists.js';
import { JournalModule } from './journal.module.js';
import { JournalRepository } from './journal.repository.js';
import { JournalRetentionJob } from './journal.retention.job.js';
import type { JournalEntryView } from './journal.schemas.js';
import { JournalService } from './journal.service.js';
import { journalEntries } from './journal.tables.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.IDEMPOTENCY = 'optional';
  process.env.REDIS_PREFIX = `test-journal-${process.pid}:`;
  process.env.JOURNAL_KEEP_MONTHS = '12';
});

type Page = { items: JournalEntryView[]; nextCursor: string | null };

const PHONE = systemPrincipal({ key: 'phone', label: 'Phone system' });

describe('journal (e2e)', () => {
  let app: NestNodeApplication;
  let tenantId: string;
  let editor: Member;
  let other: Member;
  let viewer: Member;

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      PeopleModule,
      testItemsModule({ imports: [JournalModule.forRecord(TEST_ITEM)] }),
    );
    ({ tenantId, editor, other, viewer } = await recordsTenant(app));
  });
  afterAll(() => app?.close());

  const db = () => app.get<Database>(getDrizzleToken());
  const inTenant = <T>(fn: () => Promise<T>) =>
    app.get(Tenancy).run(tenantId, fn);
  const get = (id: string, headers: Headers = editor.headers, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/test-items/${id}/journal${query}`,
      headers,
    });
  const add = (
    id: string,
    payload: object,
    headers: Headers = editor.headers,
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/test-items/${id}/journal`,
      headers,
      payload,
    });
  const page = async (id: string, query = '') => {
    const response = await get(id, editor.headers, query);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<Page>();
  };
  const texts = async (id: string, query = '') =>
    (await page(id, query)).items.map((entry) => entry.text);
  /** Entries written past the API, at any time. */
  const at = (recordId: string, ...times: Date[]) =>
    inTenant(() =>
      db()
        .insert(journalEntries)
        .values(
          times.map((time) => ({
            subject: 'TestItem',
            recordId,
            at: time,
            kind: 'call',
            text: time.toISOString(),
            author: 'system:phone',
          })),
        ),
    );
  const kept = (recordId: string) =>
    inTenant(() =>
      db()
        .select({ text: journalEntries.text })
        .from(journalEntries)
        .where(eq(journalEntries.recordId, recordId))
        .orderBy(journalEntries.at),
    ).then((rows) => rows.map((row) => row.text));

  it('adds an entry and shows it with who wrote it', async () => {
    const item = await createTestItem(app, editor.headers);
    const added = await add(item.id, {
      kind: 'call',
      text: ' No answer ',
      data: { seconds: 42 },
      author: 'user:someone-else',
    });
    expect(added.statusCode, added.body).toBe(201);
    expect(added.json()).toEqual({
      id: expect.any(String),
      subject: 'TestItem',
      recordId: item.id,
      at: expect.any(String),
      kind: 'call',
      text: 'No answer',
      data: { seconds: 42 },
      author: `user:${editor.id}`,
      authorName: expect.any(String),
    });
    expect(await page(item.id)).toEqual({
      items: [added.json()],
      nextCursor: null,
    });
    const lists = await app.inject({
      method: 'GET',
      url: '/v1/lists/TestItem',
      headers: editor.headers,
    });
    expect(lists.json().capabilities.journal).toBe(true);
  });

  it('lists what happened last first, whatever the month, page after page', async () => {
    const item = await createTestItem(app, editor.headers);
    const now = Date.now();
    // Twelve this month and before, then one every fifty days, for six years.
    const times = [
      ...Array.from({ length: 12 }, (_, n) => new Date(now - n * 60_000)),
      ...Array.from(
        { length: 44 },
        (_, n) => new Date(now - (n + 1) * 50 * 86_400_000),
      ),
    ];
    await at(item.id, ...[...times].sort(() => Math.random() - 0.5));
    const expected = times.map((time) => time.toISOString());

    const seen: (string | null)[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const query: string = cursor && `&cursor=${encodeURIComponent(cursor)}`;
      const next: Page = await page(item.id, `?limit=5${query}`);
      seen.push(...next.items.map((entry) => entry.text));
      cursor = next.nextCursor;
    }
    expect(seen).toEqual(expected);
    expect(await texts(item.id, '?limit=5&page=3')).toEqual(
      expected.slice(10, 15),
    );
    expect(await texts(item.id, '?sort=at&limit=3')).toEqual(
      expected.slice(-3).reverse(),
    );
    const until = encodeURIComponent(expected[20]!);
    expect(await texts(item.id, `?at.lte=${until}&limit=2`)).toEqual(
      expected.slice(20, 22),
    );
    expect(await page(item.id, '?count=true&limit=1')).toMatchObject({
      total: times.length,
      totalCapped: false,
    });
  });

  it('opens the newest months alone when they fill the page', async () => {
    const item = await createTestItem(app, editor.headers);
    await at(item.id, ...Array.from({ length: 6 }, () => new Date()));
    const opened = await inTenant(() =>
      app
        .get<TransactionHost<DatabaseTransactions>>(TransactionHost)
        .withTransaction(async () => {
          const query = JOURNAL_LIST.parse({ limit: '5' });
          const tx = app.get(TransactionHost).tx as Database;
          const [rows] = await app
            .get(JournalRepository)
            .list('TestItem', item.id, query);
          expect(rows).toHaveLength(6);
          const { rows: months } = await tx.execute<{ relname: string }>(
            sql`select c.relname from pg_locks l join pg_class c on c.oid = l.relation
                where l.pid = pg_backend_pid() and c.relkind = 'r' and starts_with(c.relname, 'journal_entries_')`,
          );
          return months.length;
        }),
    );
    // Of the 26 there are: this month, and the rest for the two before it, which have no table here.
    expect(opened).toBe(2);
  });

  it('filters by kind and author', async () => {
    const item = await createTestItem(app, editor.headers);
    await add(item.id, { kind: 'call', text: 'one' });
    await add(item.id, { kind: 'sms', text: 'two' });
    await at(item.id, new Date());
    expect(await texts(item.id, '?kind=sms')).toEqual(['two']);
    expect(await texts(item.id, '?kind.in=call,sms&sort=at')).toEqual(
      expect.arrayContaining(['one', 'two']),
    );
    expect(await texts(item.id, `?author=user:${editor.id}`)).toEqual([
      'two',
      'one',
    ]);
  });

  it('is read by who may read the record, and added to by who may change it', async () => {
    const item = await createTestItem(app, editor.headers);
    expect((await get(item.id, viewer.headers)).statusCode).toBe(200);
    expect(
      (await add(item.id, { kind: 'call' }, viewer.headers)).statusCode,
    ).toBe(403);
    // Another editor sees their own records alone: the same 404 as none.
    expect((await get(item.id, other.headers)).statusCode).toBe(404);
    expect(
      (await add(item.id, { kind: 'call' }, other.headers)).statusCode,
    ).toBe(404);
    expect((await get(randomUUID())).statusCode).toBe(404);
  });

  it.each([
    ['tomorrow', { at: new Date(Date.now() + 86_400_000).toISOString() }],
    ['a mistyped year', { at: '0206-05-01T00:00:00Z' }],
    ['a kind with a space', { kind: 'phone call' }],
    ['no kind', { kind: undefined }],
    ['too much data', { data: { note: 'x'.repeat(8_000) } }],
  ])('refuses %s', async (_what, wrong) => {
    const item = await createTestItem(app, editor.headers);
    const response = await add(item.id, { kind: 'call', ...wrong });
    expect(response.statusCode, response.body).toBe(400);
    expect(await texts(item.id)).toEqual([]);
  });

  it('writes one entry for a request sent twice with the same key', async () => {
    const item = await createTestItem(app, editor.headers);
    const headers = { ...editor.headers, 'idempotency-key': randomUUID() };
    const first = await add(item.id, { kind: 'call' }, headers);
    const second = await add(item.id, { kind: 'call' }, headers);
    expect(second.json()).toEqual(first.json());
    expect((await page(item.id)).items).toHaveLength(1);
  });

  it("takes many records' entries at once from the project's own code", async () => {
    const [one, two] = await Promise.all([
      createTestItem(app, editor.headers),
      createTestItem(app, editor.headers),
    ]);
    const yesterday = new Date(Date.now() - 86_400_000);
    const entry = { subject: 'TestItem', kind: 'call' };
    const journal = app.get(JournalService);
    await inTenant(() =>
      journal.append(PHONE, [
        { ...entry, recordId: one.id, text: 'late', at: yesterday },
        { ...entry, recordId: one.id, text: 'now' },
        { ...entry, recordId: two.id, text: 'other', data: { seconds: 3 } },
      ]),
    );
    expect(await texts(one.id)).toEqual(['now', 'late']);
    expect((await page(two.id)).items).toMatchObject([
      { author: 'system:phone', authorName: null, data: { seconds: 3 } },
    ]);
    await expect(
      inTenant(() =>
        journal.append(PHONE, [{ ...entry, recordId: one.id, kind: 'No!' }]),
      ),
    ).rejects.toThrow();
    await inTenant(() => journal.append(PHONE, []));
  });

  it('is never changed: not even by a query of the app', async () => {
    const item = await createTestItem(app, editor.headers);
    await add(item.id, { kind: 'call', text: 'as it was' });
    await expect(
      inTenant(() => db().update(journalEntries).set({ text: 'other' })),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
  });

  it('moves with a merge, and goes with the record', async () => {
    const [from, to] = await Promise.all([
      createTestItem(app, editor.headers),
      createTestItem(app, editor.headers),
    ]);
    await add(from.id, { kind: 'call', text: 'first' });
    await add(to.id, { kind: 'call', text: 'second' });
    await mergeTestItems(app, tenantId, from.id, to.id);
    expect(await texts(to.id)).toEqual(['second', 'first']);
    expect(await texts(from.id)).toEqual([]);

    const { store } = app.get(Records).of('TestItem');
    await inTenant(async () => {
      await store.delete(PHONE, to.id);
      await store.purge(PHONE, [to.id]);
    });
    expect(await kept(to.id)).toEqual([]);
  });

  it('is kept for the months the settings say, and a held record for good', async () => {
    const [item, held] = await Promise.all([
      createTestItem(app, editor.headers),
      createTestItem(app, editor.headers),
    ]);
    // As if a year and two months had passed: the month after this one is a year old.
    const month = (shift: number) =>
      new Date(monthStart(new Date(), shift).getTime() + 86_400_000);
    const now = month(14);
    const old = new Date('2019-05-02T00:00:00Z');
    const many = Array.from({ length: 5_001 }, () => month(0));
    await at(item.id, old, month(0), month(1), month(2));
    await at(held.id, old, month(1), ...many);
    await at(held.id, ...many);
    // Two courts asked for it.
    await inTenant(() =>
      db()
        .insert(legalHolds)
        .values(
          ['A court case', 'Another'].map((reason) => ({
            subject: 'TestItem',
            recordId: held.id,
            reason,
            placedBy: `user:${editor.id}`,
          })),
        ),
    );
    const ofHeld = () =>
      inTenant(() =>
        db()
          .select()
          .from(journalEntries)
          .where(eq(journalEntries.recordId, held.id))
          .orderBy(journalEntries.at, journalEntries.id),
      );
    const before = await ofHeld();
    const emptied = vi.spyOn(app.get(JournalRepository), 'emptyMonth');
    const run = async () => {
      emptied.mockClear();
      await app.get(JournalRetentionJob).run(now);
      return Promise.all(emptied.mock.results.map((result) => result.value));
    };
    // The next month at once, what is held put back; this one, with more held
    // than that takes, row by row.
    expect(await run()).toEqual([false, true]);
    expect(await kept(item.id)).toEqual([month(2).toISOString()]);
    expect(await ofHeld()).toEqual(before);
    // The night after, nothing else is left in either.
    expect(await run()).toEqual([false, false]);
    expect(await ofHeld()).toEqual(before);
    emptied.mockRestore();
  });
});
