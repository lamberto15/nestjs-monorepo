import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { eq, inArray } from 'drizzle-orm';
import { accessModules, tenantWithAdmin } from '../../../test/access.js';
import { signedInUser } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import type { Database } from '../../core/database/database.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { SharedOutboxModule } from '../../core/outbox/outbox.module.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { SecretsModule } from '../../core/secrets/secrets.module.js';
import { AccountModule } from '../../iam/account/account.module.js';
import { PersonalDataModule } from '../../iam/personal-data/personal-data.module.js';
import { MessagingModule } from './messaging.module.js';
import { MessagingRepository } from './messaging.repository.js';
import { MessagingPersonalData } from './messaging.personal-data.js';
import { MessagingService } from './messaging.service.js';
import { messagingDevices, phoneNumbers } from './messaging.tables.js';
import { personalDataSection } from '../../../test/personal-data.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    IDEMPOTENCY: 'optional',
    APP_ROLE: 'all',
    STORAGE_DRIVER: 'memory',
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    BLIND_INDEX_KEYS: 'YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODk=',
    REDIS_PREFIX: `test-personal-messaging-${process.pid}-${Date.now()}`,
  });
});

/** The `messaging` section (messaging.personal-data.ts): what the person's export holds, and their deletion. */
personalDataSection(
  'messaging',
  [
    MessagingPersonalData,
    MessagingRepository,
    {
      provide: EncryptionService,
      useValue: { decrypt: (_c: unknown, v: string) => v },
    },
    { provide: MessagingService, useValue: { forgetCode: vi.fn() } },
  ],
  {
    seed: async (c) => {
      await c.inNone(async () => {
        await c.db.insert(messagingDevices).values([
          {
            userId: c.a.id,
            platform: 'ios',
            name: 'A',
            token: 't1',
            tokenIndex: 'i1',
          },
          {
            userId: c.b.id,
            platform: 'ios',
            name: 'B',
            token: 't2',
            tokenIndex: 'i2',
          },
        ]);
        await c.db.insert(phoneNumbers).values([
          { userId: c.a.id, phone: '+4915100000001', phoneIndex: 'p1' },
          { userId: c.b.id, phone: '+4915100000002', phoneIndex: 'p2' },
        ]);
      });
    },
    exported: async (c) => {
      const rows = await c.exported(c.a.id, 'messaging');
      expect(
        rows
          .map((r) => r.kind)
          .sort((x, y) => String(x).localeCompare(String(y))),
      ).toEqual(['device', 'phone']);
      expect(rows.find((r) => r.kind === 'device')).not.toHaveProperty('token');
    },
    erased: async (c) => {
      const left = await c.inNone(async () => [
        await c.db
          .select()
          .from(messagingDevices)
          .where(inArray(messagingDevices.userId, [c.a.id, c.b.id])),
        await c.db
          .select()
          .from(phoneNumbers)
          .where(inArray(phoneNumbers.userId, [c.a.id, c.b.id])),
      ]);
      expect(left.map((rows) => rows.map((r) => r.userId))).toEqual([
        [c.b.id],
        [c.b.id],
      ]);
      // oxlint-disable-next-line typescript/unbound-method
      const forgot = vi.mocked(c.app.get(MessagingService).forgetCode);
      expect(forgot).toHaveBeenCalledWith(c.a.id);
    },
  },
);

describe('a request to delete the account (e2e)', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      MetricsModule,
      SecretsModule,
      SharedOutboxModule,
      AccountModule,
      PersonalDataModule,
      MessagingModule,
    );
  });
  afterAll(() => app?.close());

  it('forgets every phone: its app is signed out', async () => {
    const { tenantId } = await tenantWithAdmin(app);
    const { user, password, headers } = await signedInUser(app, { tenantId });
    const call = (method: 'PUT' | 'POST', url: string, payload: object) =>
      app.inject({ method, url, headers, payload });
    const registered = await call('PUT', '/v1/messaging/devices', {
      platform: 'ios',
      name: 'iPhone',
      token: 'ab12'.repeat(16),
    });
    expect(registered.statusCode, registered.body).toBe(200);

    const asked = await call('POST', '/v1/account/deletion', { password });
    expect(asked.statusCode, asked.body).toBe(200);
    const phones = () =>
      app
        .get<Database>(getDrizzleToken())
        .select()
        .from(messagingDevices)
        .where(eq(messagingDevices.userId, user.id));
    await vi.waitFor(async () => expect(await phones()).toHaveLength(0), {
      timeout: 15_000,
    });
  });
});
