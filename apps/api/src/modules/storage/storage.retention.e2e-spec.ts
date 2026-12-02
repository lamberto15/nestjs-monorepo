import { Module } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { getDrizzleToken } from '@nestjs/drizzle';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { StorageDisk } from '@nestjs/storage';
import type { Queue } from 'bullmq';
import { inArray } from 'drizzle-orm';
import { accessModules, tenantWithAdmin } from '../../../test/access.js';
import { bootModules } from '../../../test/boot.js';
import {
  createRetentionItems,
  retentionItems,
} from '../../../test/fixtures/retention/retention-items.js';
import type { Database } from '../../core/database/database.js';
import { SharedOutboxModule } from '../../core/outbox/outbox.module.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { HoldsModule } from '../../iam/holds/holds.module.js';
import { RetentionModule } from '../retention/retention.module.js';
import { RetentionScheduler } from '../retention/retention.scheduler.js';
import { RETENTION_QUEUE } from '../retention/retention.service.js';
import { tenantFileKey } from './storage.keys.js';
import { StorageModule } from './storage.module.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    OUTBOX_RELAY: 'off',
    APP_ROLE: 'all',
    STORAGE_DRIVER: 'memory',
    REDIS_PREFIX: `test-storage-retention-${process.pid}-${Date.now()}`,
  });
});

const DAY = 86_400_000;

@Module({
  imports: [
    RetentionModule.forFeature({
      name: 'stored-item',
      label: 'Stored items',
      subject: 'RetentionItem',
      table: retentionItems,
      ageColumn: retentionItems.createdAt,
      action: 'purge',
      defaultDays: 30,
      files: [retentionItems.fileKey],
    }),
  ],
})
class ItemsModule {}

describe('storage: files of rows a retention rule purges (e2e)', () => {
  let app: NestNodeApplication;
  let disk: StorageDisk;
  let queue: Queue;
  const db = () => app.get<Database>(getDrizzleToken());

  beforeAll(async () => {
    await createRetentionItems(process.env.DATABASE_OWNER_URL!);
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      SharedOutboxModule,
      StorageModule,
      HoldsModule,
      RetentionModule,
      ItemsModule,
    );
    disk = app.get(StorageDisk);
    queue = app.get(getQueueToken(RETENTION_QUEUE));
    await queue.obliterate({ force: true });
  });
  afterAll(async () => {
    await queue.obliterate({ force: true });
    await app?.close();
  });

  it('deletes the files of purged rows after the commit, never one a row still names or another tenant’s', async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const other = await tenantWithAdmin(app);
    const alone = tenantFileKey(tenantId, 'items/alone.pdf');
    const shared = tenantFileKey(tenantId, 'items/shared.pdf');
    const theirs = tenantFileKey(other.tenantId, 'items/theirs.pdf');
    for (const key of [alone, shared, theirs]) {
      await disk.put(key, Buffer.from(key));
    }
    const old = new Date(Date.now() - 40 * DAY);
    const ids = await app.get(Tenancy).run(tenantId, async () =>
      (
        await db()
          .insert(retentionItems)
          .values([
            { fileKey: alone, createdAt: old },
            { fileKey: shared, createdAt: old },
            { fileKey: theirs, createdAt: old },
            { fileKey: shared }, // young: keeps the shared file
          ])
          .returning({ id: retentionItems.id })
      ).map((row) => row.id),
    );
    const put = await app.inject({
      method: 'PUT',
      url: '/v1/retention/rules/stored-item',
      headers: admin.headers,
      payload: { enabled: true },
    });
    expect(put.statusCode).toBe(200);

    await app.get(RetentionScheduler).run();
    await vi.waitFor(
      async () => {
        const counts = await queue.getJobCounts('waiting', 'active', 'delayed');
        expect(counts).toEqual({ waiting: 0, active: 0, delayed: 0 });
      },
      { timeout: 60_000, interval: 50 },
    );
    const left = await app
      .get(Tenancy)
      .run(tenantId, () =>
        db()
          .select({ id: retentionItems.id })
          .from(retentionItems)
          .where(inArray(retentionItems.id, ids)),
      );
    expect(left.map((row) => row.id)).toEqual([ids[3]]);
    // Released in the batch's transaction, deleted once the outbox delivers.
    expect(await disk.exists(alone)).toBe(true);
    await app.get(OutboxRelay).runOnce();
    await app.get(OutboxRelay).runOnce();

    expect(await disk.exists(alone)).toBe(false);
    expect(await disk.exists(shared)).toBe(true);
    expect(await disk.exists(theirs)).toBe(true);
  });
});
