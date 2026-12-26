import { randomUUIDv7 } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { WebhookEndpoints } from '@nestjs/webhooks';
import { PostgresWebhookStore } from '@nestjs/webhooks/postgres';
import { webhookDeliveryStoreContract } from '@nestjs/webhooks/testing';
import { eq, sql } from 'drizzle-orm';
import { tenantWithAdmin } from '../../../test/access.js';
import { apiClient } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import { recordMetrics } from '../../../test/metrics.js';
import { webhookModules, webhookReceiver } from '../../../test/webhooks.js';
import type { Database } from '../../core/database/database.js';
import { storeDeliveries, storeMessages } from './webhook-store.view.js';
import type { FairWebhookStore } from './webhooks.store.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.OUTBOX_RELAY = 'off';
  process.env.WEBHOOKS_WORKER = 'off';
  process.env.WEBHOOKS_ALLOW_LOOPBACK = 'on';
  process.env.DATA_ENCRYPTION_KEYS =
    'ZmFrZS10ZXN0LWtleS1mb3Itd2ViaG9va3MtZTJlLTAx';
  process.env.REDIS_PREFIX = `test-webhook-store-${process.pid}-${Date.now()}`;
});

/** The worker's own batch and lease. */
const BATCH = 50;
const LEASE = 60_000;

describe('the webhook store and its worker (e2e)', () => {
  let app: NestNodeApplication;
  let store: FairWebhookStore;
  let tenant: string;
  const now = Date.now();
  const db = () => app.get<Database>(getDrizzleToken());

  beforeAll(async () => {
    app = await bootModules(...webhookModules());
    store = app.get<PostgresWebhookStore, FairWebhookStore>(
      PostgresWebhookStore,
    );
    const { tenantId } = await tenantWithAdmin(app);
    // The package's tenant: an API client.
    tenant = (await apiClient(app, tenantId)).client.id;
  });
  beforeEach(async () => {
    await db().delete(storeDeliveries);
    await db().delete(storeMessages);
  });
  afterAll(async () => {
    await app?.close();
  });

  const endpoint = async (url = 'https://hooks.example.com/in') =>
    (await app.get(WebhookEndpoints).create({ url, eventTypes: ['*'], tenant }))
      .id;
  const newId = (prefix: string) =>
    `${prefix}_${randomUUIDv7().replaceAll('-', '')}`;
  /** A message to these endpoints, due at `at`: its deliveries' ids. */
  const send = async (endpointIds: string[], at: number) => {
    const message = newId('msg');
    const type = 'webhook.test';
    const deliveries = endpointIds.map((endpointId) => ({
      id: newId('dlv'),
      messageId: message,
      endpointId,
      tenant,
      type,
      status: 'pending' as const,
      attempts: 0,
      nextAttemptAt: at,
      lastAttemptAt: null,
      lastStatusCode: null,
      lastError: null,
      failureReason: null,
      createdAt: at,
      completedAt: null,
    }));
    await store.createDeliveries(
      { id: message, type, tenant, body: '{}', createdAt: at },
      deliveries,
    );
    return deliveries.map(({ id }) => id);
  };
  /** `count` deliveries to an endpoint, due since `since` ago, the oldest first. */
  const due = async (endpointId: string, count: number, since: number) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(...(await send([endpointId], now - since + i)));
    }
    return ids;
  };
  const finish = (id: string, completedAt: number) =>
    db()
      .update(storeDeliveries)
      .set({ status: 'succeeded', completedAt })
      .where(eq(storeDeliveries.id, id));
  /** What a worker's claim takes, `later` from now. */
  const claim = async (owner: string, later = 0) =>
    (
      await store.claimDeliveries({
        owner,
        now: now + later,
        leaseMs: LEASE,
        limit: BATCH,
      })
    ).map(({ delivery }) => delivery.id);

  // What the package's worker expects of any store: all but the share is as in its own.
  for (const contract of webhookDeliveryStoreContract(() => ({ store }), {
    concurrent: true,
  })) {
    it(contract.name, () => contract.run());
  }

  it('measures the lag over deliveries never tried, not retries', async () => {
    const recorded = recordMetrics();
    try {
      const lag = async () =>
        (await recorded.read('webhook_delivery_lag_seconds'))[0]!.value;
      const id = await endpoint();
      // Tried and due again for an hour: an endpoint that doesn't answer.
      await due(id, 1, 3_600_000);
      await db().update(storeDeliveries).set({ attempts: 3 });
      expect(await lag()).toBe(0);
      await due(id, 1, 120_000);
      expect(await lag()).toBeGreaterThanOrEqual(120);
      expect(await lag()).toBeLessThan(3000);
    } finally {
      await recorded.stop();
    }
  });

  it('prunes in batches, a message with the last of its deliveries', async () => {
    const endpoints = [await endpoint(), await endpoint()];
    // The second deliveries finish after every first one: in a later batch.
    for (let i = 0; i < 3; i++) {
      const [first, second] = await send(endpoints, now);
      await finish(first!, 100 + i);
      await finish(second!, 200 + i);
    }
    const left = async () => [
      await db().$count(storeMessages),
      await db().$count(storeDeliveries),
    ];
    expect(await store.pruneDeliveries(200, 2)).toBe(3);
    expect(await left()).toEqual([3, 3]);
    expect(await store.pruneDeliveries(300, 2)).toBe(3);
    expect(await left()).toEqual([0, 0]);
  });

  it('leaves a delivery that is retried by hand while it prunes', async () => {
    const [id] = await due(await endpoint(), 1, LEASE);
    await finish(id!, 100);
    let pruned: Promise<number> | undefined;
    await db().transaction(async (retry) => {
      await retry
        .update(storeDeliveries)
        .set({ status: 'pending', completedAt: null })
        .where(eq(storeDeliveries.id, id!));
      pruned = store.pruneDeliveries(200);
      await vi.waitFor(async () =>
        expect(
          await db().$count(
            sql`pg_stat_activity`,
            sql`datname = current_database() and wait_event_type = 'Lock'`,
          ),
        ).toBe(1),
      );
    });
    expect(await pruned).toBe(0);
    expect(await store.getDelivery(id!)).toMatchObject({ status: 'pending' });
  });

  it('claims two deliveries of an endpoint at a time and sixteen in all, those of every worker counted, however long its backlog', async () => {
    const backlog = await due(await endpoint(), BATCH + 10, 2 * LEASE);
    const others = await due(await endpoint(), 3, LEASE);

    expect(await claim('w1')).toEqual([
      ...backlog.slice(0, 2),
      ...others.slice(0, 2),
    ]);
    expect(await claim('w2')).toEqual([...backlog.slice(2, 4), others[2]]);
    for (let next = 4; next < 16; next += 2) {
      expect(await claim('w3')).toEqual(backlog.slice(next, next + 2));
    }
    expect(await claim('w4')).toEqual([]);

    // Room again when one is done, and for all once a lease has run out.
    await store.releaseDeliveries([backlog[0]!], 'w1', now + 2 * LEASE);
    expect(await claim('w4')).toEqual([backlog[16]]);
    expect(await claim('w5', LEASE)).toEqual([
      ...backlog.slice(1, 3),
      ...others.slice(0, 2),
    ]);
  });

  it('claims two in all of an endpoint whose last attempt failed', async () => {
    const id = await endpoint();
    const backlog = await due(id, 5, LEASE);
    await store.recordEndpointFailure(id, {
      at: now,
      disableIfFailingSince: null,
      reason: 'failing',
    });
    expect(await claim('w1')).toEqual(backlog.slice(0, 2));
    expect(await claim('w2')).toEqual([]);
  });

  it('claims a whole batch of an endpoint that is switched off: no request holds the worker', async () => {
    const off = await endpoint();
    await app.get(WebhookEndpoints).update(off, { enabled: false });
    const ids = await due(off, BATCH + 1, LEASE);
    expect(await claim('w1')).toEqual(ids.slice(0, BATCH));
  });

  it('sends an endpoint its backlog side by side, sixteen at most', async () => {
    let now = 0;
    let most = 0;
    let answered = 0;
    const slow = createServer((_req, res) => {
      most = Math.max(most, ++now);
      setTimeout(() => {
        now--;
        answered++;
        res.writeHead(204).end();
      }, 100);
    }).listen(0, '127.0.0.1');
    await once(slow, 'listening');
    const { port } = slow.address() as AddressInfo;
    // One after the other: ten seconds.
    await due(await endpoint(`http://127.0.0.1:${port}`), 100, LEASE);

    process.env.WEBHOOKS_WORKER = 'on';
    const worker = await bootModules(...webhookModules());
    try {
      await vi.waitFor(() => expect(answered).toBe(100), {
        timeout: 5000,
        interval: 50,
      });
      expect(most).toBeGreaterThan(4);
      expect(most).toBeLessThanOrEqual(16);
    } finally {
      process.env.WEBHOOKS_WORKER = 'off';
      await worker.close();
      slow.close();
    }
  });

  it('sends the others theirs while endpoints with a backlog never answer', async () => {
    const silent = createServer(() => {}).listen(0, '127.0.0.1');
    await once(silent, 'listening');
    const { port } = silent.address() as AddressInfo;
    // More of them than the package sends to at a time, and more due than a batch holds.
    for (let i = 0; i < 12; i++) {
      await due(await endpoint(`http://127.0.0.1:${port}`), 5, LEASE);
    }
    const receiver = await webhookReceiver();
    await due(await endpoint(receiver.url), 6, LEASE / 2);

    process.env.WEBHOOKS_WORKER = 'on';
    const worker = await bootModules(...webhookModules());
    try {
      await vi.waitFor(() => expect(receiver.received).toHaveLength(6), {
        timeout: 10_000,
        interval: 50,
      });
    } finally {
      process.env.WEBHOOKS_WORKER = 'off';
      // Its requests end now, not at their timeout: the worker waits for them to stop.
      silent.close().closeAllConnections();
      await worker.close();
      await receiver.close();
    }
  });
});
