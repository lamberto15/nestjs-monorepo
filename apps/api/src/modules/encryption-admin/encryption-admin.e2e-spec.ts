import { Injectable, Module } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { WebhookEndpoints } from '@nestjs/webhooks';
import {
  Workflow,
  WorkflowClient,
  type WorkflowContext,
  type WorkflowRunner,
} from '@nestjs/workflows';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { seededAdmin, tenantWithAdmin } from '../../../test/access.js';
import { bootModules } from '../../../test/boot.js';
import { encryptedNotes } from '../../../test/fixtures/encrypted-notes.tables.js';
import { captured } from '../../../test/query-plans.js';
import { webhookModules } from '../../../test/webhooks.js';
import type { Database } from '../../core/database/database.js';
import { EncryptedColumns } from '../../core/encryption/encrypted-columns.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Secrets } from '../../core/secrets/secrets.service.js';
import { appSecrets } from '../../core/secrets/secrets.tables.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { tenants } from '../../core/tenancy/tenancy.tables.js';
import { SharedWorkflowsModule } from '../../core/workflows/workflows.module.js';
import { auditLog } from '../../iam/audit/audit.tables.js';
import { SettingsModule } from '../settings/settings.module.js';
import { SettingsService } from '../settings/settings.service.js';
import {
  platformSettingValues,
  settingOverrides,
} from '../settings/settings.tables.js';
import { defineSettings, setting } from '../settings/settings.types.js';
import { incomingWebhookSenders } from '../webhooks/webhooks.tables.js';
import {
  KeyReencryptCommand,
  KeyStatusCommand,
} from './encryption-admin.commands.js';
import { EncryptionAdminModule } from './encryption-admin.module.js';

const keys = await vi.hoisted(async () => {
  const { randomBytes } = await import('node:crypto');
  const pair = () => ({
    data: randomBytes(32).toString('base64'),
    index: randomBytes(32).toString('base64'),
  });
  Object.assign(process.env, {
    SCHEDULER: 'off',
    OUTBOX_RELAY: 'off',
    WEBHOOKS_WORKER: 'off',
    APP_ROLE: 'all',
    REDIS_PREFIX: `test-encryption-admin-${process.pid}-${Date.now()}`,
    OPERATOR_TENANT: 'ops',
    ADMIN_PASSWORD: 'correct horse battery staple',
    ADMIN_ONBOARDING: 'off',
  });
  return { old: pair(), fresh: pair() };
});

const TOKEN = setting({
  key: 'testEncryption.token',
  label: 'Token',
  schema: z.string(),
  default: '',
  secret: true,
});

@Workflow('e2e-encryption-done')
class DoneWorkflow implements WorkflowRunner<{ n: number }, number> {
  run(ctx: WorkflowContext, { n }: { n: number }) {
    return ctx.step('one', () => Promise.resolve(n + 1));
  }
}

/** The module that owns the columns: it lists them, as a real one does. */
@EncryptedColumns([encryptedNotes.body])
@Injectable()
class NotesColumns {}

@Module({
  imports: [SettingsModule.forFeature(defineSettings([TOKEN]))],
  providers: [NotesColumns, DoneWorkflow],
})
class OwnersModule {}

/** The app started with these keys, the first one current. */
const boot = (...pairs: { data: string; index: string }[]) => {
  process.env.DATA_ENCRYPTION_KEYS = pairs.map((pair) => pair.data).join(',');
  process.env.BLIND_INDEX_KEYS = pairs.map((pair) => pair.index).join(',');
  return bootModules(
    ...webhookModules(),
    QueuesModule,
    SharedWorkflowsModule,
    OwnersModule,
    EncryptionAdminModule,
  );
};

type Headers = Record<string, string>;
interface Status {
  upToDate: boolean;
  columns: {
    column: string;
    staleRows: number;
    clearRows: number;
    waitsFor: string | null;
  }[];
}

/** A key rotation, whole: values of every kind under the old key, the new one in front, the old one gone. */
describe('encryption admin (e2e)', () => {
  let app: NestNodeApplication;
  let operator: Headers;
  let outsider: Headers;
  let tenantA: string;
  let tenantB: string;
  let hook: { id: string; secret: string };
  const db = () => app.get<Database>(getDrizzleToken());

  /** Senders of `tenantId`, each with a secret under the app's current key. */
  const addSenders = (tenantId: string, ...names: string[]) =>
    app.get(Tenancy).run(tenantId, () =>
      db()
        .insert(incomingWebhookSenders)
        .values(
          names.map((name) => ({
            name,
            secret: app
              .get(EncryptionService)
              .encrypt(incomingWebhookSenders.secret, name, tenantId),
          })),
        ),
    );

  beforeAll(async () => {
    app = await boot(keys.old);
    operator = (await seededAdmin(app)).headers;
    const tenant = await tenantWithAdmin(app);
    outsider = tenant.admin.headers;
    tenantA = tenant.tenantId;
    tenantB = (await tenantWithAdmin(app)).tenantId;

    const encryption = app.get(EncryptionService);
    for (const id of [tenantA, tenantB]) {
      await app.get(Tenancy).run(id, () =>
        db()
          .insert(encryptedNotes)
          .values(
            encryption.seal(encryptedNotes.body, `secret of ${id}`, id) as {
              body: string;
              bodyIndex: string;
            },
          ),
      );
    }
    await app.get(Tenancy).run(tenantA, () =>
      db()
        .insert(incomingWebhookSenders)
        .values({
          name: 'erp',
          secret: encryption.encrypt(
            incomingWebhookSenders.secret,
            "the sender's",
            tenantA,
          ),
          previousSecret: encryption.encrypt(
            incomingWebhookSenders.previousSecret,
            'the one before',
            tenantA,
          ),
        }),
    );
    await addSenders(tenantB, 'erp', 'crm');
    await app.get(Tenancy).run(tenantA, () =>
      db()
        .insert(settingOverrides)
        .values({
          key: TOKEN.key,
          scope: 'tenant',
          secret: encryption.encrypt(settingOverrides.secret, 'of tenant A'),
          updatedBy: 'user:test',
        }),
    );
    await db()
      .insert(platformSettingValues)
      .values({
        key: TOKEN.key,
        secret: encryption.encrypt(
          platformSettingValues.secret,
          'of the platform',
        ),
        updatedBy: 'user:test',
      });
    await app.get(Secrets).loadOrCreate('test-unread', () => 'an app secret');
    await db()
      .insert(appSecrets)
      .values({ name: 'test-before-keys', value: 'from before the keys' });
    hook = await app.get(WebhookEndpoints).create({
      url: 'https://hooks.example.com/x',
      eventTypes: ['*'],
    });
    await app
      .get(WorkflowClient)
      .startAndWait(
        DoneWorkflow,
        { n: 1 },
        { id: 'test-done' },
        { timeout: '20s' },
      );
    await app.close();

    // Rotation: the new keys in front, the old ones kept.
    app = await boot(keys.fresh, keys.old);
  });
  afterAll(() => app?.close());

  const call = (method: 'GET' | 'POST', url: string, headers = operator) =>
    app.inject({ method, url, headers });

  const status = async () =>
    (await call('GET', '/v1/encryption/status')).json<Status>();

  /** The places with rows that need the old key, and how many. */
  const stale = ({ columns }: Status) =>
    columns
      .filter((entry) => entry.staleRows > 0)
      .sort((a, b) => a.column.localeCompare(b.column))
      .map((entry) => [entry.column, entry.staleRows]);

  /** What `keys:status` prints: a line per place, then whether the old keys may leave. */
  const printed = async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await app.get(KeyStatusCommand).run();
      return log.mock.calls.map(([line]) => String(line)).join('\n');
    } finally {
      log.mockRestore();
    }
  };

  it('is for operators only', async () => {
    const refused = await call('GET', '/v1/encryption/status', outsider);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'operator_required' });
    expect(
      (await call('POST', '/v1/encryption/reencryption', {})).statusCode,
    ).toBe(401);
  });

  it('counts what needs the old key, of every kind and in every tenant', async () => {
    const before = await status();
    expect(before).toMatchObject({
      enabled: true,
      dataKeyId: expect.any(String),
      upToDate: false,
    });
    expect(JSON.stringify(before)).not.toContain(keys.fresh.data);
    expect(stale(before)).toEqual([
      ['app_secrets.value', expect.any(Number)],
      ['incoming_webhook_senders.previous_secret', 1],
      ['incoming_webhook_senders.secret', 3],
      ['nest_webhooks.endpoints.secrets', 1],
      ['nest_workflows', expect.any(Number)],
      ['platform_setting_values.secret', 1],
      ['setting_overrides.secret', 1],
      ['test_encrypted_notes.body', 2],
    ]);
    // In the clear since before there were keys: to seal, but it needs no key.
    expect(
      before.columns.find((entry) => entry.column === 'app_secrets.value'),
    ).toMatchObject({ clearRows: 1 });
    expect(await printed()).toMatch(/\nNot up to date: run keys:reencrypt.*$/);
  });

  it('asks each tenant once, for all its encrypted columns together', async () => {
    // Under the current key already: not one of the counted.
    await addSenders(tenantB, 'current');
    let answer!: Status;
    const statements = await captured(async () => {
      answer = await status();
    });
    expect(stale(answer)).toEqual(
      expect.arrayContaining([
        ['incoming_webhook_senders.previous_secret', 1],
        ['incoming_webhook_senders.secret', 3],
        ['setting_overrides.secret', 1],
        ['test_encrypted_notes.body', 2],
      ]),
    );

    const counts = statements.filter(
      ({ text }) => text.includes('count(*)') && !text.includes('nest_'),
    );
    const everyTenant = await db().select({ id: tenants.id }).from(tenants);
    expect(everyTenant.length).toBeGreaterThan(2);
    // One more outside every tenant, for the columns of none.
    expect(counts.map(({ tenantId }) => tenantId).sort()).toEqual(
      ['', ...everyTenant.map(({ id }) => id)].sort(),
    );
  });

  it('moves every value it can to the current key, and says not yet while a workflow holds the old one', async () => {
    const queued = await call('POST', '/v1/encryption/reencryption');
    expect(queued.statusCode).toBe(200);
    // Two tenants and what belongs to none.
    expect(queued.json()).toEqual({ queued: 3 });
    await vi.waitFor(
      async () =>
        expect(stale(await status())).toEqual([
          ['nest_workflows', expect.any(Number)],
        ]),
      { timeout: 20_000 },
    );

    const after = await status();
    expect(after.upToDate).toBe(false);
    expect(after.columns.every((entry) => entry.clearRows === 0)).toBe(true);
    expect(
      after.columns.find((entry) => entry.column === 'nest_workflows')
        ?.waitsFor,
    ).toContain('WORKFLOWS_RETENTION_DAYS');
    expect(await printed()).toMatch(
      /nest_workflows +\d+ on an old key, waiting for their workflows to finish[^]*\nNot yet: keep the old keys.*$/,
    );
    // Nothing left that it can move, by a job or by hand (`keys:reencrypt`).
    expect((await call('POST', '/v1/encryption/reencryption')).json()).toEqual({
      queued: 0,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const reencrypt = app.get(KeyReencryptCommand);
      await expect(reencrypt.run([], {})).rejects.toThrow(/--yes/);
      await reencrypt.run([], { yes: true });
      expect(log).toHaveBeenLastCalledWith('Rewrote 0, 0 did not open.');
    } finally {
      log.mockRestore();
    }
    const entries = await app
      .get(Tenancy)
      .run(null, () =>
        db().select().from(auditLog).where(eq(auditLog.actor, 'system:ops')),
      );
    expect(entries).toMatchObject([
      {
        action: 'encryption.reencrypted',
        details: {
          rewritten: 0,
          failed: 0,
          operator: { user: expect.any(String), host: expect.any(String) },
          via: 'cli',
        },
      },
    ]);
  });

  it('says the old key may leave once nothing needs it, and then everything opens without it', async () => {
    await app.get(WorkflowClient).delete('test-done');
    expect(stale(await status())).toEqual([]);
    expect(await status()).toMatchObject({ upToDate: true });
    expect(await printed()).toMatch(
      /\nUp to date: .*, the others may leave\.$/,
    );
    await app.close();

    app = await boot(keys.fresh);
    const tenancy = app.get(Tenancy);
    const encryption = app.get(EncryptionService);
    for (const id of [tenantA, tenantB]) {
      const [note] = await tenancy.run(id, () =>
        db().select().from(encryptedNotes),
      );
      expect(encryption.decrypt(encryptedNotes.body, note!.body, id)).toBe(
        `secret of ${id}`,
      );
    }
    const [sender] = await tenancy.run(tenantA, () =>
      db().select().from(incomingWebhookSenders),
    );
    expect(
      encryption.decrypt(
        incomingWebhookSenders.secret,
        sender!.secret,
        tenantA,
      ),
    ).toBe("the sender's");
    const settings = app.get(SettingsService);
    expect(await tenancy.run(tenantA, () => settings.get(TOKEN))).toBe(
      'of tenant A',
    );
    expect(await tenancy.run(tenantB, () => settings.get(TOKEN))).toBe(
      'of the platform',
    );
    const secrets = app.get(Secrets);
    expect(await secrets.loadOrCreate('test-unread', () => 'another')).toBe(
      'an app secret',
    );
    expect(
      await secrets.loadOrCreate('test-before-keys', () => 'another'),
    ).toBe('from before the keys');
    expect(await app.get(WebhookEndpoints).getSecret(hook.id)).toBe(
      hook.secret,
    );
    // Signed with the key the app keeps in app_secrets: the session goes on.
    expect(await status()).toMatchObject({ upToDate: true });
  });
});
