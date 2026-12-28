import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Module } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { OutboxInbox, OutboxRelay } from '@nestjs/outbox';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { z } from 'zod';
import { bootModules } from '../../../test/boot.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import {
  createTestItem,
  type Member,
  recordsTenant,
  testItemModules,
} from '../../../test/records.js';
import { defineEvent, Events } from '../../core/outbox/events.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { definePermissions } from '../../iam/access/permissions.js';
import { WebhookCatalog } from '../webhooks/webhook-catalog.js';
import { WebhooksModule } from '../webhooks/webhooks.module.js';
import { FeedRetentionJob } from './feed-retention.job.js';
import { FeedModule } from './feed.module.js';
import { FeedRepository } from './feed.repository.js';
import { FeedService } from './feed.service.js';

const customBuilt = defineEvent<{ code: string }>('custom.built');
const customHidden = defineEvent<{ code: string }>('custom.hidden');

@Module({
  imports: [
    AccessModule.forFeature(
      definePermissions({
        subjects: { CustomEvent: { actions: { read: [] } } },
        seedRoles: [
          {
            key: 'viewer',
            permissions: [
              { subject: 'CustomEvent', action: 'read', conditions: [] },
            ],
          },
        ],
      }),
    ),
    WebhooksModule.forFeature([
      {
        event: customBuilt,
        subject: 'CustomEvent',
        description: 'Built from outbox metadata.',
        data: z.object({
          code: z.string(),
          eventId: z.string(),
          at: z.string(),
        }),
        build: (payload: { code: string }, meta) => ({
          code: payload.code,
          eventId: meta.id,
          at: meta.occurredAt.toISOString(),
        }),
      },
      {
        event: customHidden,
        subject: 'CustomEvent',
        description: 'Webhook only, never in feed.',
        data: z.object({ code: z.string() }),
        feed: false,
      },
    ]),
  ],
})
class CustomFeedEventsModule {}

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.IDEMPOTENCY = 'optional';
  process.env.OUTBOX_RELAY = 'off';
  process.env.WEBHOOKS_WORKER = 'off';
  process.env.DATA_ENCRYPTION_KEYS =
    'ZmFrZS10ZXN0LWtleS1mb3ItZmVlZC1lMmUtMDAwMDAx';
  process.env.REDIS_PREFIX = `test-feed-${process.pid}-${Date.now()}`;
});

interface FeedPage {
  items: {
    id: string;
    cursor: string;
    type: string;
    subject: string;
    data: Record<string, unknown>;
  }[];
  nextCursor: string;
  hasMore: boolean;
}

describe('the event feed (e2e)', () => {
  let app: NestNodeApplication;
  let team: Awaited<ReturnType<typeof recordsTenant>>;

  const read = (who: Member, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/feed${query}`,
      headers: who.headers,
    });
  const page = async (who: Member, query = '') => {
    const response = await read(who, query);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<FeedPage>();
  };
  const relay = () => app.get(OutboxRelay).runOnce();

  /** Appends `count` test item events in a transaction of their own each, in a tenant. */
  const append = (
    tenantId: string,
    work: () => Promise<unknown> = async () => undefined,
    occurredAt = new Date(),
  ) =>
    app.get(Tenancy).run(tenantId, () =>
      app.get(TransactionHost).withTransaction(async () => {
        await work();
        await app.get(FeedService).append([
          {
            id: randomUUID(),
            type: 'testItem.created',
            data: { id: randomUUID(), title: 'Appended' },
            occurredAt,
          },
        ]);
        await work();
      }),
    );

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      WebhooksModule,
      FeedModule,
      CustomFeedEventsModule,
      testItemsModule({ imports: [WebhooksModule.forRecord(TEST_ITEM)] }),
    );
    team = await recordsTenant(app);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('lists the events a caller may read, in order, and catches up from a cursor', async () => {
    const mine = await createTestItem(app, team.editor.headers, {
      title: 'Mine',
    });
    await createTestItem(app, team.other.headers, { title: 'Theirs' });
    await app.inject({
      method: 'PATCH',
      url: `/v1/test-items/${mine.id}`,
      headers: team.editor.headers,
      payload: { title: 'Mine, changed' },
    });
    // Nothing is in the feed before the relay hands it the events.
    expect((await page(team.viewer)).items).toEqual([]);
    await relay();

    // The viewer reads every record: all three, numbered without a gap.
    const all = await page(team.viewer);
    expect(all.items.map((item) => item.cursor)).toEqual(['1', '2', '3']);
    expect(all).toMatchObject({ nextCursor: '3', hasMore: false });
    expect(all.items[0]!.subject).toBe('TestItem');
    expect(all.items[0]!.data).not.toHaveProperty('tenantId');

    // An editor reads their own record only; the other's never leaks.
    const own = await page(team.editor);
    expect(own.items.map((item) => [item.type, item.data.title])).toEqual([
      ['testItem.created', 'Mine'],
      ['testItem.updated', 'Mine, changed'],
    ]);
    expect(own.nextCursor).toBe('3');

    // Without a role nothing is shown, but the cursor still moves past it.
    expect(await page(team.nobody)).toEqual({
      items: [],
      nextCursor: '3',
      hasMore: false,
    });

    // Offline, then back: only what came after the cursor.
    await app.inject({
      method: 'DELETE',
      url: `/v1/test-items/${mine.id}`,
      headers: team.editor.headers,
    });
    await relay();
    const after = await page(team.editor, `?cursor=${own.nextCursor}`);
    expect(after.items).toEqual([
      expect.objectContaining({
        cursor: '4',
        type: 'testItem.deleted',
        data: expect.objectContaining({
          id: mine.id,
          deletedAt: expect.any(String),
        }),
      }),
    ]);

    // A page at a time.
    const first = await page(team.viewer, '?limit=2');
    expect(first.items.map((item) => item.cursor)).toEqual(['1', '2']);
    expect(first.hasMore).toBe(true);
    const second = await page(
      team.viewer,
      `?limit=2&cursor=${first.nextCursor}`,
    );
    expect(second.items.map((item) => item.cursor)).toEqual(['3', '4']);
  });

  it('refuses a cursor past the end and a malformed one', async () => {
    const past = await read(team.viewer, '?cursor=999');
    expect(past.statusCode).toBe(400);
    expect(past.json().code).toBe('feed_cursor_unknown');
    const malformed = await read(team.viewer, '?cursor=abc');
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().code).toBe('validation_failed');
  });

  it('makes a later writer wait for the commit of an earlier one', async () => {
    const { tenantId, viewer } = await recordsTenant(app);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // The first takes position 1 and holds it, uncommitted (its work runs
    // before and after it appends).
    let calls = 0;
    const first = append(tenantId, async () => {
      if (++calls === 2) await held;
    });
    await sleep(100);
    // The second commits as soon as it may.
    const second = append(tenantId);
    await sleep(300);
    // Had the second taken position 2 and committed, the reader would now
    // see 2 without 1, and 1 would appear later, behind its cursor.
    expect(await page(viewer)).toEqual({
      items: [],
      nextCursor: '0',
      hasMore: false,
    });
    release();
    await Promise.all([first, second]);
    expect((await page(viewer)).items.map((item) => item.cursor)).toEqual([
      '1',
      '2',
    ]);
  });

  it('never shows a position before one already read, whatever order writers commit in', async () => {
    const { tenantId, viewer } = await recordsTenant(app);
    const WRITES = 60;
    // Each writer waits a while before taking its position and while it
    // holds it: transactions start in one order and reach the feed in
    // another, and a position taken is not yet committed. Six at a time,
    // so the reader still gets connections of the pool (10) between them.
    const jitter = () => sleep(Math.random() * 15);
    let started = 0;
    let writing = true;
    const writers = Promise.all(
      Array.from({ length: 6 }, async () => {
        while (started++ < WRITES) await append(tenantId, jitter);
      }),
    ).finally(() => (writing = false));

    let cursor = 0;
    let midway = 0;
    const seen: string[] = [];
    for (;;) {
      const done = !writing;
      const response = await read(viewer, `?cursor=${cursor}&limit=7`);
      // A gap after the cursor would be a 410 here: an event that commits
      // late would then appear below what was already read.
      expect(response.statusCode, response.body).toBe(200);
      const { items, nextCursor, hasMore } = response.json<FeedPage>();
      expect(items.map((item) => Number(item.cursor))).toEqual(
        items.map((_, index) => cursor + 1 + index),
      );
      seen.push(...items.map((item) => item.id));
      cursor = Number(nextCursor);
      if (writing && cursor > 0 && cursor < WRITES) midway++;
      if (done && !hasMore) break;
    }
    await writers;

    expect(cursor).toBe(WRITES);
    expect(new Set(seen).size).toBe(WRITES);
    // The reader saw part of the feed while the writers were still at it.
    expect(midway).toBeGreaterThan(3);
    // Read again from the start: the same events at the same positions.
    const again = await page(viewer, `?limit=100`);
    expect(again.items.map((item) => item.id)).toEqual(seen);
  });

  it('forgets old events as a prefix, and tells a reader behind it to start over', async () => {
    const { tenantId, viewer } = await recordsTenant(app);
    const now = new Date();
    const old = new Date(now.getTime() - 30 * 86_400_000);
    for (const at of [old, old, old, now, now]) {
      await append(tenantId, undefined, at);
    }
    expect(await app.get(FeedRetentionJob).run(now)).toBeGreaterThanOrEqual(3);

    // From where the kept events start: all of them.
    const kept = await page(viewer, '?cursor=3');
    expect(kept.items.map((item) => item.cursor)).toEqual(['4', '5']);
    // Behind it: the events in between are gone, which a reader must know.
    const behind = await read(viewer, '?cursor=2');
    expect(behind.statusCode).toBe(410);
    expect(behind.json().code).toBe('feed_cursor_expired');
    // Without a cursor: from the oldest kept.
    expect((await page(viewer)).items.map((item) => item.cursor)).toEqual([
      '4',
      '5',
    ]);

    // Every event gone: a cursor behind the head is told, the head reads empty.
    await app
      .get(FeedRetentionJob)
      .run(new Date(now.getTime() + 86_400_000 * 30));
    expect((await read(viewer, '?cursor=3')).statusCode).toBe(410);
    expect(await page(viewer)).toEqual({
      items: [],
      nextCursor: '5',
      hasMore: false,
    });
    expect((await page(viewer, '?cursor=5')).items).toEqual([]);
  });

  it('writes what waits together, each once, and fails only the one that fails', async () => {
    const { tenantId, viewer } = await recordsTenant(app);
    const inbox = app.get(OutboxInbox);
    const taken = vi.spyOn(app.get(FeedRepository), 'nextPositions');
    const definition = app.get(WebhookCatalog).find('custom.built')!;
    const record = (id: string) =>
      app.get(Tenancy).run(tenantId, () =>
        app.get(FeedService).record(definition, { code: 'A1' }, {
          message: { id, createdAt: Date.now() },
          processInTransaction: (tx: never, work: () => unknown) =>
            inbox.processInTransaction(tx, 'spec', id, work),
        } as never),
      );
    const positions = async () =>
      (await page(viewer, '?limit=100')).items.map((i) => [i.id, i.cursor]);

    // The first goes alone, the others while it is written: one transaction more, in their order.
    const ids = Array.from({ length: 20 }, () => randomUUID());
    await Promise.all(ids.map(record));
    expect(taken.mock.calls).toEqual([[1], [19]]);
    const numbered = ids.map((id, i) => [id, String(i + 1)]);
    expect(await positions()).toEqual(numbered);

    // New, written before (a redelivery), one PostgreSQL refuses, new: the third alone fails, and no position is lost.
    const more = [randomUUID(), randomUUID()];
    const results = await Promise.allSettled(
      [more[0]!, ids[3]!, 'not-a-uuid', more[1]!].map(record),
    );
    expect(results.map((r) => r.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'rejected',
      'fulfilled',
    ]);
    expect(await positions()).toEqual([
      ...numbered,
      ...more.map((id, i) => [id, String(21 + i)]),
    ]);
    taken.mockRestore();
  });

  it('builds public data with the outbox id/time, omits feed:false events, and filters by types via FeedService.read()', async () => {
    const t = await recordsTenant(app);
    await createTestItem(app, t.editor.headers, { title: 'Item one' });
    // Different keys are relayed in parallel: deliver the first before the next.
    await relay();
    const published = await app.get(Tenancy).run(t.tenantId, () =>
      app.get(TransactionHost).withTransaction(async () => {
        const built = await app
          .get(Events)
          .publish(customBuilt, { code: 'A1' });
        await app.get(Events).publish(customHidden, { code: 'H1' });
        return built;
      }),
    );
    expect(published?.id).toEqual(expect.any(String));
    expect(published?.occurredAt).toBeInstanceOf(Date);
    await relay();

    const all = await page(t.viewer);
    expect(all.items.map((item) => item.type)).toEqual([
      'testItem.created',
      'custom.built',
    ]);
    const builtItem = all.items[1]!;
    expect(builtItem.id).toBe(published!.id);
    expect(builtItem.data).toEqual({
      code: 'A1',
      eventId: published!.id,
      at: expect.any(String),
    });

    // A module's own route reads a slice of the feed by types while advancing the cursor.
    const sliced = await app.get(Tenancy).run(t.tenantId, () =>
      app.get(FeedService).read(
        {
          kind: 'user',
          id: t.viewer.id,
          email: t.viewer.email,
          name: 'Viewer',
          emailVerified: true,
          locale: null,
          timezone: null,
          tenantId: t.tenantId,
        },
        { limit: 50 },
        { types: ['custom.built'] },
      ),
    );
    expect(sliced.items.map((item) => item.type)).toEqual(['custom.built']);
    expect(sliced.nextCursor).toBe('2');
  });
});
