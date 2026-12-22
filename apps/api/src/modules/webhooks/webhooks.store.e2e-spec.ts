import { randomUUIDv7 } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { WebhookEndpoints } from '@nestjs/webhooks';
import { PostgresWebhookStore } from '@nestjs/webhooks/postgres';
import { webhookDeliveryStoreContract } from '@nestjs/webhooks/testing';
import { tenantWithAdmin } from '../../../test/access.js';
import { apiClient } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import { recordMetrics } from '../../../test/metrics.js';
import { webhookModules, webhookReceiver } from '../../../test/webhooks.js';
import type { Database } from '../../core/database/database.js';
import { storeDeliveries, storeMessages } from './webhook-store.view.js';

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
  let store: PostgresWebhookStore;
  let tenant: string;
  const now = Date.now();

  beforeAll(async () => {
    app = await bootModules(...webhookModules());
    store = app.get(PostgresWebhookStore);
    const { tenantId } = await tenantWithAdmin(app);
    // The package's tenant: an API client.
    tenant = (await apiClient(app, tenantId)).client.id;
  });
  beforeEach(async () => {
    const db = app.get<Database>(getDrizzleToken());
    await db.delete(storeDeliveries);
    await db.delete(storeMessages);
  });
  afterAll(async () => {
    await app?.close();
  });

  const endpoint = async (url = 'https://hooks.example.com/in') =>
    (await app.get(WebhookEndpoints).create({ url, eventTypes: ['*'], tenant }))
      .id;
  /** `count` deliveries to an endpoint, due since `since` ago, the oldest first. */
  const due = async (endpointId: string, count: number, since: number) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const at = now - since + i;
      const [message, id] = ['msg', 'dlv'].map(
        (prefix) => `${prefix}_${randomUUIDv7().replaceAll('-', '')}`,
      ) as [string, string];
      const type = 'webhook.test';
      await store.createDeliveries(
        { id: message, type, tenant, body: '{}', createdAt: at },
        [
          {
            id,
            messageId: message,
            endpointId,
            tenant,
            type,
            status: 'pending',
            attempts: 0,
            nextAttemptAt: at,
            lastAttemptAt: null,
            lastStatusCode: null,
            lastError: null,
            failureReason: null,
            createdAt: at,
            completedAt: null,
          },
        ],
      );
      ids.push(id);
    }
    return ids;
  };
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
      await app
        .get<Database>(getDrizzleToken())
        .update(storeDeliveries)
        .set({ attempts: 3 });
      expect(await lag()).toBe(0);
      await due(id, 1, 120_000);
      expect(await lag()).toBeGreaterThanOrEqual(120);
      expect(await lag()).toBeLessThan(3000);
    } finally {
      await recorded.stop();
    }
  });

  it('claims at most two deliveries of an endpoint, those of every worker counted, however long its backlog', async () => {
    const backlog = await due(await endpoint(), BATCH + 10, 2 * LEASE);
    const others = await due(await endpoint(), 3, LEASE);

    expect(await claim('w1')).toEqual([
      ...backlog.slice(0, 2),
      ...others.slice(0, 2),
    ]);
    expect(await claim('w2')).toEqual([]);

    // Room again when one is done, and for all once a lease has run out.
    await store.releaseDeliveries([others[0]!], 'w1', now + 2 * LEASE);
    expect(await claim('w2')).toEqual([others[2]]);
    expect(await claim('w3', LEASE)).toEqual([
      ...backlog.slice(0, 2),
      ...others.slice(1),
    ]);
  });

  it('claims a whole batch of an endpoint that is switched off: no request holds the worker', async () => {
    const off = await endpoint();
    await app.get(WebhookEndpoints).update(off, { enabled: false });
    const ids = await due(off, BATCH + 1, LEASE);
    expect(await claim('w1')).toEqual(ids.slice(0, BATCH));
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
