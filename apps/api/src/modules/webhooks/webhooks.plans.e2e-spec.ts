import type { NestNodeApplication } from '@nestjs/platform-node';
import pg from 'pg';
import { tenantWithAdmin } from '../../../test/access.js';
import { apiClient } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import { captured, fullScans } from '../../../test/query-plans.js';
import { webhookModules } from '../../../test/webhooks.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { WebhookDeliveryRetentionJob } from './webhook-delivery-retention.job.js';
import { WebhooksRepository } from './webhooks.repository.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.OUTBOX_RELAY = 'off';
  process.env.WEBHOOKS_WORKER = 'off';
  process.env.DATA_ENCRYPTION_KEYS =
    'ZmFrZS10ZXN0LWtleS1mb3Itd2ViaG9va3MtZTJlLTAx';
  process.env.REDIS_PREFIX = `test-webhook-plans-${process.pid}-${Date.now()}`;
});

/** One a minute, the newest now; the job runs when the oldest DUE are past the retention. */
const DELIVERIES = 30_000;
const DUE = 10;
const MINUTE = 60_000;

/**
 * The nightly retention on a long delivery log (test/query-plans.ts): it
 * finds what is due, the messages left without a delivery and the recorded
 * requests through indexes. Read whole, they are past the statement timeout
 * on millions.
 */
describe('webhook query plans (e2e)', () => {
  let app: NestNodeApplication;
  let db: pg.Client;

  beforeAll(async () => {
    app = await bootModules(...webhookModules());
    const { tenantId } = await tenantWithAdmin(app);
    const { client } = await apiClient(app, tenantId);
    db = new pg.Client({
      connectionString: process.env.DATABASE_MAINTENANCE_URL,
    });
    await db.connect();
    await db.query(
      `create temp table made as
       select replace(uuidv7(n * interval '-1 minute')::text, '-', '') as id,
              (extract(epoch from now() - n * interval '1 minute') * 1000)::bigint as at
       from generate_series(1, ${DELIVERIES}) n`,
    );
    await db.query(
      `insert into nest_webhooks.messages (id, type, tenant, body, created_at)
       select 'msg_' || id, 'webhook.test', $1, '{}', at from made`,
      [client.id],
    );
    await db.query(
      `insert into nest_webhooks.deliveries (id, message_id, endpoint_id, tenant, type, status, attempts, created_at, completed_at)
       select 'dlv_' || id, 'msg_' || id, 'ep_1', $1, 'webhook.test', 'succeeded', 1, at, at from made`,
      [client.id],
    );
    await db.query(
      `insert into webhook_delivery_requests (tenant_id, delivery_id, attempt, headers)
       select $1, 'dlv_' || id, 1, '{}' from made`,
      [tenantId],
    );
    const owner = new pg.Client(process.env.DATABASE_OWNER_URL);
    await owner.connect();
    await owner
      .query(
        'vacuum analyze nest_webhooks.messages, nest_webhooks.deliveries, webhook_delivery_requests',
      )
      .finally(() => owner.end());
  });

  afterAll(async () => {
    await db?.end();
    await app?.close();
  });

  it('prunes old deliveries, their messages and recorded requests with indexes', async () => {
    const job = app.get(WebhookDeliveryRetentionJob);
    const cutoff = Date.now() - (DELIVERIES - DUE + 0.5) * MINUTE;
    let result: unknown;
    const statements = await captured(async () => {
      result = await job.run(new Date(cutoff + 30 * 24 * 60 * MINUTE));
    });
    expect(result).toEqual({ deliveries: DUE, requests: DUE });
    const { rows } = await db.query(
      'select count(*)::int as left from nest_webhooks.messages',
    );
    expect(rows).toEqual([{ left: DELIVERIES - DUE }]);
    expect(statements.length).toBeGreaterThan(0);
    expect(
      await fullScans(
        statements,
        ['messages', 'deliveries', 'webhook_delivery_requests'],
        [process.env.DATABASE_URL!, process.env.DATABASE_MAINTENANCE_URL!],
      ),
    ).toEqual([]);
  });

  it('looks for the orphans of a large share of old requests a page at a time', async () => {
    // A third of the log is old, and only one delivery is gone, past the first page.
    const before = Date.now() - ((DELIVERIES * 2) / 3) * MINUTE;
    const { rowCount } = await db.query(
      `delete from nest_webhooks.deliveries where id =
         (select id from nest_webhooks.deliveries order by id offset 1000 limit 1)`,
    );
    expect(rowCount).toBe(1);
    let gone: unknown;
    const statements = await captured(async () => {
      gone = await app.get(Tenancy).acrossTenants('webhook-plans', () =>
        // To this table what a batch of 5,000 is to millions.
        app.get(WebhooksRepository).deleteOrphanRequests(before, 100),
      );
    });
    expect(gone).toBe(1);
    expect(
      await fullScans(
        statements,
        ['deliveries', 'webhook_delivery_requests'],
        [process.env.DATABASE_MAINTENANCE_URL!],
      ),
    ).toEqual([]);
  });
});
