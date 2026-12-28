import { randomUUID } from 'node:crypto';
import { Injectable, Module } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import {
  InMemoryMailTransport,
  type Mailable,
  type MailMessage,
  MailTransport,
} from '@nestjs/mail';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  accessModules,
  actingAs,
  member,
  operatorsWithAdmin,
  tenantWithAdmin,
} from '../../../test/access.js';
import { apiClient } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import type { Database } from '../../core/database/database.js';
import { PlatformMail } from '../../core/mail/mail-account.js';
import { EssentialMail } from '../../core/mail/mail.essential.js';
import { MAIL_QUEUE, MailQueue } from '../../core/mail/mail.queue.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccountModule } from '../../iam/account/account.module.js';
import { auditLog } from '../../iam/audit/audit.tables.js';
import { ImpersonationModule } from '../../iam/impersonation/impersonation.module.js';
import {
  credentialKind,
  CredentialProvider,
  CredentialRefusedError,
} from './credential-provider.js';
import { MAIL, type MailConnection } from './mail/mail-credentials.js';
import { ProviderCredentials } from './provider-credentials.js';
import { ProviderCredentialsModule } from './provider-credentials.module.js';
import { providerCredentials } from './provider-credentials.tables.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    APP_ROLE: 'all',
    MAIL_TRANSPORT: 'memory',
    MAIL_FROM: 'Platform <no-reply@platform.example>',
    PASSWORD_BREACH_CHECK: 'off',
    IMPERSONATION: 'on',
    OPERATOR_TENANT: `ops-${process.pid}-${Date.now()}`,
    // The whole file calls from one address.
    RATE_LIMIT_MULTIPLIER: '20',
    REDIS_PREFIX: `test-provider-credentials-${process.pid}-${Date.now()}`,
    DATA_ENCRYPTION_KEYS: 'ZmFrZS10ZXN0LWtleS1mb3ItY3JlZGVudGlhbHMtMDE=',
  });
});

/** What a project's own module would declare: a speech provider, here one that never leaves the test. */
interface Speech {
  speak(text: string): Promise<string>;
}
const SPEECH = credentialKind<Speech>('speech');
const speechFields = z.object({
  region: z.enum(['eu', 'us']).meta({ title: 'Region' }),
  apiKey: z.string().min(20).meta({ title: 'API key' }),
});

@CredentialProvider({
  kind: SPEECH,
  key: 'parrot',
  label: 'Parrot',
  fields: speechFields,
  secrets: ['apiKey'],
})
@Injectable()
class Parrot {
  connect({ apiKey, region }: z.infer<typeof speechFields>): Speech {
    return {
      speak: async (text) => {
        if (apiKey.startsWith('expired')) {
          throw new Error(`401: ${apiKey} has expired`);
        }
        return `${region}:${apiKey}:${text}`;
      },
    };
  }

  async check({ apiKey }: z.infer<typeof speechFields>) {
    if (apiKey.startsWith('wrong')) {
      throw new CredentialRefusedError(`unknown key ${apiKey}`);
    }
    if (apiKey.startsWith('down')) throw new Error('ECONNREFUSED');
  }
}

/** Every mail sent through a credential, by its user name. */
const sentThrough: { user: string; from: string; subject: string }[] = [];
class PostTransport extends MailTransport {
  constructor(private readonly user: string) {
    super();
  }

  send(message: MailMessage) {
    sentThrough.push({
      user: this.user,
      from: message.from.address,
      subject: message.subject,
    });
    return Promise.resolve({});
  }
}

const postFields = z.object({
  user: z.string(),
  password: z.string(),
  from: z.email(),
});

@CredentialProvider({
  kind: MAIL,
  key: 'post',
  label: 'Post office',
  fields: postFields,
  secrets: ['password'],
})
@Injectable()
class PostOffice {
  connect({ user, from }: z.infer<typeof postFields>): MailConnection {
    return { transport: new PostTransport(user), from };
  }
}

@Module({
  imports: [ProviderCredentialsModule],
  providers: [Parrot, PostOffice],
})
class ParrotModule {}

class Newsletter implements Mailable<{ subject: string }> {
  render({ subject }: { subject: string }) {
    return { subject, html: '<p>Hi</p>' };
  }
}
@EssentialMail()
class ResetLink extends Newsletter {}
@PlatformMail()
class Invitation extends Newsletter {}

type Headers = Record<string, string>;
const KEY = 'parrot-key-0123456789-wxyz';

describe('provider credentials (e2e)', () => {
  let app: NestNodeApplication;
  /** The operators' tenant (OPERATOR_TENANT), whose credentials are the platform's. */
  let ops: Awaited<ReturnType<typeof tenantWithAdmin>>;
  const db = () => app.get<Database>(getDrizzleToken());
  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    headers: Headers = {},
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/v1/provider-credentials${url}`,
      headers,
      ...(payload && { payload }),
    });

  /** A saved speech credential's id. */
  async function speech(
    headers: Headers,
    apiKey = KEY,
    name = `Parrot ${randomUUID().slice(0, 8)}`,
  ) {
    const created = await call('POST', '', headers, {
      kind: 'speech',
      provider: 'parrot',
      name,
      fields: { region: 'eu', apiKey },
    });
    if (created.statusCode !== 201) throw new Error(created.body);
    return created.json().id as string;
  }
  const useFor = async (
    headers: Headers,
    kind: string,
    credentialId: string | null,
    unitId?: string,
  ) =>
    (await call('PUT', `/defaults/${kind}`, headers, { credentialId, unitId }))
      .statusCode;
  const found = async (headers: Headers, id: string) =>
    (await call('GET', '', headers))
      .json()
      .items.find((item: { id: string }) => item.id === id);
  /** Which credential speech goes through in the tenant, and what it says. */
  const speak = (
    tenantId: string,
    choice?: { credentialId?: string; unitId?: string },
  ) =>
    app.get(Tenancy).run(tenantId, async () => {
      const account = await app
        .get(ProviderCredentials)
        .resolve(SPEECH, choice);
      return account?.run((client) => client.speak('hi'));
    });

  /** A tenant's member with a role holding just these actions on the credentials. */
  async function holding(
    tenant: { tenantId: string; admin: { headers: Headers } },
    ...actions: string[]
  ) {
    const role = await app.inject({
      method: 'POST',
      url: '/v1/access/roles',
      headers: tenant.admin.headers,
      payload: {
        name: `role-${randomUUID().slice(0, 8)}`,
        permissions: actions.map((action) => ({
          subject: 'ProviderCredential',
          action,
          conditions: [],
        })),
      },
    });
    if (role.statusCode !== 201) throw new Error(role.body);
    return member(app, tenant.tenantId, [role.json().id]);
  }

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      AccountModule,
      ImpersonationModule,
      ParrotModule,
    );
    ops = await operatorsWithAdmin(app);
  });
  afterAll(async () => {
    await app
      ?.get<Queue>(`BullQueue_${MAIL_QUEUE}`)
      .obliterate({ force: true });
    await app?.close();
  });

  it('describes the declared providers, the shipped ones too', async () => {
    const { admin } = await tenantWithAdmin(app);
    const { items, platform } = (
      await call('GET', '/providers', admin.headers)
    ).json();
    expect(platform).toBe(false);
    expect(items).toContainEqual({
      kind: 'speech',
      // No text of its own in a catalog.
      kindLabel: 'speech',
      key: 'parrot',
      label: 'Parrot',
      checked: true,
      fields: [
        expect.objectContaining({
          name: 'region',
          secret: false,
          options: ['eu', 'us'],
        }),
        expect.objectContaining({ name: 'apiKey', secret: true }),
      ],
    });
    expect(
      items
        .filter((item: { kind: string }) => item.kind === 'mail')
        .map((item: { key: string; checked: boolean }) => [
          item.key,
          item.checked,
        ])
        .sort(),
    ).toEqual([
      ['post', false],
      ['postmark', true],
      ['resend', true],
      ['sendgrid', true],
      ['ses', true],
      ['smtp', true],
    ]);
  });

  it('saves what the provider accepts, encrypted, and never shows it again', async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const created = await call('POST', '', admin.headers, {
      kind: 'speech',
      provider: 'parrot',
      name: 'Main Parrot',
      fields: { region: 'eu', apiKey: KEY },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json();
    expect(created.json()).toMatchObject({
      name: 'Main Parrot',
      fields: { region: 'eu' },
      hints: { apiKey: 'wxyz' },
      // The first of its kind is used at once.
      isDefault: true,
      unitIds: [],
      lastUsedAt: null,
      lastError: null,
    });
    const [row] = await app
      .get(Tenancy)
      .run(tenantId, () =>
        db()
          .select()
          .from(providerCredentials)
          .where(eq(providerCredentials.id, id)),
      );
    const entries = await app
      .get(Tenancy)
      .run(tenantId, () =>
        db().select().from(auditLog).where(eq(auditLog.targetId, id)),
      );
    expect(entries).toMatchObject([
      {
        action: 'provider-credential.created',
        details: { kind: 'speech', provider: 'parrot', name: 'Main Parrot' },
      },
      {
        action: 'provider-credential.default-set',
        details: { kind: 'speech', unitId: null },
      },
    ]);
    const list = await call('GET', '', admin.headers);
    for (const seen of [
      created.body,
      list.body,
      JSON.stringify(row),
      JSON.stringify(entries),
    ]) {
      expect(seen).not.toContain(KEY);
    }

    // A second of the kind; its name is its own.
    const again = await call('POST', '', admin.headers, {
      kind: 'speech',
      provider: 'parrot',
      name: 'Main Parrot',
      fields: { region: 'us', apiKey: KEY },
    });
    expect([again.statusCode, again.json().code]).toEqual([
      409,
      'credential_name_taken',
    ]);
  });

  it('saves nothing the provider refuses, or could not be asked about, or that does not fit', async () => {
    const { admin } = await tenantWithAdmin(app);
    const attempt = (fields: object, provider = 'parrot') =>
      call('POST', '', admin.headers, {
        kind: 'speech',
        provider,
        name: 'One',
        fields,
      });
    const refused = await attempt({
      region: 'eu',
      apiKey: 'wrong-key-0123456789',
    });
    expect([refused.statusCode, refused.json().code]).toEqual([
      422,
      'credential_refused',
    ]);
    // What the provider said is shown, not the key it said it about.
    expect(refused.json().detail).toContain('unknown key');
    expect(refused.body).not.toContain('wrong-key');

    const down = await attempt({
      region: 'eu',
      apiKey: 'down-key-01234567890',
    });
    expect([down.statusCode, down.json().code]).toEqual([
      502,
      'credential_check_failed',
    ]);

    const invalid = await attempt({ region: 'mars', apiKey: 'short', x: '1' });
    expect(invalid.statusCode).toBe(400);
    expect(
      invalid.json().errors.map((error: { path: string }) => error.path),
    ).toEqual(expect.arrayContaining(['fields.region', 'fields.apiKey']));
    expect((await attempt({}, 'unknown')).statusCode).toBe(400);
    expect((await call('GET', '', admin.headers)).json().items).toEqual([]);
  });

  it("goes through the record's choice, its unit's, the tenant's, then the platform's, from the next use", async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const unit = await app.inject({
      method: 'POST',
      url: '/v1/access/organizational-units',
      headers: admin.headers,
      payload: { type: 'team', name: 'North' },
    });
    const unitId = unit.json().id as string;

    // Nothing set anywhere: the environment's.
    expect(await speak(tenantId)).toBeUndefined();

    const platform = await speech(ops.admin.headers, 'platform-key-0123456789');
    expect(await useFor(ops.admin.headers, 'speech', platform)).toBe(204);
    expect(await speak(tenantId, { unitId })).toContain('platform-key');

    const own = await speech(admin.headers, 'tenant-key-0123456789');
    expect(await useFor(admin.headers, 'speech', own)).toBe(204);
    expect(await speak(tenantId, { unitId })).toContain('tenant-key');

    const units = await speech(admin.headers, 'unit-key-01234567890');
    expect(await useFor(admin.headers, 'speech', units, unitId)).toBe(204);
    expect(await speak(tenantId, { unitId })).toContain('unit-key');
    expect(await speak(tenantId)).toContain('tenant-key');
    expect(await found(admin.headers, units)).toMatchObject({
      isDefault: false,
      unitIds: [unitId],
      lastUsedAt: expect.any(String),
    });

    const chosen = await speech(admin.headers, 'record-key-0123456789');
    expect(await speak(tenantId, { credentialId: chosen, unitId })).toContain(
      'record-key',
    );
    // Another tenant's is not there to be chosen, the platform's own included.
    await expect(speak(tenantId, { credentialId: platform })).rejects.toThrow(
      'No speech credential',
    );

    // Replaced: the next use has the new key, with no restart.
    const replaced = await call('PATCH', `/${own}`, admin.headers, {
      fields: { region: 'us', apiKey: 'second-key-0123456789' },
    });
    expect(replaced.statusCode).toBe(200);
    expect(await speak(tenantId)).toBe('us:second-key-0123456789:hi');

    // Taken away: back to the next in line.
    expect(await useFor(admin.headers, 'speech', null)).toBe(204);
    expect(await speak(tenantId)).toContain('platform-key');
  });

  it('makes the first of a kind the default, and no later one', async () => {
    const { admin } = await tenantWithAdmin(app);
    const first = await speech(admin.headers);
    const second = await speech(admin.headers);
    expect(await found(admin.headers, first)).toMatchObject({
      isDefault: true,
    });
    expect(await found(admin.headers, second)).toMatchObject({
      isDefault: false,
    });
    // Taken away on purpose: another account does not bring it back.
    await useFor(admin.headers, 'speech', null);
    const third = await speech(admin.headers);
    expect(await found(admin.headers, third)).toMatchObject({
      isDefault: false,
    });
  });

  it('asks the provider about a saved one again, and keeps what it says', async () => {
    const { admin } = await tenantWithAdmin(app);
    const id = await speech(admin.headers);
    const test = () => call('POST', `/${id}/test`, admin.headers);
    const check = vi.spyOn(Parrot.prototype, 'check');
    try {
      check.mockRejectedValueOnce(new CredentialRefusedError(`${KEY} revoked`));
      const refused = await test();
      expect([refused.statusCode, refused.json()]).toMatchObject([
        200,
        {
          lastError: '[REDACTED] revoked',
          lastErrorAt: expect.any(String),
          // Asking is no use.
          lastUsedAt: null,
        },
      ]);
      expect(check).toHaveBeenLastCalledWith({ region: 'eu', apiKey: KEY });
      // One that can't be asked says nothing about the credential.
      check.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      const down = await test();
      expect([down.statusCode, down.json().code]).toEqual([
        502,
        'credential_check_failed',
      ]);
      expect((await found(admin.headers, id)).lastError).toContain('revoked');
      expect((await test()).json()).toMatchObject({
        lastError: null,
        lastErrorAt: null,
      });
    } finally {
      check.mockRestore();
    }

    const other = await tenantWithAdmin(app);
    expect(
      (await call('POST', `/${id}/test`, other.admin.headers)).statusCode,
    ).toBe(404);
    const post = await call('POST', '', admin.headers, {
      kind: 'mail',
      provider: 'post',
      name: 'Post',
      fields: { user: 'u', password: 'p', from: 'u@example.com' },
    });
    const unasked = await call(
      'POST',
      `/${post.json().id}/test`,
      admin.headers,
    );
    expect([unasked.statusCode, unasked.json().code]).toEqual([
      422,
      'credential_not_checkable',
    ]);
  });

  it("shows a tenant's credential failing, and never uses the platform's in its place", async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const id = await speech(admin.headers, 'expired-key-0123456789');
    await useFor(admin.headers, 'speech', id);
    await expect(speak(tenantId)).rejects.toThrow('401');
    const failing = await found(admin.headers, id);
    expect(failing).toMatchObject({
      lastError: '401: [REDACTED] has expired',
      lastErrorAt: expect.any(String),
    });
    await call('PATCH', `/${id}`, admin.headers, {
      fields: { region: 'eu', apiKey: KEY },
    });
    await speak(tenantId);
    expect(await found(admin.headers, id)).toMatchObject({
      lastError: null,
      lastErrorAt: null,
    });
  });

  it('asks every field again, the secrets too, and keeps them when only the name changes', async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const id = await speech(admin.headers);
    await useFor(admin.headers, 'speech', id);
    const partial = await call('PATCH', `/${id}`, admin.headers, {
      fields: { region: 'us' },
    });
    expect(partial.statusCode).toBe(400);
    const renamed = await call('PATCH', `/${id}`, admin.headers, {
      name: 'Renamed',
    });
    expect(renamed.json()).toMatchObject({ name: 'Renamed', isDefault: true });
    expect(await speak(tenantId)).toBe(`eu:${KEY}:hi`);
  });

  it('keeps one in use, and one of another kind or tenant out of a default', async () => {
    const { admin } = await tenantWithAdmin(app);
    const id = await speech(admin.headers);
    await useFor(admin.headers, 'speech', id);
    const inUse = await call('DELETE', `/${id}`, admin.headers);
    expect([inUse.statusCode, inUse.json().code]).toEqual([
      409,
      'credential_in_use',
    ]);
    expect(await useFor(admin.headers, 'mail', id)).toBe(422);
    expect(await useFor(admin.headers, 'speech', id, randomUUID())).toBe(422);
    const other = await tenantWithAdmin(app);
    expect(await useFor(other.admin.headers, 'speech', id)).toBe(404);
    expect(
      (await call('DELETE', `/${id}`, other.admin.headers)).statusCode,
    ).toBe(404);

    await useFor(admin.headers, 'speech', null);
    expect((await call('DELETE', `/${id}`, admin.headers)).statusCode).toBe(
      204,
    );
    expect(await found(admin.headers, id)).toBeUndefined();
  });

  it('is for people with its own permission, never while acting as someone else', async () => {
    const tenant = await tenantWithAdmin(app);
    const id = await speech(tenant.admin.headers);
    const statuses = async (headers: Headers) => [
      (await call('GET', '', headers)).statusCode,
      (await call('PATCH', `/${id}`, headers, { name: 'New' })).statusCode,
      (await call('POST', `/${id}/test`, headers)).statusCode,
    ];
    const editor = await member(app, tenant.tenantId, ['editor']);
    expect(await statuses(editor.headers)).toEqual([403, 403, 403]);
    const reader = await holding(tenant, 'read');
    expect(await statuses(reader.headers)).toEqual([200, 403, 403]);
    const holder = await holding(tenant, 'read', 'update');
    expect(await statuses(holder.headers)).toEqual([200, 200, 200]);
    const acting = await actingAs(app, tenant.admin, holder.id);
    expect(await statuses(acting)).toEqual([403, 403, 403]);
    const client = await apiClient(app, tenant.tenantId);
    expect(await statuses(client.headers)).toEqual([401, 401, 401]);
  });

  it("lets only a full administrator change the platform's", async () => {
    const holder = await holding(ops, 'read', 'update');
    const refused = await call('POST', '', holder.headers, {
      kind: 'speech',
      provider: 'parrot',
      name: 'Mine',
      fields: { region: 'eu', apiKey: KEY },
    });
    expect([refused.statusCode, refused.json().code]).toEqual([
      403,
      'administrator_required',
    ]);
    expect(
      (await call('GET', '/providers', ops.admin.headers)).json().platform,
    ).toBe(true);
    // The administrator may: the tests around this one do.
  });

  it("sends a tenant's mail through its own account, and account mail through the platform's", async () => {
    const environment = app.get<InMemoryMailTransport>(MailTransport, {
      strict: false,
    });
    const send = async (
      tenantId: string,
      mail: typeof Newsletter,
      account?: { credentialId?: string },
    ) => {
      const subject = randomUUID();
      await app
        .get(Tenancy)
        .run(tenantId, () =>
          app
            .get(MailQueue, { strict: false })
            .send(
              mail,
              { to: 'ann@example.com', data: { subject } },
              { account },
            ),
        );
      return vi.waitFor(
        () => {
          const through = sentThrough.find((sent) => sent.subject === subject);
          const plain = environment.mails.find(
            (sent) => sent.subject === subject,
          );
          const sent = through ?? (plain && { user: 'environment' });
          if (!sent) throw new Error('Not sent yet.');
          return sent;
        },
        { timeout: 15_000 },
      );
    };
    const post = async (headers: Headers, user: string) => {
      const created = await call('POST', '', headers, {
        kind: 'mail',
        provider: 'post',
        name: user,
        fields: { user, password: 'hunter2', from: `${user}@example.com` },
      });
      expect(created.json().hints).toEqual({});
      return created.json().id as string;
    };
    const { tenantId, admin } = await tenantWithAdmin(app);
    expect(await send(tenantId, Newsletter)).toEqual({ user: 'environment' });

    await useFor(admin.headers, 'mail', await post(admin.headers, 'tenant'));
    expect(await send(tenantId, Newsletter)).toMatchObject({
      user: 'tenant',
      from: 'tenant@example.com',
    });
    const campaign = await post(admin.headers, 'campaign');
    expect(
      await send(tenantId, Newsletter, { credentialId: campaign }),
    ).toMatchObject({ user: 'campaign' });
    for (const mail of [ResetLink, Invitation]) {
      expect(await send(tenantId, mail, { credentialId: campaign })).toEqual({
        user: 'environment',
      });
    }

    // The operators' own replaces the environment's, account mail included.
    const platform = await post(ops.admin.headers, 'platform');
    await useFor(ops.admin.headers, 'mail', platform);
    expect(await send(tenantId, ResetLink)).toMatchObject({ user: 'platform' });
    expect(await send(tenantId, Newsletter)).toMatchObject({ user: 'tenant' });
    const plain = await tenantWithAdmin(app);
    expect(await send(plain.tenantId, Newsletter)).toMatchObject({
      user: 'platform',
    });
  });
});
