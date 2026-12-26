import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { eq } from 'drizzle-orm';
import { member } from '../../../test/access.js';
import { bootModules } from '../../../test/boot.js';
import { TestMarksModule } from '../../../test/fixtures/test-items/marks/marks.js';
import {
  MARKS_BODY,
  MARKS_RESPONSE,
} from '../../../test/fixtures/test-items/marks/marks.schemas.js';
import { TestItemPolicy } from '../../../test/fixtures/test-items/test-item.policy.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import {
  recordsTenant,
  testItemModules,
  unitCreator,
} from '../../../test/records.js';
import type { Database } from '../../core/database/database.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccessService } from '../../iam/access/access.service.js';
import { rolePermissions, roles } from '../../iam/access/access.tables.js';
import { SystemContext } from '../../iam/access/system-context.js';
import { RECORD_SCHEDULE_JOB } from './recurrence.permissions.js';
import { RecurrenceModule } from './recurrence.module.js';
import { RecurrenceService } from './recurrence.service.js';
import { recordSchedules } from './recurrence.tables.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.IDEMPOTENCY = 'optional';
  // No processors: the test runs what is due itself.
  process.env.APP_ROLE = 'api';
  process.env.REDIS_PREFIX = `test-record-recurrence-${process.pid}-${Date.now()}`;
});

describe('a record as a schedule target (e2e)', () => {
  let app: NestNodeApplication;
  let team: Awaited<ReturnType<typeof recordsTenant>>;

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      QueuesModule,
      RecurrenceModule,
      // With an add-on that reads keys of the create body, as custom fields do.
      testItemsModule({
        imports: [
          RecurrenceModule.forRecord(TEST_ITEM),
          TestMarksModule.forRecord(TEST_ITEM),
        ],
        body: MARKS_BODY,
        response: MARKS_RESPONSE,
      }),
    );
    team = await recordsTenant(app);
  });
  afterAll(async () => {
    await app?.close();
  });

  const db = () => app.get<Database>(getDrizzleToken());
  const inTenant = <T>(work: () => Promise<T>) =>
    app.get(Tenancy).run(team.tenantId, work);
  const state = async (id: string) =>
    (
      await inTenant(() =>
        db().select().from(recordSchedules).where(eq(recordSchedules.id, id)),
      )
    )[0]!;
  /** Runs the tenant's schedules at the schedule's next occurrence. */
  const runNext = async (id: string) => {
    const { nextRunAt } = await state(id);
    await app
      .get(SystemContext)
      .run(
        RECORD_SCHEDULE_JOB,
        (system) =>
          app
            .get(RecurrenceService)
            .runTenant(system, new Date(nextRunAt!.getTime())),
        { tenantId: team.tenantId, transaction: false },
      );
  };
  const titles = async (headers = team.admin.headers) =>
    (await app.inject({ method: 'GET', url: '/v1/test-items', headers }))
      .json<{ items: { title: string }[] }>()
      .items.map((item) => item.title);

  const schedule = (payload: object, headers = team.editor.headers) =>
    app.inject({
      method: 'POST',
      url: '/v1/record-schedules',
      headers,
      payload: {
        name: 'Weekly',
        target: 'test-items',
        rrule: 'FREQ=DAILY',
        startDate: '2020-01-01',
        time: '08:00',
        timezone: 'UTC',
        ...payload,
      },
    });

  it('creates the record from the template at each occurrence, as its owner', async () => {
    // A template is one create body of the record.
    expect((await schedule({ template: { title: 5 } })).statusCode).toBe(400);

    const made = await schedule({
      template: { title: 'Stand-up', status: 'done' },
    });
    expect(made.statusCode).toBe(201);
    await runNext(made.json().id as string);

    const list = await app.inject({
      method: 'GET',
      url: '/v1/test-items',
      headers: team.editor.headers,
    });
    const items = list.json().items as {
      title: string;
      status: string;
      ownerId: string;
    }[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: 'Stand-up',
      status: 'done',
      ownerId: `user:${team.editor.id}`,
    });
  });

  it('gives the record what its add-ons take from the template, as its create does', async () => {
    const made = await schedule({
      template: { title: 'Marked', marks: ['red', 'blue'] },
    });
    expect(made.statusCode, made.body).toBe(201);
    await runNext(made.json().id as string);
    const list = await app.inject({
      method: 'GET',
      url: '/v1/test-items?title=Marked',
      headers: team.editor.headers,
    });
    expect(list.json().items).toEqual([
      expect.objectContaining({ marks: ['blue', 'red'], lastMark: 'blue' }),
    ]);

    // What a create refuses of them, the schedule does when it is saved.
    expect(
      (await schedule({ template: { title: 'Marked', marks: 'red' } }))
        .statusCode,
    ).toBe(400);
  });

  it("asks the feature's policy, when a schedule is saved and at every occurrence", async () => {
    const made = await schedule({ template: { title: 'Policy' } });
    expect(made.statusCode).toBe(201);
    // A feature's own rule: the editor may no longer create test items.
    const refuse = vi
      .spyOn(app.get(TestItemPolicy), 'create')
      .mockResolvedValue(false);
    try {
      expect(
        (await schedule({ template: { title: 'Refused' } })).statusCode,
      ).toBe(400);
      await runNext(made.json().id as string);
    } finally {
      refuse.mockRestore();
    }
    expect(await state(made.json().id as string)).toMatchObject({
      status: 'ended',
      endReason: 'import_not_allowed',
    });
    expect(await titles()).not.toContain('Policy');
  });

  it('refuses a template whose record its owner may not create in that unit', async () => {
    const { person, unitIds } = await unitCreator(app, team, 2);
    // In two units, it would be in none.
    const refused = await schedule(
      { template: { title: 'Anywhere' } },
      person.headers,
    );
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json().code).toBe('unit_not_found');

    const made = await schedule(
      { template: { title: 'In the first', unitId: unitIds[0] } },
      person.headers,
    );
    expect(made.statusCode, made.body).toBe(201);
    await runNext(made.json().id as string);
    const list = await app.inject({
      method: 'GET',
      url: '/v1/test-items?limit=100',
      headers: person.headers,
    });
    expect(list.json().items).toContainEqual(
      expect.objectContaining({
        title: 'In the first',
        unitId: unitIds[0],
        ownerId: `user:${person.id}`,
      }),
    );
  });

  it('ends a schedule whose template sets a field its owner lost', async () => {
    const roleId = await inTenant(async () => {
      const [role] = await db()
        .insert(roles)
        .values({ name: 'Item makers' })
        .returning();
      await db()
        .insert(rolePermissions)
        .values(
          ['create', 'read'].map((action) => ({
            roleId: role!.id,
            subject: 'TestItem',
            action,
          })),
        );
      return role!.id;
    });
    const ana = await member(app, team.tenantId, [roleId]);
    const made = await schedule(
      { template: { title: 'Totals', body: 'Set by Ana' } },
      ana.headers,
    );
    expect(made.statusCode).toBe(201);
    // An administrator takes `body` out of her role.
    await inTenant(() =>
      db()
        .update(rolePermissions)
        .set({ fields: [] })
        .where(eq(rolePermissions.roleId, roleId)),
    );
    app.get(AccessService).invalidate(team.tenantId);
    await runNext(made.json().id as string);
    expect(await state(made.json().id as string)).toMatchObject({
      status: 'ended',
      endReason: 'import_not_allowed',
    });
    expect(await titles()).not.toContain('Totals');
  });
});
