import type { NestNodeApplication } from '@nestjs/platform-node';
import pg from 'pg';
import { bootModules } from '../../boot.js';
import { type Member, recordsTenant, testItemModules } from '../../records.js';
import { testItemsModule } from './test-items.module.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.IDEMPOTENCY = 'optional';
  process.env.REDIS_PREFIX = `test-items-search-${process.pid}:`;
});

/** More than a search takes from the index at once (MATCH_CAP, modules/records/full-text.ts). */
const ROWS = 5_200;

/**
 * A search of many matches, where a page, a total and a ranking each choose
 * between the index's ids and the list's own order: every way gives the
 * same rows, held to what the caller may read.
 */
describe('searching many test items (e2e)', () => {
  let app: NestNodeApplication;
  let admin: Member;
  let editor: Member;

  beforeAll(async () => {
    app = await bootModules(...testItemModules(), testItemsModule());
    const team = await recordsTenant(app);
    ({ admin, editor } = team);
    const db = new pg.Client({
      connectionString: process.env.DATABASE_MAINTENANCE_URL,
    });
    await db.connect();
    try {
      // `every` in all, `many` in 1,300, `some` in 13; one in 26 is the editor's.
      await db.query(
        `insert into test_record_items (tenant_id, owner_id, title, body, status)
         select $1, case when n % 26 = 0 then $2 else $3 end, 'Item ' || lpad(n::text, 5, '0'),
           concat_ws(' ', 'every', case when n % 4 = 0 then 'many' end, case when n % 400 = 0 then 'some' end),
           case when n % 100 = 0 then 'done' else 'draft' end
         from generate_series(1, $4::int) n`,
        [team.tenantId, `user:${editor.id}`, `user:${team.other.id}`, ROWS],
      );
    } finally {
      await db.end();
    }
  });
  afterAll(async () => {
    await app?.close();
  });

  async function search(path: string, member: Member) {
    const response = await app.inject({
      method: 'GET',
      url: `/v1/${path}`,
      headers: member.headers,
    });
    const body = response.json();
    return {
      status: response.statusCode,
      code: body.code,
      titles: body.items?.map((item: { title: string }) =>
        Number(item.title.slice(5)),
      ),
      total: body.total,
      totalCapped: body.totalCapped,
    };
  }

  it('lists and counts them for who reads every record', async () => {
    const some = await search('test-items?q=some&count=true', admin);
    expect(some.titles).toEqual(
      Array.from({ length: 13 }, (_, n) => ROWS - n * 400),
    );
    expect(some.total).toBe(13);
    for (const [word, step] of [
      ['many', 4],
      ['every', 1],
    ] as const) {
      expect(
        await search(`test-items?q=${word}&count=true&limit=3`, admin),
      ).toMatchObject({
        titles: [ROWS, ROWS - step, ROWS - 2 * step],
        total: 1_000,
        totalCapped: true,
      });
    }
  });

  it('holds them to the other filters and sorts', async () => {
    const done = { titles: [5_200, 5_100, 5_000], total: 52 };
    expect(
      await search(
        'test-items?q=every&status=done&sort=-title&count=true&limit=3',
        admin,
      ),
    ).toMatchObject(done);
    expect(
      await search(
        'test-items?q=many&status=done&sort=-title&count=true&limit=3',
        admin,
      ),
    ).toMatchObject(done);
  });

  it('shows and counts only what the caller may read', async () => {
    expect(
      await search('test-items?q=every&count=true&limit=3', editor),
    ).toMatchObject({
      titles: [ROWS, ROWS - 26, ROWS - 52],
      total: 200,
      totalCapped: false,
    });
    expect(
      await search('test-items?q=many&count=true&limit=3', editor),
    ).toMatchObject({
      titles: [ROWS, ROWS - 52, ROWS - 104],
      total: 100,
      totalCapped: false,
    });
    expect((await search('test-items?q=some', editor)).titles).toEqual([ROWS]);
  });

  it('sorts by rank up to 1,000 matches and refuses more', async () => {
    for (const word of ['many', 'every']) {
      expect(
        await search(`test-items?q=${word}&sort=-rank`, admin),
      ).toMatchObject({ status: 400, code: 'search_too_broad' });
      expect(
        await search(`test-items?q=${word}&sort=-rank`, editor),
      ).toMatchObject({ status: 200 });
    }
  });

  it('ranks the newest of them in the global search', async () => {
    for (const word of ['some', 'many', 'every']) {
      for (const [member, step] of [
        [admin, 1],
        [editor, 26],
      ] as const) {
        const { status, titles } = await search(
          `search?q=${word}&limit=5`,
          member,
        );
        expect(status).toBe(200);
        expect(titles.length).toBeGreaterThan(0);
        expect(titles.every((n: number) => n % step === 0)).toBe(true);
      }
    }
  });
});
