import { randomBytes } from 'node:crypto';
import { InMemoryMailTransport, MailTransport } from '@nestjs/mail';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { getQueueToken } from '@nestjs/bullmq';
import { TransactionHost } from '@nestjs-cls/transactional';
import { getDrizzleToken } from '@nestjs/drizzle';
import { eq } from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { DevicesService } from './notifications.devices.service.js';
import { NotificationsService } from './notifications.service.js';
import { accessModules } from '../../../test/access.js';
import { browser, CheapPasswordsModule } from '../../../test/account.js';
import { createUser } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import { refreshTokens } from '../../iam/auth/auth.tables.js';
import { SessionPruneJob } from '../../iam/auth/session-prune.job.js';
import { MAIL_QUEUE } from '../../core/mail/mail.queue.js';
import { SharedOutboxModule } from '../../core/outbox/outbox.module.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { SecretsModule } from '../../core/secrets/secrets.module.js';
import { AccountModule } from '../../iam/account/account.module.js';
import { NotificationsModule } from './notifications.module.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    MAIL_TRANSPORT: 'memory',
    APP_ROLE: 'all',
    REDIS_PREFIX: `test-notifications-security-${process.pid}-${Date.now()}`,
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    PASSWORD_BREACH_CHECK: 'off',
    WEB_PUSH_SUBJECT: 'mailto:ops@example.com',
  });
});

describe('security notifications (e2e)', () => {
  let app: NestNodeApplication;
  let mailbox: InMemoryMailTransport;

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      SecretsModule,
      SharedOutboxModule,
      AccountModule,
      CheapPasswordsModule,
      NotificationsModule,
    );
    mailbox = app.get(MailTransport) as InMemoryMailTransport;
  });
  afterAll(async () => {
    await app
      ?.get<Queue>(getQueueToken(MAIL_QUEUE))
      .obliterate({ force: true });
    await app?.close();
  });

  it("stores an account's security alert in the tenant it acted in, with the account's one mail", async () => {
    const user = await createUser(app);
    const agent = browser(app);
    await agent.post('/v1/auth/sign-in', {
      email: user.email,
      password: user.password,
    });
    const changed = await agent.post('/v1/auth/password/change', {
      currentPassword: user.password,
      newPassword: `new ${randomBytes(12).toString('hex')} pass`,
    });
    expect(changed.statusCode).toBe(204);

    await vi.waitFor(
      async () => {
        const list = await agent.get('/v1/notifications');
        expect(list.statusCode).toBe(200);
        expect(list.json().items).toEqual([
          expect.objectContaining({
            type: 'security.password-changed',
            title: 'Password changed',
            link: '/account/security',
          }),
        ]);
      },
      { timeout: 30_000, interval: 250 },
    );
    await vi.waitFor(
      () =>
        expect(
          mailbox.mails.filter((mail) =>
            mail.to.some((to) => to.address === user.email),
          ),
        ).toHaveLength(1),
      { timeout: 15_000 },
    );
    const [mail] = mailbox.mails.filter((m) =>
      m.to.some((to) => to.address === user.email),
    );
    expect(mail!.subject).toBe('Your password was changed');

    // Mandatory: listed in the preferences, never switched off.
    const preferences = await agent.get('/v1/notifications/preferences');
    expect(preferences.statusCode).toBe(200);
    expect(JSON.stringify(preferences.json())).toContain(
      'security.password-changed',
    );
    // Its email is the account's own mail: not offered, refused by name.
    expect(
      preferences.json().types['security.password-changed'],
    ).not.toHaveProperty('email');
    const refused = await agent.put('/v1/notifications/preferences', {
      'security.password-changed': { email: 'immediate' },
    });
    expect(refused.statusCode).toBe(400);
  });

  describe('a browser registered with an access token', () => {
    /** A token client signed in, its browser registered for push. */
    async function tokenClient() {
      const user = await createUser(app);
      const client = browser(app);
      const { accessToken, refreshToken } = (
        await client.post('/v1/auth/token', {
          email: user.email,
          password: user.password,
        })
      ).json() as { accessToken: string; refreshToken: string };
      const bearer = { authorization: `Bearer ${accessToken}` };
      const register = (headers = bearer) =>
        app.inject({
          method: 'PUT',
          url: '/v1/devices',
          headers,
          payload: {
            name: 'App',
            subscription: {
              endpoint: `https://push.example.com/send/${user.user.id}`,
              keys: { p256dh: 'BPublicKey', auth: 's' },
            },
          },
        });
      expect((await register()).statusCode).toBe(200);
      const devices = async () =>
        (await app.get(DevicesService).forSending(user.user.id)).length;
      return { user, client, bearer, refreshToken, register, devices };
    }

    it('is forgotten when the password changes, and that token registers no other', async () => {
      const { user, register, devices } = await tokenClient();
      const agent = browser(app);
      await agent.post('/v1/auth/sign-in', {
        email: user.email,
        password: user.password,
      });
      const changed = await agent.post('/v1/auth/password/change', {
        currentPassword: user.password,
        newPassword: `new ${randomBytes(12).toString('hex')} pass`,
      });
      expect(changed.statusCode).toBe(204);
      await vi.waitFor(async () => expect(await devices()).toBe(0));

      // The access token still lives for some minutes.
      expect((await register()).statusCode).toBe(401);
      expect(await devices()).toBe(0);
    });

    it('stays through a step-up, and goes with the new sign-in', async () => {
      const { user, client, bearer, refreshToken, devices } =
        await tokenClient();
      const stepUp = await client.post(
        '/v1/auth/reauthenticate',
        { password: user.password, refreshToken },
        bearer,
      );
      expect(stepUp.statusCode).toBe(200);
      expect(await devices()).toBe(1);

      const { tokens } = stepUp.json() as { tokens: { refreshToken: string } };
      await client.post('/v1/auth/token/revoke', {
        refreshToken: tokens.refreshToken,
      });
      await vi.waitFor(async () => expect(await devices()).toBe(0));
    });

    it('is forgotten once its expired sign-in is pruned', async () => {
      const { user, devices } = await tokenClient();
      await app
        .get<Database>(getDrizzleToken())
        .update(refreshTokens)
        .set({ familyExpiresAt: new Date(Date.now() - 60_000) })
        .where(eq(refreshTokens.userId, user.user.id));
      await app.get(SessionPruneJob).run();
      expect(await devices()).toBe(0);
    });
  });

  it('settles an unread breach notice when the password changes', async () => {
    const user = await createUser(app);
    await app.get(Tenancy).run(user.tenantId, () =>
      app.get(TransactionHost).withTransaction(() =>
        app.get(NotificationsService).notify({
          type: 'security.password-breached',
          to: { kind: 'user', id: user.user.id },
          data: { ip: '127.0.0.1', at: new Date().toISOString() },
        }),
      ),
    );
    const agent = browser(app);
    await agent.post('/v1/auth/sign-in', {
      email: user.email,
      password: user.password,
    });
    const breachNotice = async () =>
      (await agent.get('/v1/notifications'))
        .json()
        .items.find(
          (item: { type: string }) =>
            item.type === 'security.password-breached',
        );
    expect(await breachNotice()).toMatchObject({ read: false });

    const changed = await agent.post('/v1/auth/password/change', {
      currentPassword: user.password,
      newPassword: `new ${randomBytes(12).toString('hex')} pass`,
    });
    expect(changed.statusCode).toBe(204);
    await vi.waitFor(
      async () => expect(await breachNotice()).toMatchObject({ read: true }),
      { timeout: 30_000, interval: 250 },
    );
  });
});
