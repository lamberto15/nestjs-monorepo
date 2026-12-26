import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { TransactionHost } from '@nestjs-cls/transactional';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { member } from '../../../test/access.js';
import { apiClient } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import { TestItemPolicy } from '../../../test/fixtures/test-items/test-item.policy.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import {
  createTestItem,
  grantedTitles,
  type Headers,
  readerWithoutTitles,
  recordsTenant,
  testItemModules,
} from '../../../test/records.js';
import { deliverWebhooks, webhookReceiver } from '../../../test/webhooks.js';
import type { Database } from '../../core/database/database.js';
import { MAIL_QUEUE } from '../../core/mail/mail.queue.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { rolePermissions, roles } from '../../iam/access/access.tables.js';
import { auditLog } from '../../iam/audit/audit.tables.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { UsersRepository } from '../../iam/auth/users.repository.js';
import { notifications } from '../notifications/notifications.tables.js';
import { PUSH_QUEUE } from '../notifications/notifications.push.js';
import { Records } from '../records/records.service.js';
import { WebhooksModule } from '../webhooks/webhooks.module.js';
import { AutomationsModule } from './automations.module.js';
import { AutomationRunRetentionJob } from './automations.retention.job.js';
import { automationRules, automationRuns } from './automations.tables.js';
import {
  AutomationsService,
  MAX_ACTIVE_RULES,
  MAX_FAILURES,
  MAX_RUNS_PER_DAY,
  MAX_RUNS_PER_HOUR,
} from './automations.service.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    IDEMPOTENCY: 'optional',
    OUTBOX_RELAY: 'off',
    WEBHOOKS_WORKER: 'off',
    WEBHOOKS_ALLOW_LOOPBACK: 'on',
    MAIL_TRANSPORT: 'memory',
    APP_ROLE: 'all',
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    REDIS_PREFIX: `test-automations-${process.pid}-${Date.now()}`,
  });
});

type Rule = Record<string, unknown> & { id: string };

describe('automation rules (e2e)', () => {
  let app: NestNodeApplication;
  let team: Awaited<ReturnType<typeof recordsTenant>>;
  const db = () => app.get<Database>(getDrizzleToken());
  const inTenant = <T>(work: () => Promise<T>) =>
    app.get(Tenancy).run(team.tenantId, work);
  const call = (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    payload?: object,
    headers: Headers = team.admin.headers,
  ) => app.inject({ method, url, headers, ...(payload && { payload }) });
  /** Runs what the committed writes published: the rules' runs. */
  const run = () => app.get(OutboxRelay).runOnce();
  const halfAnHourLater = async (work: () => Promise<unknown>) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 31 * 60_000);
      await work();
    } finally {
      vi.useRealTimers();
    }
  };
  const item = (body: object, headers = team.admin.headers) =>
    createTestItem(app, headers, { body: 'Text', ...body });
  const read = async (id: string) =>
    (await call('GET', `/v1/test-items/${id}`)).json<Record<string, unknown>>();
  const rule = async (body: object) => {
    const created = await call('POST', '/v1/automation-rules', {
      name: `Rule ${randomUUID().slice(0, 6)}`,
      subject: 'TestItem',
      trigger: 'created',
      ...body,
    });
    expect(created.statusCode).toBe(201);
    return created.json<Rule>();
  };
  const activate = async (id: string, version = 1) => {
    const active = await call('POST', `/v1/automation-rules/${id}/activate`, {
      version,
    });
    expect(active.statusCode).toBe(200);
    return active.json<Rule>();
  };
  /** `first` done and not committed until `second` waits for it; `second`'s answer. */
  const race = async <T>(
    first: (admin: UserPrincipal) => Promise<unknown>,
    second: () => Promise<T>,
  ) => {
    const admin = (await app
      .get(UsersRepository)
      .inTenant(team.admin.id, team.tenantId))!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let done!: () => void;
    const ready = new Promise<void>((resolve) => (done = resolve));
    const committed = inTenant(() =>
      app.get(TransactionHost).withTransaction(async () => {
        await first(admin);
        done();
        await held;
      }),
    );
    await Promise.race([ready, committed]);
    const answer = second();
    await vi
      .waitFor(async () => {
        const waiting = await db()
          .select({ pid: sql`pid` })
          .from(sql`pg_stat_activity`)
          .where(
            sql`datname = current_database() and wait_event_type = 'Lock'`,
          );
        expect(waiting).not.toEqual([]);
      }, 5000)
      .finally(release);
    await committed;
    return answer;
  };
  const runsOf = async (id: string, query = '') =>
    (await call('GET', `/v1/automation-rules/${id}/runs${query}`)).json<{
      items: Record<string, unknown>[];
    }>().items;
  const status = async (id: string) =>
    (await call('GET', `/v1/automation-rules/${id}`)).json<Rule>();
  /** Runs the rule did earlier: `count` of them, `minutes` ago, each on a record of its own or all on one. */
  const did = (
    ruleId: string,
    count: number,
    minutes: number,
    recordId?: string,
  ) =>
    inTenant(() =>
      db()
        .insert(automationRuns)
        .values(
          Array.from({ length: count }, () => ({
            ruleId,
            ruleVersion: 1,
            recordId: recordId ?? randomUUID(),
            status: 'succeeded' as const,
            actions: [],
            createdAt: new Date(Date.now() - minutes * 60_000),
          })),
        ),
    );
  /** Who was told that a rule was switched off, and why. */
  const switchedOff = () =>
    inTenant(() =>
      db()
        .select({ to: notifications.recipient, data: notifications.data })
        .from(notifications)
        .where(eq(notifications.type, 'automation.disabled')),
    );
  const audit = (targetId: string) =>
    inTenant(() =>
      db().select().from(auditLog).where(eq(auditLog.targetId, targetId)),
    );

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      QueuesModule,
      WebhooksModule,
      AutomationsModule,
      testItemsModule({
        imports: [AutomationsModule.forRecord(TEST_ITEM), grantedTitles()],
      }),
    );
  });
  beforeEach(async () => {
    team = await recordsTenant(app);
  });
  afterAll(async () => {
    if (!app) return;
    for (const name of [MAIL_QUEUE, PUSH_QUEUE]) {
      await app.get<Queue>(getQueueToken(name)).obliterate({ force: true });
    }
    await app.close();
  });

  it('simulates without effects, then runs the same actions once activated, never on its own writes', async () => {
    const definition = {
      subject: 'TestItem',
      trigger: 'created',
      condition: "status == 'done'",
      actions: [
        { type: 'setField', field: 'body', value: 'Escalated' },
        { type: 'notify', userIds: [team.admin.id] },
      ],
    };
    const matching = await item({ title: 'An urgent thing', status: 'done' });
    await item({ title: 'A calm thing' });

    const simulated = await call('POST', '/v1/automation-rules/simulate', {
      ...definition,
      limit: 10,
    });
    expect(simulated.statusCode).toBe(200);
    expect(simulated.json()).toEqual({
      subject: 'TestItem',
      limit: 10,
      matched: 1,
      truncated: false,
      triggerSimulated: true,
      matches: [
        {
          recordId: matching.id,
          title: 'An urgent thing',
          actions: [
            {
              type: 'setField',
              allowed: true,
              reason: null,
              detail: 'body = "Escalated"',
            },
            { type: 'notify', allowed: true, reason: null, detail: '1 of 1' },
          ],
        },
      ],
    });
    expect((await read(matching.id)).body).toBe('Text');

    const created = await rule({ name: 'Escalate done items', ...definition });
    expect(created).toMatchObject({ status: 'draft', version: 1, owner: null });
    // A draft runs nothing.
    await item({ status: 'done' });
    await run();
    expect(await runsOf(created.id)).toEqual([]);

    expect(await activate(created.id)).toMatchObject({
      status: 'active',
      owner: `user:${team.admin.id}`,
    });
    // A rule on the field the first one sets: the first one's write must not start it.
    const loop = await rule({
      trigger: 'updated',
      field: 'body',
      actions: [{ type: 'setField', field: 'body', value: 'Again' }],
    });
    await activate(loop.id);

    const target = await item({ title: 'Done now', status: 'done' });
    const calm = await item({ title: 'Calm' });
    await run();
    await run(); // anything the actions published (no rule: no loop)

    expect((await read(target.id)).body).toBe('Escalated');
    expect((await read(calm.id)).body).toBe('Text');
    const runs = await runsOf(created.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      recordId: target.id,
      ruleVersion: 1,
      status: 'succeeded',
      error: null,
    });
    // What the run did is what the simulation showed.
    expect(runs[0]!.actions).toEqual([
      {
        type: 'setField',
        allowed: true,
        reason: null,
        detail: 'body = "Escalated"',
      },
      { type: 'notify', allowed: true, reason: null, detail: '1 of 1' },
    ]);
    expect(await runsOf(loop.id)).toEqual([]);
    const told = await inTenant(() =>
      db()
        .select({ data: notifications.data })
        .from(notifications)
        .where(eq(notifications.type, 'automation.notified')),
    );
    expect(told.map((n) => n.data)).toEqual([
      expect.objectContaining({
        rule: 'Escalate done items',
        recordId: target.id,
        title: 'Done now',
      }),
    ]);
    // Audited as the owner, as their own change.
    expect((await audit(target.id)).map((e) => [e.action, e.actor])).toEqual(
      expect.arrayContaining([['testItem.updated', `user:${team.admin.id}`]]),
    );

    // A change of what it does: a new version, a draft until activated again.
    const changed = await call('PATCH', `/v1/automation-rules/${created.id}`, {
      condition: "status == 'draft'",
    });
    expect(changed.json()).toMatchObject({ status: 'draft', version: 2 });
    expect((await audit(created.id)).map((e) => e.action).sort()).toEqual([
      'automation-rule.activated',
      'automation-rule.created',
      'automation-rule.updated',
    ]);
  });

  it('names the record by its title only to the people told who may read it', async () => {
    const reader = await readerWithoutTitles(app, team);
    const { id } = await rule({
      actions: [{ type: 'notify', userIds: [team.viewer.id, reader.id] }],
    });
    await activate(id);
    await item({ title: 'Secret merger' });
    await run();
    expect((await runsOf(id))[0]).toMatchObject({
      status: 'succeeded',
      actions: [{ detail: '2 of 2' }],
    });
    const told = async ({ headers }: { headers: Headers }) =>
      (await call('GET', '/v1/notifications', undefined, headers)).body;
    expect(await told(team.viewer)).toContain('Secret merger');
    const reading = await told(reader);
    expect(reading).toContain('"title":"test item"');
    expect(reading).not.toContain('Secret merger');
  });

  it('runs an update rule only when its field changed', async () => {
    const watching = await rule({
      trigger: 'updated',
      field: 'status',
      actions: [{ type: 'setField', field: 'title', value: 'Moved' }],
    });
    await activate(watching.id);
    const record = await item({ title: 'Still' });
    const patch = (payload: object) =>
      call('PATCH', `/v1/test-items/${record.id}`, payload);
    expect((await patch({ body: 'Other' })).statusCode).toBe(200);
    await run();
    expect((await read(record.id)).title).toBe('Still');
    expect((await patch({ status: 'done' })).statusCode).toBe(200);
    await run();
    expect((await read(record.id)).title).toBe('Moved');
    expect(await runsOf(watching.id)).toHaveLength(1);
  });

  it("asks the feature's policy, as the record's routes do: no change to a record it refuses", async () => {
    const policy = app.get(TestItemPolicy);
    const update = policy.update.bind(policy);
    // A feature's own rule: a done item is closed to changes.
    const closed = vi
      .spyOn(policy, 'update')
      .mockImplementation((user, row) =>
        row?.status === 'done' ? Promise.resolve(false) : update(user, row),
      );
    try {
      const setting = await rule({
        actions: [{ type: 'setField', field: 'body', value: 'Changed' }],
      });
      await activate(setting.id);
      const done = await item({ status: 'done' });
      const open = await item({});
      expect(
        (await call('PATCH', `/v1/test-items/${done.id}`, { body: 'x' }))
          .statusCode,
      ).toBe(403);
      await run();
      expect((await read(done.id)).body).toBe('Text');
      expect((await read(open.id)).body).toBe('Changed');
      expect(await runsOf(setting.id, '?status=failed')).toEqual([
        expect.objectContaining({
          recordId: done.id,
          error: 'setField: forbidden',
        }),
      ]);
      // Closed records are no fault of the rule: however many, it stays on.
      for (let i = 0; i < MAX_FAILURES; i++) await item({ status: 'done' });
      await run();
      expect(await runsOf(setting.id, '?status=failed')).toHaveLength(
        MAX_FAILURES + 1,
      );
      expect(await status(setting.id)).toMatchObject({
        status: 'active',
        lastStatus: 'failed',
        failures: 0,
      });
      expect(await switchedOff()).toEqual([]);
      // Its owner may change no record any more: that is.
      closed.mockResolvedValue(false);
      for (let i = 0; i < MAX_FAILURES; i++) {
        await item({});
        await run();
      }
      expect(await status(setting.id)).toMatchObject({
        status: 'disabled',
        disabledReason: 'failing',
      });
    } finally {
      closed.mockRestore();
    }
  });

  it('counts a refused write as a failure of the rule when its value was refused, not when the record was', async () => {
    const { store } = app.get(Records).of('TestItem');
    const update = vi.spyOn(store, 'update');
    try {
      const setting = await rule({
        actions: [{ type: 'setField', field: 'body', value: 'Changed' }],
      });
      await activate(setting.id);
      const fail = async (error: Error) => {
        update.mockRejectedValue(error);
        for (let i = 0; i < MAX_FAILURES; i++) {
          await item({});
          await run();
        }
        return status(setting.id);
      };
      expect(
        await fail(new ConflictException('An approval is pending.')),
      ).toMatchObject({ status: 'active', lastStatus: 'failed', failures: 0 });
      expect(
        await fail(new BadRequestException('No such choice.')),
      ).toMatchObject({ status: 'disabled', disabledReason: 'failing' });
    } finally {
      update.mockRestore();
    }
  });

  it('keeps failed runs visible, disables a failing rule and tells its owner, and stops a disabled one', async () => {
    // A member who doesn't exist: nobody may be told.
    const failing = await rule({
      name: 'Tell nobody',
      actions: [{ type: 'notify', userIds: [randomUUID()] }],
    });
    await activate(failing.id);
    for (let i = 0; i < 5; i++) {
      await item({ title: `Item ${i}` });
      await run();
    }
    expect(
      (await call('GET', `/v1/automation-rules/${failing.id}`)).json(),
    ).toMatchObject({
      status: 'disabled',
      disabledReason: 'failing',
      lastStatus: 'failed',
      failures: 5,
    });
    const failed = await runsOf(failing.id, '?status=failed');
    expect(failed).toHaveLength(5);
    expect(failed[0]).toMatchObject({
      error: 'notify: no_recipient',
      actions: [{ type: 'notify', allowed: false, reason: 'no_recipient' }],
    });
    expect(
      (await audit(failing.id)).find(
        (e) => e.action === 'automation-rule.disabled',
      ),
    ).toMatchObject({
      actor: 'system:automations',
      details: { reason: 'failing' },
    });

    expect(await switchedOff()).toEqual([
      {
        to: `user:${team.admin.id}`,
        data: {
          ruleId: failing.id,
          rule: 'Tell nobody',
          reason: 'it failed 5 times in a row (its runs say why)',
        },
      },
    ]);

    // Disabled by hand: queued runs find it disabled and do nothing.
    const other = await rule({
      actions: [{ type: 'setField', field: 'body', value: 'Changed' }],
    });
    await activate(other.id);
    const queued = await item({ title: 'Queued' });
    expect(
      (await call('POST', `/v1/automation-rules/${other.id}/disable`)).json(),
    ).toMatchObject({ status: 'disabled', disabledReason: 'manual' });
    await run();
    expect((await read(queued.id)).body).toBe('Text');
    expect(await runsOf(other.id)).toEqual([]);
    // Who does it themselves isn't told; the owner is when someone else does.
    expect(await switchedOff()).toHaveLength(1);
    await activate(other.id);
    const { headers } = await member(app, team.tenantId, ['administrator']);
    const url = `/v1/automation-rules/${other.id}/disable`;
    expect((await call('POST', url, undefined, headers)).statusCode).toBe(200);
    expect((await switchedOff()).at(-1)).toMatchObject({
      to: `user:${team.admin.id}`,
      data: { ruleId: other.id, reason: 'someone switched it off' },
    });
  });

  it('lets the runs past the hourly limit wait for their turn, in order, and the rule stays on', async () => {
    const setting = await rule({
      condition: "status == 'done'",
      actions: [{ type: 'setField', field: 'body', value: 'Changed' }],
    });
    await activate(setting.id);
    await did(setting.id, MAX_RUNS_PER_HOUR, 30);
    const late = await item({ status: 'done' });
    await run();
    const later = await item({ status: 'done' });
    await run();
    expect((await read(late.id)).body).toBe('Text');
    expect(await runsOf(setting.id, '?status=failed')).toEqual([]);
    expect(await status(setting.id)).toMatchObject({
      status: 'active',
      failures: 0,
    });
    // The hour has room then: they run, the first one first.
    await halfAnHourLater(run);
    expect((await read(late.id)).body).toBe('Changed');
    expect((await read(later.id)).body).toBe('Changed');
    expect(
      (await runsOf(setting.id)).slice(0, 2).map((r) => r.recordId),
    ).toEqual([later.id, late.id]);
  });

  it('drops the runs that wait once the rule is switched off, also when it is on again', async () => {
    const setting = await rule({
      condition: "status == 'done'",
      actions: [{ type: 'setField', field: 'body', value: 'Changed' }],
    });
    await activate(setting.id);
    await did(setting.id, MAX_RUNS_PER_HOUR, 30);
    const before = await item({ status: 'done' });
    await run();
    await call('POST', `/v1/automation-rules/${setting.id}/disable`);
    await activate(setting.id);
    const after = await item({ status: 'done' });
    await run();
    await halfAnHourLater(run);
    expect((await read(before.id)).body).toBe('Text');
    expect((await read(after.id)).body).toBe('Changed');
  });

  it('ends a rule that feeds itself through another system, and keeps it in the log', async () => {
    const setting = await rule({
      actions: [{ type: 'setField', field: 'body', value: 'Changed' }],
      trigger: 'updated',
      field: 'title',
    });
    await activate(setting.id);
    const change = async (id: string) => {
      await call('PATCH', `/v1/test-items/${id}`, { title: randomUUID() });
      await run();
      return (await runsOf(setting.id, `?recordId=${id}`)).slice(0, 1);
    };
    const refused = expect.objectContaining({
      status: 'failed',
      error: 'run_limit',
    }) as unknown;
    const [looping, other] = [await item({}), await item({})];
    // One record took the whole hour: its next run isn't done. Another's waits.
    await did(setting.id, MAX_RUNS_PER_HOUR, 5, looping.id);
    expect(await change(looping.id)).toEqual([refused]);
    expect(await change(other.id)).toEqual([]);
    // The day is full too: that ends one that writes a new record each time.
    await did(setting.id, MAX_RUNS_PER_DAY - MAX_RUNS_PER_HOUR, 300);
    expect(await change(other.id)).toEqual([refused]);
    expect(await status(setting.id)).toMatchObject({
      status: 'active',
      failures: 0,
    });
  });

  it('refuses what it should: no permission, a bad definition, a condition on a hidden field', async () => {
    const editor = team.editor.headers;
    expect(
      (await call('GET', '/v1/automation-rules', undefined, editor)).statusCode,
    ).toBe(403);
    expect(
      (
        await call(
          'POST',
          '/v1/automation-rules/simulate',
          {
            subject: 'TestItem',
            trigger: 'created',
            actions: [{ type: 'webhook' }],
          },
          editor,
        )
      ).statusCode,
    ).toBe(403);

    const paths = async (body: object) => {
      const refused = await call('POST', '/v1/automation-rules', {
        name: 'Bad',
        subject: 'TestItem',
        trigger: 'created',
        actions: [{ type: 'setField', field: 'title', value: 'x' }],
        ...body,
      });
      expect(refused.statusCode).toBe(400);
      return refused
        .json<{ errors: { path: string }[] }>()
        .errors.map((e) => e.path);
    };
    expect(await paths({ subject: 'Nope' })).toEqual(['subject']);
    expect(await paths({ field: 'title' })).toEqual(['field']);
    expect(await paths({ condition: 'nope == 1' })).toEqual(['condition']);
    expect(await paths({ condition: 'title' })).toEqual(['condition']);
    expect(
      await paths({
        actions: [{ type: 'setField', field: 'parentId', value: 'x' }],
      }),
    ).toEqual(['actions.0.field']);
    expect(
      await paths({
        actions: [{ type: 'setField', field: 'status', value: 'nope' }],
      }),
    ).toEqual(['actions.0.value']);
    expect(await paths({ actions: [{ type: 'teleport' }] })).toEqual([
      'actions.0.type',
    ]);
    expect(await paths({ actions: [{ type: 'notify' }] })).toEqual([
      'actions.0.userIds',
    ]);

    // Someone who configures rules but may not read test items' bodies.
    const roleId = await inTenant(async () => {
      const [role] = await db()
        .insert(roles)
        .values({ name: 'Rules without bodies' })
        .returning();
      await db()
        .insert(rolePermissions)
        .values([
          {
            roleId: role!.id,
            subject: 'AutomationRule',
            action: 'read',
            conditions: [],
          },
          {
            roleId: role!.id,
            subject: 'AutomationRule',
            action: 'configure',
            conditions: [],
          },
          {
            roleId: role!.id,
            subject: 'TestItem',
            action: 'read',
            conditions: [],
            fields: ['title'],
          },
        ]);
      return role!.id;
    });
    const narrow = await member(app, team.tenantId, [roleId]);
    const definition = {
      name: 'Narrow',
      subject: 'TestItem',
      trigger: 'created',
      actions: [{ type: 'webhook' }],
    };
    const hidden = await call(
      'POST',
      '/v1/automation-rules',
      { ...definition, condition: "body == 'x'" },
      narrow.headers,
    );
    expect(hidden.statusCode).toBe(403);
    expect(hidden.json()).toMatchObject({
      code: 'field_forbidden',
      fields: ['body'],
    });
    expect(
      (
        await call(
          'POST',
          '/v1/automation-rules',
          { ...definition, condition: "title == 'x'" },
          narrow.headers,
        )
      ).statusCode,
    ).toBe(201);

    const subjects = await call('GET', '/v1/automation-rules/subjects');
    const testItem = subjects
      .json<{
        items: {
          subject: string;
          actions: { type: string; fields?: string[] }[];
        }[];
      }>()
      .items.find((s) => s.subject === 'TestItem');
    expect(testItem?.actions.map((a) => a.type)).toEqual([
      'notify',
      'setField',
      'webhook',
    ]);
    const settable = testItem?.actions.find(
      (a) => a.type === 'setField',
    )?.fields;
    expect(settable).toEqual(
      expect.arrayContaining(['title', 'body', 'status']),
    );
    expect(settable).not.toContain('parentId');
    expect(settable).not.toContain('words');
  });

  it('sends the webhook to the API clients subscribed that may read the record', async () => {
    const receiver = await webhookReceiver();
    try {
      const client = await apiClient(app, team.tenantId);
      const endpoint = await call(
        'POST',
        '/v1/webhook-endpoints',
        { url: receiver.url, eventTypes: ['testItem.automation-matched'] },
        client.headers,
      );
      expect(endpoint.statusCode).toBe(201);
      const hook = await rule({
        name: 'Tell systems',
        actions: [{ type: 'webhook' }],
      });
      await activate(hook.id);
      // The client's own record (it reads its own), and the admin's (it may not).
      const own = await item({ title: 'From the client' }, client.headers);
      await item({ title: "The admin's" });
      await run();
      await deliverWebhooks(app);
      expect(receiver.received.map((r) => r.body.type)).toEqual([
        'testItem.automation-matched',
      ]);
      expect(receiver.received[0]!.body.data).toMatchObject({
        id: own.id,
        title: 'From the client',
        automationRule: { id: hook.id, name: 'Tell systems' },
      });
      expect((await runsOf(hook.id)).map((r) => r.status)).toEqual([
        'succeeded',
        'succeeded',
      ]);
    } finally {
      await receiver.close();
    }
  });

  it('deletes runs older than AUTOMATIONS_RUN_RETENTION_DAYS every night, and keeps recent ones', async () => {
    const { id } = await rule({
      actions: [{ type: 'setField', field: 'body', value: 'X' }],
    });
    const recordId = randomUUID();
    const values = (createdAt: Date) => ({
      ruleId: id,
      ruleVersion: 1,
      recordId,
      status: 'succeeded' as const,
      actions: [],
      createdAt,
    });
    const now = new Date();
    const [old, recent] = await inTenant(() =>
      db()
        .insert(automationRuns)
        .values([
          values(new Date(now.getTime() - 91 * 86_400_000)),
          values(new Date(now.getTime() - 89 * 86_400_000)),
        ])
        .returning({ id: automationRuns.id }),
    );
    expect(
      await app.get(AutomationRunRetentionJob).run(now),
    ).toBeGreaterThanOrEqual(1);
    const left = await inTenant(() =>
      db()
        .select({ id: automationRuns.id })
        .from(automationRuns)
        .where(eq(automationRuns.recordId, recordId)),
    );
    expect(left).toEqual([recent]);
    expect(left).not.toContainEqual(old);
  });

  it('activates only the version the person looked at, also when a change of it races', async () => {
    const actions = (value: string) => [
      { type: 'setField', field: 'body', value },
    ];
    const { id } = await rule({ actions: actions('One') });
    const url = `/v1/automation-rules/${id}`;
    const activating = (version?: number) =>
      call('POST', `${url}/activate`, { version });
    const now = async () => (await call('GET', url)).json<Rule>();
    const change = (value: string) => (admin: UserPrincipal) =>
      app
        .get(AutomationsService)
        .update(admin, id, { actions: actions(value) });

    expect((await activating()).statusCode).toBe(400);
    // Changed while they activate what they saw: nothing is activated.
    const late = await race(change('Two'), () => activating(1));
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'automation_changed' });
    expect(await now()).toMatchObject({ status: 'draft', version: 2 });
    expect((await activating(1)).statusCode).toBe(409);

    // Activated while someone changes it: the change is a draft, as ever.
    const changed = await race(
      (admin) =>
        app.get(AutomationsService).activate(admin, id, { version: 2 }),
      () => call('PATCH', url, { actions: actions('Three') }),
    );
    expect(changed.statusCode).toBe(200);
    expect(await now()).toMatchObject({ status: 'draft', version: 3 });
    expect(await activate(id, 3)).toMatchObject({ status: 'active' });
  });

  it('keeps to MAX_ACTIVE_RULES when two activations race', async () => {
    const notify = { actions: [{ type: 'notify', userIds: [team.admin.id] }] };
    for (let i = 0; i < MAX_ACTIVE_RULES - 1; i++) {
      await activate((await rule(notify)).id);
    }
    const [first, second] = [await rule(notify), await rule(notify)];
    const racing = await race(
      (admin) =>
        app.get(AutomationsService).activate(admin, first.id, { version: 1 }),
      () =>
        call('POST', `/v1/automation-rules/${second.id}/activate`, {
          version: 1,
        }),
    );
    expect(racing.statusCode).toBe(400);
    const active = await inTenant(() =>
      db()
        .select({ id: automationRules.id })
        .from(automationRules)
        .where(eq(automationRules.status, 'active')),
    );
    expect(active).toHaveLength(MAX_ACTIVE_RULES);
  });
});
