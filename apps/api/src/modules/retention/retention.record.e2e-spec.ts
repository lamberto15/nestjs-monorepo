import { getQueueToken } from '@nestjs/bullmq';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { eq, inArray, isNotNull } from 'drizzle-orm';
import { bootModules } from '../../../test/boot.js';
import { TestMarksModule } from '../../../test/fixtures/test-items/marks/marks.js';
import {
  MARKS_BODY,
  MARKS_RESPONSE,
} from '../../../test/fixtures/test-items/marks/marks.schemas.js';
import { testRecordMarks } from '../../../test/fixtures/test-items/marks/marks.tables.js';
import { testStages } from '../../../test/fixtures/stages/test-stages.tables.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import { testItems } from '../../../test/fixtures/test-items/test-items.tables.js';
import {
  createTestItem,
  recordsTenant,
  testItemModules,
} from '../../../test/records.js';
import type { Database } from '../../core/database/database.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { HoldsModule } from '../../iam/holds/holds.module.js';
import { RetentionModule } from './retention.module.js';
import { RetentionScheduler } from './retention.scheduler.js';
import { RETENTION_QUEUE } from './retention.service.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.APP_ROLE = 'all';
  process.env.IDEMPOTENCY = 'optional';
  process.env.REDIS_PREFIX = `test-record-retention-${process.pid}-${Date.now()}`;
});

const DAY = 86_400_000;

describe('a record retention rule (e2e)', () => {
  let app: NestNodeApplication;
  let queue: Queue;
  let team: Awaited<ReturnType<typeof recordsTenant>>;
  const db = () => app.get<Database>(getDrizzleToken());
  const inTenant = <T>(work: () => Promise<T>) =>
    app.get(Tenancy).run(team.tenantId, work);
  const makeOld = (...ids: string[]) =>
    inTenant(() =>
      db()
        .update(testItems)
        .set({ createdAt: new Date(Date.now() - 90 * DAY) })
        .where(inArray(testItems.id, ids)),
    );
  const left = async (...ids: string[]) =>
    (
      await inTenant(() =>
        db()
          .select({ id: testItems.id })
          .from(testItems)
          .where(inArray(testItems.id, ids)),
      )
    ).map((row) => row.id);
  const turnOn = async () => {
    const on = await app.inject({
      method: 'PUT',
      url: '/v1/retention/rules/test-items',
      headers: team.admin.headers,
      payload: { enabled: true },
    });
    expect(on.statusCode).toBe(200);
  };
  const preview = async (rule = 'test-items') =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/retention/rules/${rule}/preview`,
        headers: team.admin.headers,
      })
    ).json();
  /** The scheduler's run of a night of its own and the batches it queues, to the end. */
  let night = 0;
  async function runRetention() {
    await app.get(RetentionScheduler).run(new Date(Date.now() + night++ * DAY));
    await vi.waitFor(
      async () => {
        const counts = await queue.getJobCounts('waiting', 'active', 'delayed');
        expect(counts).toEqual({ waiting: 0, active: 0, delayed: 0 });
      },
      { timeout: 60_000, interval: 50 },
    );
  }

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      QueuesModule,
      HoldsModule,
      RetentionModule,
      testItemsModule({
        imports: [
          TestMarksModule.forRecord(TEST_ITEM),
          RetentionModule.forRecord(TEST_ITEM, testItems, {
            defaultDays: 30,
            minDays: 7,
          }),
          RetentionModule.forFeature({
            name: 'test-item-bodies',
            label: 'Test item bodies',
            subject: 'TestItem',
            table: testItems,
            ageColumn: testItems.createdAt,
            action: 'anonymise',
            defaultDays: 30,
            anonymise: {
              set: { body: null },
              pending: isNotNull(testItems.body),
            },
          }),
        ],
        response: MARKS_RESPONSE,
        body: MARKS_BODY,
      }),
    );
    queue = app.get(getQueueToken(RETENTION_QUEUE));
    await queue.obliterate({ force: true });
    team = await recordsTenant(app);
  });
  afterAll(async () => {
    await queue?.obliterate({ force: true });
    await app?.close();
  });

  it('purges the old records of the record, never a held one, and their add-ons forget them', async () => {
    const old = await createTestItem(app, team.editor.headers, {
      marks: ['old'],
    });
    const held = await createTestItem(app, team.editor.headers);
    const recent = await createTestItem(app, team.editor.headers);
    await makeOld(old.id, held.id);
    const hold = await app.inject({
      method: 'POST',
      url: '/v1/legal-holds',
      headers: team.admin.headers,
      payload: { subject: 'TestItem', recordId: held.id, reason: 'Case 3' },
    });
    expect(hold.statusCode).toBe(201);

    const rules = await app.inject({
      method: 'GET',
      url: '/v1/retention/rules',
      headers: team.admin.headers,
    });
    expect(
      rules.json().items.find((r: { name: string }) => r.name === 'test-items'),
    ).toMatchObject({
      label: 'Test items',
      subject: 'TestItem',
      action: 'purge',
      enabled: false,
      defaultDays: 30,
    });
    await turnOn();
    await runRetention();
    expect((await left(old.id, held.id, recent.id)).sort()).toEqual(
      [held.id, recent.id].sort(),
    );
    // The records module's purge ran: the add-on's hook removed its marks.
    const marks = await inTenant(() =>
      db()
        .select()
        .from(testRecordMarks)
        .where(eq(testRecordMarks.recordId, old.id)),
    );
    expect(marks).toEqual([]);
  });

  it('takes what is old out of the recycle bin too', async () => {
    team = await recordsTenant(app);
    const live = await createTestItem(app, team.editor.headers);
    const binned = await createTestItem(app, team.editor.headers);
    await makeOld(live.id, binned.id);
    await inTenant(() =>
      db()
        .update(testItems)
        .set({ deletedAt: new Date() })
        .where(eq(testItems.id, binned.id)),
    );
    expect(await preview()).toMatchObject({ due: 2, held: 0, referenced: 0 });

    await turnOn();
    await runRetention();
    expect(await left(live.id, binned.id)).toEqual([]);
  });

  it('keeps an old record another one requires, says so, and purges the others', async () => {
    team = await recordsTenant(app);
    const alone = await createTestItem(app, team.editor.headers);
    const needed = await createTestItem(app, team.editor.headers, {
      body: 'About a person',
    });
    await makeOld(alone.id, needed.id);
    // An optional reference is emptied: it keeps nothing.
    const child = await createTestItem(app, team.editor.headers, {
      parentId: alone.id,
    });
    await inTenant(() =>
      db()
        .insert(testStages)
        .values({
          itemId: needed.id,
          code: 'OPEN',
          ownerId: `user:${team.editor.id}`,
        }),
    );
    expect(await preview()).toMatchObject({ due: 1, held: 0, referenced: 1 });
    // Anonymising deletes nothing, so nothing stands in its way.
    expect(await preview('test-item-bodies')).toMatchObject({
      due: 1,
      referenced: 0,
    });

    await turnOn();
    await runRetention();
    expect(await left(alone.id, needed.id)).toEqual([needed.id]);
    const [orphan] = await inTenant(() =>
      db().select().from(testItems).where(eq(testItems.id, child.id)),
    );
    expect(orphan!.parentId).toBeNull();

    // The stage gone, nothing keeps its item any more.
    await inTenant(() =>
      db().delete(testStages).where(eq(testStages.itemId, needed.id)),
    );
    expect(await preview()).toMatchObject({ due: 1, referenced: 0 });
    await runRetention();
    expect(await left(needed.id)).toEqual([]);
  });
});
