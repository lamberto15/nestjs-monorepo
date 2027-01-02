import { Module } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { TransactionHost } from '@nestjs-cls/transactional';
import pg from 'pg';
import {
  accessModules,
  member,
  tenantWithAdmin,
} from '../../../test/access.js';
import { bootModules } from '../../../test/boot.js';
import { captured, indexConditions } from '../../../test/query-plans.js';
import type { Database } from '../../core/database/database.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { addDays, utcDay } from './usage.keys.js';
import { defineMeter, UsageMeters } from './usage.meters.js';
import { UsageModule } from './usage.module.js';
import { usageMeters } from './usage.tables.js';
import { UsageRollupJob } from './usage-rollup.job.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.REDIS_PREFIX = `test-usage-meters-${process.pid}-${Date.now()}`;
});

const GENERATED = defineMeter({
  key: 'documents.generated',
  label: 'Documents generated',
});
const SENT = defineMeter({ key: 'messages.sent', label: 'Messages sent' });

/** A module that counts, as a feature declares its meters. */
@Module({ imports: [UsageModule.forFeature(GENERATED, SENT)] })
class CountingModule {}

describe('usage meters (e2e)', () => {
  let app: NestNodeApplication;
  let meters: UsageMeters;
  const db = () => app.get<Database>(getDrizzleToken());
  const inTenant = <T>(tenantId: string, work: () => Promise<T>) =>
    app.get(Tenancy).run(tenantId, work);

  beforeAll(async () => {
    app = await bootModules(...accessModules(), UsageModule, CountingModule);
    meters = app.get(UsageMeters);
  });
  afterAll(() => app?.close());

  const history = (headers: Record<string, string>, query = '') =>
    app.inject({ method: 'GET', url: `/v1/usage/meters${query}`, headers });

  it('adds concurrent increments exactly, the first of the day included', async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    await inTenant(tenantId, () =>
      Promise.all([
        ...Array.from({ length: 40 }, () => meters.increment(GENERATED)),
        ...Array.from({ length: 10 }, () => meters.increment(GENERATED, 5)),
      ]),
    );
    const seen = await history(admin.headers);
    expect(seen.statusCode).toBe(200);
    expect(seen.json()).toEqual({
      items: [
        {
          id: expect.any(String),
          meter: 'documents.generated',
          label: 'Documents generated',
          day: utcDay(),
          count: 90,
        },
      ],
      nextCursor: null,
    });
  });

  it('counts only what commits, in the tenant that counted', async () => {
    const mine = await tenantWithAdmin(app);
    const theirs = await tenantWithAdmin(app);
    await inTenant(mine.tenantId, () => meters.increment(SENT, 2));
    await inTenant(theirs.tenantId, () => meters.increment(SENT, 7));
    await expect(
      inTenant(mine.tenantId, () =>
        app.get(TransactionHost).withTransaction(async () => {
          await meters.increment(SENT, 100);
          throw new Error('rolled back');
        }),
      ),
    ).rejects.toThrow('rolled back');

    const seen = await history(mine.admin.headers, '?meter=messages.sent');
    expect(seen.json().items).toMatchObject([{ count: 2 }]);
    const editor = await member(app, mine.tenantId, ['editor']);
    expect((await history(editor.headers)).statusCode).toBe(403);
  });

  it('refuses a meter not registered, and an amount that is not a whole number from 1', async () => {
    const { tenantId } = await tenantWithAdmin(app);
    const stray = defineMeter({ key: 'stray', label: 'Stray' });
    await inTenant(tenantId, async () => {
      await expect(meters.increment(stray)).rejects.toThrow(/not registered/);
      await expect(meters.increment(SENT, 0)).rejects.toThrow(TypeError);
      await expect(meters.increment(SENT, 1.5)).rejects.toThrow(TypeError);
      await expect(meters.increment(SENT, 1, 'not-a-date')).rejects.toThrow(
        TypeError,
      );
      await expect(
        meters.increment(SENT, 1, new Date('invalid')),
      ).rejects.toThrow(TypeError);
    });
  });

  it('accepts an explicit UTC day (string or Date) for work crossing midnight', async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const yesterday = addDays(utcDay(), -1);
    const twoDaysAgo = addDays(utcDay(), -2);
    await inTenant(tenantId, async () => {
      await meters.increment(SENT, 4, yesterday);
      await meters.increment(SENT, 2, new Date(`${twoDaysAgo}T23:59:00.000Z`));
    });
    const seen = await history(admin.headers, '?meter=messages.sent&sort=-day');
    expect(seen.json().items).toMatchObject([
      { day: yesterday, count: 4 },
      { day: twoDaysAgo, count: 2 },
    ]);
    await expect(
      inTenant(tenantId, () => meters.increment(SENT, 1, addDays(utcDay(), 1))),
    ).rejects.toThrow('after today');
  });

  it('lists days in the API’s list conventions, and drops those past USAGE_RETENTION_DAYS', async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const today = utcDay();
    const days = [addDays(today, -1), addDays(today, -2), addDays(today, -500)];
    await inTenant(tenantId, () =>
      db()
        .insert(usageMeters)
        .values(days.map((day) => ({ meter: SENT.key, day, count: 1 }))),
    );

    const first = await history(admin.headers, '?sort=-day&limit=2');
    expect(first.json().items.map((d: { day: string }) => d.day)).toEqual(
      days.slice(0, 2),
    );
    const rest = await history(
      admin.headers,
      `?sort=-day&limit=2&cursor=${first.json().nextCursor}`,
    );
    expect(rest.json()).toMatchObject({
      items: [{ day: days[2] }],
      nextCursor: null,
    });
    const since = await history(
      admin.headers,
      `?day.gte=${addDays(today, -1)}&count=true`,
    );
    expect(since.json()).toMatchObject({ total: 1 });
    expect((await history(admin.headers, '?nope=1')).statusCode).toBe(400);

    await app.get(UsageRollupJob).run();
    const kept = await history(admin.headers, '?sort=-day');
    expect(kept.json().items.map((d: { day: string }) => d.day)).toEqual(
      days.slice(0, 2),
    );
  });

  it("finds a tenant's days by index, not among every tenant's", async () => {
    const { admin } = await tenantWithAdmin(app);
    const others = `usage-${process.pid}-`;
    const maintenance = new pg.Client({
      connectionString: process.env.DATABASE_MAINTENANCE_URL,
    });
    const owner = new pg.Client({
      connectionString: process.env.DATABASE_OWNER_URL,
    });
    await Promise.all([maintenance.connect(), owner.connect()]);
    try {
      // A hundred others, each with as many days. With so small a sample the
      // planner can't know them one by one: it expects the same here.
      await maintenance.query(
        `with others as (
           insert into tenants (name, slug)
           select 'Other', $1 || n from generate_series(1, 100) n returning id)
         insert into usage_meters (tenant_id, meter, day, count)
         select id, 'meter.any', current_date - d, 1
         from others, generate_series(1, 300) d`,
        [others],
      );
      await owner.query('set default_statistics_target = 1');
      await owner.query('vacuum analyze usage_meters');
      for (const query of ['', '?sort=day', '?sort=-day']) {
        const read = await captured(async () => {
          const seen = await history(admin.headers, query);
          expect(seen.json()).toMatchObject({ items: [] });
        });
        const page = read.filter(({ text }) => text.includes('"usage_meters"'));
        expect(page).toHaveLength(1);
        expect(
          (await indexConditions(page, [process.env.DATABASE_URL!])).join(),
          query,
        ).toContain('tenant_id');
      }
    } finally {
      await maintenance.query(
        `delete from usage_meters where tenant_id in
         (select id from tenants where slug like $1 || '%')`,
        [others],
      );
      await Promise.all([maintenance.end(), owner.end()]);
    }
  });
});
