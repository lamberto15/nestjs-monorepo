import { Injectable, Module } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { getDrizzleToken } from '@nestjs/drizzle';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import pg from 'pg';
import {
  accessModules,
  member,
  tenantWithAdmin,
} from '../../../test/access.js';
import { bootModules } from '../../../test/boot.js';
import {
  createRetentionItems,
  retentionItems,
} from '../../../test/fixtures/retention/retention-items.js';
import { captured, indexConditions } from '../../../test/query-plans.js';
import type { Database } from '../../core/database/database.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { definePermissions } from '../../iam/access/permissions.js';
import { auditLog } from '../../iam/audit/audit.tables.js';
import { HoldsModule } from '../../iam/holds/holds.module.js';
import { RecordPurge, type RecordPurger } from './record-purge.js';
import {
  RETENTION_EVENTS,
  type RetentionFilesReleasedEvent,
} from './retention.events.js';
import { RetentionModule } from './retention.module.js';
import { RetentionScheduler } from './retention.scheduler.js';
import { RETENTION_BATCH, RETENTION_QUEUE } from './retention.service.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.APP_ROLE = 'all';
  process.env.REDIS_PREFIX = `test-retention-${process.pid}-${Date.now()}`;
});

const DAY = 86_400_000;

/** What the module that owns the records provides: what refers to a purged record goes too. */
@RecordPurge({ subject: 'RetentionItem' })
@Injectable()
class ItemsPurger implements RecordPurger {
  readonly forgotten: string[] = [];

  forget(_subject: string, recordIds: readonly string[]) {
    this.forgotten.push(...recordIds);
    return Promise.resolve();
  }
}

@Module({
  imports: [
    // The records' subject, as their module declares it (a legal hold names it).
    AccessModule.forFeature(
      definePermissions({
        subjects: { RetentionItem: { actions: { read: [] } } },
      }),
    ),
    RetentionModule.forFeature({
      name: 'item',
      label: 'Items',
      subject: 'RetentionItem',
      table: retentionItems,
      ageColumn: retentionItems.createdAt,
      action: 'purge',
      defaultDays: 30,
      minDays: 7,
      files: [retentionItems.fileKey],
    }),
    RetentionModule.forFeature({
      name: 'item-body',
      label: 'Item bodies',
      subject: 'RetentionItem',
      table: retentionItems,
      ageColumn: retentionItems.createdAt,
      action: 'anonymise',
      defaultDays: 30,
      anonymise: {
        set: { body: null, fileKey: null },
        pending: isNotNull(retentionItems.body),
      },
      files: [retentionItems.fileKey],
    }),
    RetentionModule.forFeature({
      name: 'unit-item',
      label: 'Unit items',
      subject: 'RetentionItem',
      table: retentionItems,
      ageColumn: retentionItems.createdAt,
      unitColumn: retentionItems.unitId,
      action: 'purge',
      defaultDays: 30,
      minDays: 7,
    }),
  ],
  providers: [ItemsPurger],
})
class ItemsModule {}

type Headers = Record<string, string>;

describe('retention (e2e)', () => {
  let app: NestNodeApplication;
  let queue: Queue;
  let tenantId: string;
  let admin: Headers;
  let editor: Headers;
  const db = () => app.get<Database>(getDrizzleToken());
  const inTenant = <T>(id: string, work: () => Promise<T>) =>
    app.get(Tenancy).run(id, work);

  beforeAll(async () => {
    await createRetentionItems(process.env.DATABASE_OWNER_URL!);
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      HoldsModule,
      RetentionModule,
      ItemsModule,
    );
    queue = app.get(getQueueToken(RETENTION_QUEUE));
    await queue.obliterate({ force: true });
    const tenant = await tenantWithAdmin(app);
    tenantId = tenant.tenantId;
    admin = tenant.admin.headers;
    editor = (await member(app, tenantId, ['editor'])).headers;
  });
  afterAll(async () => {
    await queue.obliterate({ force: true });
    await app.close();
  });

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    headers: Headers,
    payload?: object,
  ) => app.inject({ method, url, headers, ...(payload && { payload }) });
  const setRule = (name: string, body: object, headers = admin) =>
    call('PUT', `/v1/retention/rules/${name}`, headers, body);
  const hold = (recordId: string) =>
    call('POST', '/v1/legal-holds', admin, {
      subject: 'RetentionItem',
      recordId,
      reason: 'Case 3',
    });

  /** Items of a tenant, `ageDays` old (`count` of them). */
  async function items(ageDays: number, count = 1, tenant = tenantId) {
    const rows = await inTenant(tenant, () =>
      db()
        .insert(retentionItems)
        .values(
          Array.from({ length: count }, () => ({
            body: 'secret',
            createdAt: new Date(Date.now() - ageDays * DAY),
          })),
        )
        .returning({ id: retentionItems.id }),
    );
    return rows.map((row) => row.id);
  }
  const rows = (ids: string[], tenant = tenantId) =>
    inTenant(tenant, () =>
      db()
        .select({ id: retentionItems.id, body: retentionItems.body })
        .from(retentionItems)
        .where(inArray(retentionItems.id, ids)),
    );
  const audited = (action: string, tenant = tenantId) =>
    inTenant(tenant, () =>
      db()
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.action, action))),
    );

  /** The scheduler's run and the worker's batches it queues, to the end. */
  /** Each call a night of its own: a night's jobs are queued once (their ids). */
  let night = 0;
  async function runRetention(again = false) {
    if (!again) night++;
    const queued = await app
      .get(RetentionScheduler)
      .run(new Date(Date.now() + night * DAY));
    await vi.waitFor(
      async () => {
        const counts = await queue.getJobCounts('waiting', 'active', 'delayed');
        expect(counts).toEqual({ waiting: 0, active: 0, delayed: 0 });
      },
      { timeout: 60_000, interval: 50 },
    );
    return queued;
  }
  const rule = async (name: string, headers = admin) =>
    (await call('GET', '/v1/retention/rules', headers))
      .json()
      .items.find((r: { name: string }) => r.name === name);

  it('lists the declared rules, off until the tenant turns one on, with its minimum', async () => {
    expect((await call('GET', '/v1/retention/rules', editor)).statusCode).toBe(
      403,
    );
    expect((await setRule('item', { enabled: true }, editor)).statusCode).toBe(
      403,
    );
    expect(await rule('item')).toMatchObject({
      subject: 'RetentionItem',
      action: 'purge',
      enabled: false,
      days: 30,
      defaultDays: 30,
      minDays: 7,
      lastRunAt: null,
    });

    const tooShort = await setRule('item', { enabled: true, days: 3 });
    expect(tooShort.statusCode).toBe(400);
    expect(tooShort.json().code).toBe('validation_failed');
    expect((await setRule('nope', { enabled: true })).statusCode).toBe(404);

    expect(
      (await setRule('item', { enabled: true, days: 60 })).json(),
    ).toMatchObject({ enabled: true, days: 60 });
    // Only the switch: the days stay.
    expect((await setRule('item', { enabled: false })).json()).toMatchObject({
      enabled: false,
      days: 60,
    });
    expect(
      (await audited('retention.policy-changed')).filter(
        (entry) => entry.targetId === 'item',
      ),
    ).toHaveLength(2);
    await setRule('item', { enabled: false, days: 30 });
  });

  it('previews what a run would take, and what a hold keeps, without changing anything', async () => {
    const [old, heldOld] = await items(40, 2);
    await items(5);
    await hold(heldOld!);

    const preview = await call(
      'GET',
      '/v1/retention/rules/item/preview',
      admin,
    );
    expect(preview.json()).toMatchObject({
      name: 'item',
      days: 30,
      due: 1,
      held: 1,
    });
    const wider = await call(
      'GET',
      '/v1/retention/rules/item/preview?days=7',
      admin,
    );
    expect(wider.json()).toMatchObject({ days: 7, due: 1, held: 1 });
    const narrow = await call(
      'GET',
      '/v1/retention/rules/item/preview?days=60',
      admin,
    );
    expect(narrow.json()).toMatchObject({ days: 60, due: 0, held: 0 });
    expect(
      (await call('GET', '/v1/retention/rules/item/preview?days=3', admin))
        .statusCode,
    ).toBe(400);
    expect(
      (await call('GET', '/v1/retention/rules/nope/preview', admin)).statusCode,
    ).toBe(404);
    expect(
      (await call('GET', '/v1/retention/rules/item/preview', editor))
        .statusCode,
    ).toBe(403);
    expect(await rows([old!, heldOld!])).toHaveLength(2);
  });

  it('purges the old records of an enabled rule on the queue, sparing the young and the held', async () => {
    const t = await tenantWithAdmin(app);
    const [old, heldOld] = await items(40, 2, t.tenantId);
    const [young] = await items(5, 1, t.tenantId);
    const placed = await call('POST', '/v1/legal-holds', t.admin.headers, {
      subject: 'RetentionItem',
      recordId: heldOld,
      reason: 'Case 3',
    });

    // Declared, not turned on: nothing is queued for this tenant, nothing goes.
    await runRetention();
    expect(await rows([old!, heldOld!, young!], t.tenantId)).toHaveLength(3);

    await setRule('item', { enabled: true }, t.admin.headers);
    expect(await runRetention()).toBe(1);
    expect(
      (await rows([old!, heldOld!, young!], t.tenantId))
        .map((r) => r.id)
        .sort(),
    ).toEqual([heldOld!, young!].sort());

    const purged = await audited('retention.purged', t.tenantId);
    expect(purged).toHaveLength(1);
    expect(purged[0]).toMatchObject({
      actor: 'system:retention',
      details: { rule: 'item', ids: [old], retentionDays: 30 },
    });
    expect(await rule('item', t.admin.headers)).toMatchObject({
      lastCount: 1,
      lastRunAt: expect.any(String),
    });
    // What refers to the purged record goes with it (@RecordPurge).
    expect(app.get(ItemsPurger).forgotten).toEqual([old]);

    // The hold ends; the next night it goes too.
    const hold = placed.json();
    await call(
      'POST',
      `/v1/legal-holds/${hold.id}/release`,
      t.admin.headers,
      {},
    );
    await runRetention();
    expect(
      (await rows([heldOld!, young!], t.tenantId)).map((r) => r.id),
    ).toEqual([young]);
    await setRule('item', { enabled: false }, t.admin.headers);
  });

  /** The keys retention lets go of while `work` runs. */
  async function released(work: () => Promise<unknown>) {
    const keys: string[] = [];
    const listener = (event: RetentionFilesReleasedEvent) =>
      keys.push(...event.keys);
    app.get(EventEmitter2).on(RETENTION_EVENTS.filesReleased, listener);
    try {
      await work();
    } finally {
      app.get(EventEmitter2).off(RETENTION_EVENTS.filesReleased, listener);
    }
    return keys.sort();
  }
  const withFile = (id: string, fileKey: string, tenant: string) =>
    inTenant(tenant, () =>
      db()
        .update(retentionItems)
        .set({ fileKey })
        .where(eq(retentionItems.id, id)),
    );

  it('lets go of the files purged rows named, but not one a row still names', async () => {
    const t = await tenantWithAdmin(app);
    const [alone, shared, heldOld, bare] = await items(40, 4, t.tenantId);
    const [young] = await items(5, 1, t.tenantId);
    await withFile(alone!, 'files/alone', t.tenantId);
    await withFile(shared!, 'files/shared', t.tenantId);
    await withFile(young!, 'files/shared', t.tenantId);
    await withFile(heldOld!, 'files/held', t.tenantId);
    await call('POST', '/v1/legal-holds', t.admin.headers, {
      subject: 'RetentionItem',
      recordId: heldOld,
      reason: 'Case 4',
    });

    await setRule('item', { enabled: true }, t.admin.headers);
    expect(await released(() => runRetention())).toEqual(['files/alone']);
    expect(
      (await rows([alone!, shared!, heldOld!, bare!, young!], t.tenantId))
        .map((r) => r.id)
        .sort(),
    ).toEqual([heldOld!, young!].sort());
    await setRule('item', { enabled: false }, t.admin.headers);
  });

  it('anonymises instead: the rows stay, what identifies is overwritten, once', async () => {
    const t = await tenantWithAdmin(app);
    const [old] = await items(40, 1, t.tenantId);
    const [young] = await items(5, 1, t.tenantId);
    await withFile(old!, 'files/old', t.tenantId);
    await setRule('item-body', { enabled: true }, t.admin.headers);
    // A `set` that empties the file's column lets go of the file.
    expect(await released(() => runRetention())).toEqual(['files/old']);
    const after = await rows([old!, young!], t.tenantId);
    expect(after.find((r) => r.id === old)?.body).toBeNull();
    expect(after.find((r) => r.id === young)?.body).toBe('secret');
    expect(await audited('retention.anonymised', t.tenantId)).toHaveLength(1);
    // Anonymised rows are no longer pending: the next night writes nothing.
    await runRetention();
    expect(await audited('retention.anonymised', t.tenantId)).toHaveLength(1);
    await setRule('item-body', { enabled: false }, t.admin.headers);
  });

  it('carries on past a full batch, and touches only the tenant that turned the rule on', async () => {
    const mine = await tenantWithAdmin(app);
    const theirs = await tenantWithAdmin(app);
    const many = await items(40, RETENTION_BATCH + 1, mine.tenantId);
    const [kept] = await items(40, 1, theirs.tenantId);
    await setRule('item', { enabled: true }, mine.admin.headers);
    await setRule('item', { enabled: false }, theirs.admin.headers);

    expect(await runRetention()).toBe(1); // this tenant's rule alone
    expect(await rows(many, mine.tenantId)).toHaveLength(0);
    expect(await rows([kept!], theirs.tenantId)).toHaveLength(1);
    expect(await audited('retention.purged', mine.tenantId)).toHaveLength(2);
    // The same night scheduled again (a retried scheduler) queues nothing new.
    await items(40, 1, mine.tenantId);
    await runRetention(true);
    expect(await audited('retention.purged', mine.tenantId)).toHaveLength(2);
    expect(await rule('item', mine.admin.headers)).toMatchObject({
      lastCount: RETENTION_BATCH + 1,
    });
    await setRule('item', { enabled: false }, mine.admin.headers);
  });

  it('supports per-unit overrides on rules with unitColumn without overlapping the tenant default', async () => {
    const t = await tenantWithAdmin(app);
    const makeUnit = async (name: string) => {
      const res = await call(
        'POST',
        '/v1/access/organizational-units',
        t.admin.headers,
        { name, type: 'team' },
      );
      expect(res.statusCode, res.body).toBe(201);
      return res.json().id as string;
    };
    const shortUnit = await makeUnit('Short retention');
    const exemptUnit = await makeUnit('Exempt unit');
    const defaultUnit = await makeUnit('Default unit');

    const insertItem = async (ageDays: number, unitId: string | null) => {
      const [row] = await inTenant(t.tenantId, () =>
        db()
          .insert(retentionItems)
          .values({
            body: 'unit-test',
            unitId,
            createdAt: new Date(Date.now() - ageDays * DAY),
          })
          .returning({ id: retentionItems.id }),
      );
      return row!.id;
    };

    // Rule without unitColumn refuses unit override routes (400).
    expect(
      (
        await call(
          'PUT',
          `/v1/retention/rules/item/units/${shortUnit}`,
          t.admin.headers,
          { enabled: true, days: 10 },
        )
      ).statusCode,
    ).toBe(400);
    expect(await rule('item', t.admin.headers)).toMatchObject({
      supportsUnits: false,
    });
    expect(await rule('unit-item', t.admin.headers)).toMatchObject({
      supportsUnits: true,
    });

    // Tenant default: 40 days enabled (the rule's own default is 30).
    // shortUnit: 10 days enabled (purges 15d old, spares 5d old).
    // exemptUnit: disabled (spares 45d old even though tenant default is enabled).
    // defaultUnit & unitless: follow tenant default (purges 45d old, spares 15d old).
    await setRule('unit-item', { enabled: true, days: 40 }, t.admin.headers);
    expect(
      (
        await call(
          'PUT',
          `/v1/retention/rules/unit-item/units/${shortUnit}`,
          t.admin.headers,
          { enabled: true, days: 10 },
        )
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await call(
          'PUT',
          `/v1/retention/rules/unit-item/units/${exemptUnit}`,
          t.admin.headers,
          { enabled: false, days: 30 },
        )
      ).statusCode,
    ).toBe(200);

    const shortDue = await insertItem(15, shortUnit);
    const shortYoung = await insertItem(5, shortUnit);
    const exemptOld = await insertItem(45, exemptUnit);
    const defaultDue = await insertItem(45, defaultUnit);
    const defaultYoung = await insertItem(15, defaultUnit);
    const unitlessDue = await insertItem(45, null);

    // Preview for shortUnit sees only its own due row; a unit without an
    // override is previewed under the tenant's days; tenant preview sees only
    // un-overridden units.
    expect(
      (
        await call(
          'GET',
          `/v1/retention/rules/unit-item/preview?unitId=${defaultUnit}`,
          t.admin.headers,
        )
      ).json(),
    ).toMatchObject({ days: 40, due: 1, held: 0 });
    expect(
      (
        await call(
          'GET',
          `/v1/retention/rules/unit-item/preview?unitId=${shortUnit}`,
          t.admin.headers,
        )
      ).json(),
    ).toMatchObject({ days: 10, due: 1, held: 0 });
    expect(
      (
        await call(
          'GET',
          '/v1/retention/rules/unit-item/preview',
          t.admin.headers,
        )
      ).json(),
    ).toMatchObject({ days: 40, due: 2, held: 0 });

    const listed = await call(
      'GET',
      '/v1/retention/rules/unit-item/units',
      t.admin.headers,
    );
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items).toHaveLength(2);

    await runRetention();

    const remaining = (
      await rows(
        [
          shortDue,
          shortYoung,
          exemptOld,
          defaultDue,
          defaultYoung,
          unitlessDue,
        ],
        t.tenantId,
      )
    )
      .map((r) => r.id)
      .sort();
    expect(remaining).toEqual([shortYoung, exemptOld, defaultYoung].sort());

    // Removing the exempt override puts exemptOld back under the tenant default.
    expect(
      (
        await call(
          'DELETE',
          `/v1/retention/rules/unit-item/units/${exemptUnit}`,
          t.admin.headers,
        )
      ).statusCode,
    ).toBe(204);
    await runRetention();
    expect(
      (await rows([shortYoung, exemptOld, defaultYoung], t.tenantId))
        .map((r) => r.id)
        .sort(),
    ).toEqual([shortYoung, defaultYoung].sort());

    await setRule('unit-item', { enabled: false }, t.admin.headers);
    await call(
      'DELETE',
      `/v1/retention/rules/unit-item/units/${shortUnit}`,
      t.admin.headers,
    );
  });

  it('seeks the due rows by their age, however many the statistics say there are', async () => {
    const t = await tenantWithAdmin(app);
    await items(40, 1_500, t.tenantId);
    await items(5, 3_500, t.tenantId);
    const owner = new pg.Client(process.env.DATABASE_OWNER_URL);
    await owner.connect();
    await owner.query('analyze e2e_retention_items').finally(() => owner.end());
    await setRule('item', { enabled: true }, t.admin.headers);

    const batches = (await captured(() => runRetention())).filter(({ text }) =>
      /e2e_retention_items.* for update skip locked/s.test(text),
    );
    // Three full batches and the one that finds no more.
    expect(batches).toHaveLength(4);
    const sought = await indexConditions(batches, [process.env.DATABASE_URL!]);
    expect(
      sought.filter((condition) => condition.includes('created_at <')),
    ).toHaveLength(4);
    await setRule('item', { enabled: false }, t.admin.headers);
  });
});
