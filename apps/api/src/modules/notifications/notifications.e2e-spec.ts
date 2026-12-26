import { createECDH, randomBytes } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { Transactional } from '@nestjs-cls/transactional';
import { getQueueToken } from '@nestjs/bullmq';
import { SessionService, SignInService } from '@nestjs/authentication';
import { Injectable, Module } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { InMemoryMailTransport, MailTransport } from '@nestjs/mail';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import {
  member,
  accessModules,
  tenantWithAdmin,
} from '../../../test/access.js';
import {
  accessTokenFor,
  cookieOf,
  createUser,
  signIn,
} from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import type { Database } from '../../core/database/database.js';
import {
  type MailDelivery,
  MailDeliveryPolicy,
} from '../../core/mail/mail-delivery.js';
import { MAIL_QUEUE } from '../../core/mail/mail.queue.js';
import { SharedOutboxModule } from '../../core/outbox/outbox.module.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { SecretsModule } from '../../core/secrets/secrets.module.js';
import { UnsafeDestinationError } from '../../core/http/safe-fetch.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { currentTenantScope } from '../../core/tenancy/tenant-scope.js';
import { AccessRecordFinder } from '../../iam/access/access-record-finder.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { definePermissions } from '../../iam/access/permissions.js';
import { auditLog } from '../../iam/audit/audit.tables.js';
import { refreshTokens, sessions, users } from '../../iam/auth/auth.tables.js';
import { SessionPruneJob } from '../../iam/auth/session-prune.job.js';
import { TenantsModule } from '../../iam/tenants/tenants.module.js';
import { TenantsService } from '../../iam/tenants/tenants.service.js';
import { Realtime } from '../realtime/realtime.service.js';
import { NotificationsSettleCommand } from './notifications.commands.js';
import { NotificationDelivery } from './notifications.delivery.js';
import { DevicesService } from './notifications.devices.service.js';
import { NotificationDigestJob } from './notifications.digest.job.js';
import { NotificationsModule } from './notifications.module.js';
import { PUSH_QUEUE, WebPushTransport } from './notifications.push.js';
import { NotificationRetentionJob } from './notifications.retention.job.js';
import {
  notificationCreated,
  unreadCountChanged,
} from './notifications.events.js';
import { NotificationsService } from './notifications.service.js';
import { notifications, pushDevices } from './notifications.tables.js';
import { UnsubscribeLinks } from './notifications.unsubscribe.js';
import { SubscriptionsService } from './subscriptions.service.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    MAIL_TRANSPORT: 'memory',
    APP_ROLE: 'all',
    REDIS_PREFIX: `test-notifications-${process.pid}-${Date.now()}`,
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    WEB_PUSH_SUBJECT: 'mailto:ops@example.com',
  });
});

const WIDGET = '0199a3f2-0000-7000-8000-000000000001';

/** A subject modules own: watchers need a record finder and a read permission. */
const WIDGET_PERMISSIONS = definePermissions({
  subjects: { Widget: { actions: { read: [] } } },
});

/** What a module that sends notifications does: inside the transaction of its change. */
@Injectable()
class Sender {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  @Transactional()
  send(input: Parameters<NotificationsService['notify']>[0]) {
    return this.notifications.notify(input);
  }

  @Transactional()
  async changeWidget(by: string) {
    return this.subscriptions.notifyWatchers({
      subject: 'Widget',
      recordId: WIDGET,
      row: { id: WIDGET },
      type: 'notification.test',
      data: { at: new Date().toISOString() },
      except: by,
    });
  }

  @Transactional()
  async watch(who: { kind: 'user'; id: string }) {
    await this.subscriptions.subscribe(who, {
      subject: 'Widget',
      recordId: WIDGET,
    });
  }
}

@AccessRecordFinder('Widget')
@Injectable()
class WidgetFinder {
  find(id: string) {
    return Promise.resolve(id === WIDGET ? { id } : null);
  }
}

/** Stands in for modules/deliverability: the tenants that switched their mail off. */
const mailOff = new Set<string>();
@MailDeliveryPolicy()
@Injectable()
class TenantMail implements MailDelivery {
  async mode() {
    return mailOff.has(currentTenantScope()?.tenantId ?? '') ? 'off' : 'all';
  }
  async consume() {
    return true;
  }
}

@Module({
  imports: [NotificationsModule, AccessModule.forFeature(WIDGET_PERMISSIONS)],
  providers: [Sender, WidgetFinder, TenantMail],
})
class SenderModule {}

type Headers = Record<string, string>;

describe('notifications (e2e)', () => {
  let app: NestNodeApplication;
  let tenantId: string;
  let mailbox: InMemoryMailTransport;
  let pushed: ReturnType<typeof vi.fn>;
  const db = () => app.get<Database>(getDrizzleToken());
  const inTenant = <T>(id: string, work: () => Promise<T>) =>
    app.get(Tenancy).run(id, work);

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      SecretsModule,
      SharedOutboxModule,
      TenantsModule,
      SenderModule,
    );
    mailbox = app.get(MailTransport) as InMemoryMailTransport;
    pushed = vi
      .spyOn(app.get(WebPushTransport), 'send')
      .mockResolvedValue({ statusCode: 201 });
    const tenant = await tenantWithAdmin(app);
    tenantId = tenant.tenantId;
  });
  afterAll(async () => {
    if (!app) return;
    for (const name of [MAIL_QUEUE, PUSH_QUEUE]) {
      await app.get<Queue>(getQueueToken(name)).obliterate({ force: true });
    }
    await app.close();
  });

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    headers: Headers,
    payload?: object,
  ) => app.inject({ method, url, headers, ...(payload && { payload }) });

  /** The subjects of the mail sent to an address (the queue's worker sends it). */
  const subjects = (address: string) =>
    mailbox.mails
      .filter((mail) => mail.to.some((to) => to.address === address))
      .map((mail) => mail.subject);

  const person = (roles: string[] = []) => member(app, tenantId, roles);

  /** Waits until the worker delivered a notification (its channels were served). */
  const delivered = (id: string) =>
    vi.waitFor(
      async () => {
        const [row] = await inTenant(tenantId, () =>
          db().select().from(notifications).where(eq(notifications.id, id)),
        );
        expect(row?.deliveredAt).toBeTruthy();
        return row;
      },
      { timeout: 20_000 },
    );

  /** A test notification to `who`, sent as the person themselves. */
  async function testNotification(who: { headers: Headers }) {
    const response = await call('POST', '/v1/notifications/test', who.headers);
    expect(response.statusCode).toBe(200);
    return (response.json() as { id: string }).id;
  }

  const send = (input: Parameters<Sender['send']>[0]) =>
    inTenant(tenantId, () => app.get(Sender).send(input));

  it('offers notification.created as a webhook event type, for API clients', async () => {
    const admin = (await tenantWithAdmin(app)).admin;
    const res = await call('GET', '/v1/webhook-event-types', admin.headers);
    expect(res.json().items).toContainEqual({
      group: 'notification',
      types: [
        expect.objectContaining({
          type: 'notification.created',
          subject: 'Notification',
        }),
      ],
    });
  });

  it('delivers: stored, listed, mailed, pushed to the registered browser and announced live; nobody else sees it', async () => {
    const alice = await person();
    const bob = await person();
    const realtime = vi.spyOn(app.get(Realtime), 'toPrincipal');
    const register = await call('PUT', '/v1/devices', alice.headers, {
      name: 'Laptop',
      subscription: {
        endpoint: 'https://push.example.com/send/alice',
        keys: { p256dh: 'BPublicKey', auth: 'secret-auth' },
      },
    });
    expect(register.statusCode).toBe(200);
    expect(
      (await call('GET', '/v1/devices', alice.headers)).json().items,
    ).toHaveLength(1);
    expect(
      (await call('GET', '/v1/devices/web-push', alice.headers)).json()
        .publicKey,
    ).toEqual(expect.any(String));

    const id = await testNotification(alice);
    await delivered(id);

    const list = (await call('GET', '/v1/notifications', alice.headers)).json();
    expect(list.items).toEqual([
      expect.objectContaining({
        id,
        type: 'notification.test',
        title: 'Test notification',
        read: false,
        count: 1,
      }),
    ]);
    expect(
      (
        await call('GET', '/v1/notifications/unread-count', alice.headers)
      ).json(),
    ).toEqual({ unread: 1, unreadCapped: false });
    expect(
      (await call('GET', '/v1/notifications', bob.headers)).json().items,
    ).toEqual([]);

    // The mail (immediate is the type's default), the live push and the browser.
    await vi.waitFor(() =>
      expect(subjects(alice.email)).toContain('Test notification'),
    );
    expect(realtime).toHaveBeenCalledWith(
      expect.objectContaining({ id: alice.id }),
      notificationCreated,
      expect.objectContaining({ id }),
    );
    expect(realtime).toHaveBeenCalledWith(
      expect.objectContaining({ id: alice.id }),
      unreadCountChanged,
      { unread: 1, unreadCapped: false },
    );
    await vi.waitFor(() => expect(pushed).toHaveBeenCalled());
    const [subscription, payload] = pushed.mock.calls.at(-1)!;
    expect(subscription).toMatchObject({
      endpoint: 'https://push.example.com/send/alice',
      keys: { p256dh: 'BPublicKey', auth: 'secret-auth' },
    });
    expect(JSON.parse(payload as string)).toMatchObject({
      title: 'Test notification',
    });
    // The secret is stored encrypted.
    const [stored] = await db()
      .select({ auth: pushDevices.auth })
      .from(pushDevices)
      .where(eq(pushDevices.endpoint, 'https://push.example.com/send/alice'));
    expect(stored!.auth).not.toBe('secret-auth');
  });

  // The mailer refuses a line break in a header (no injection): left in the
  // name, the mail would throw and the whole delivery fail, retried.
  it('mails a person whose name holds a line break, on one header line', async () => {
    const alice = await person();
    await db()
      .update(users)
      .set({ name: 'Alice\r\nBcc: eve@example.com' })
      .where(eq(users.id, alice.id));
    const id = await testNotification(alice);
    await delivered(id);
    await vi.waitFor(() =>
      expect(subjects(alice.email)).toContain('Test notification'),
    );
    const mail = mailbox.mails.find((each) =>
      each.to.some((to) => to.address === alice.email),
    );
    expect(mail!.to).toEqual([
      { name: 'Alice Bcc: eve@example.com', address: alice.email },
    ]);
    expect(mail!.bcc).toEqual([]);
  });

  describe('a member whose address nobody proved', () => {
    /** Someone signed them up: the address may be a stranger's. */
    async function unproved() {
      const { user } = await createUser(app, {
        tenantId,
        emailVerified: false,
      });
      return { ...user, ...(await accessTokenFor(app, user.id, tenantId)) };
    }

    it('gets no mail, of a mandatory notice neither, and finds both in the app', async () => {
      const { id, email, headers } = await unproved();
      const ids = [
        await testNotification({ headers }),
        ...(await send({
          type: 'security.break-glass-started',
          to: `user:${id}`,
          data: {
            operator: 'ops@acme.dev',
            reason: 'Ticket 1',
            expiresAt: new Date().toISOString(),
          },
        })),
      ];
      for (const each of ids) {
        expect(await delivered(each)).toMatchObject({
          emailedAt: null,
          digest: null,
        });
      }
      const listed = await call('GET', '/v1/notifications', headers);
      expect(
        (listed.json().items as { id: string }[]).map((each) => each.id).sort(),
      ).toEqual([...ids].sort());
      expect(subjects(email)).toEqual([]);
    });

    it('is left out of the digest', async () => {
      const { email, headers } = await unproved();
      const id = await testNotification({ headers });
      await delivered(id);
      // Flagged while the address was proved, or by the release before.
      await inTenant(tenantId, () =>
        db()
          .update(notifications)
          .set({ digest: 'daily', digestDueAt: new Date(), emailedAt: null })
          .where(eq(notifications.id, id)),
      );
      await app.get(NotificationDigestJob).run(new Date(Date.now() + 1000));
      const [row] = await inTenant(tenantId, () =>
        db().select().from(notifications).where(eq(notifications.id, id)),
      );
      expect(row).toMatchObject({ digest: null, emailedAt: null });
      expect(subjects(email)).toEqual([]);
    });
  });

  it("marks read one, then all; removes one; never touches another person's", async () => {
    const alice = await person();
    const bob = await person();
    const first = await testNotification(alice);
    const second = await testNotification(alice);
    const third = await testNotification(alice);

    const read = await call(
      'POST',
      `/v1/notifications/${first}/read`,
      alice.headers,
    );
    expect(read.json()).toMatchObject({ id: first, read: true });
    expect(
      (await call('POST', `/v1/notifications/${first}/read`, bob.headers))
        .statusCode,
    ).toBe(404);
    expect(
      (await call('DELETE', `/v1/notifications/${second}`, bob.headers))
        .statusCode,
    ).toBe(404);
    expect(
      (await call('DELETE', `/v1/notifications/${second}`, alice.headers))
        .statusCode,
    ).toBe(204);
    expect(
      (await call('GET', '/v1/notifications?read=false', alice.headers))
        .json()
        .items.map((item: { id: string }) => item.id),
    ).toEqual([third]);
    expect(
      (
        await call('POST', '/v1/notifications/read-all', alice.headers, {})
      ).json(),
    ).toEqual({ updated: 1 });
    expect(
      (
        await call('GET', '/v1/notifications/unread-count', alice.headers)
      ).json().unread,
    ).toBe(0);
  });

  it('keeps one notification per key, counted up, newest and unread again', async () => {
    const alice = await person();
    const to = { kind: 'user' as const, id: alice.id };
    const data = { at: new Date().toISOString() };
    const [first] = await send({
      type: 'notification.test',
      to,
      data,
      key: 'k1',
    });
    await call('POST', `/v1/notifications/${first}/read`, alice.headers);
    const [second] = await send({
      type: 'notification.test',
      to,
      data,
      key: 'k1',
    });
    expect(second).not.toBe(first);
    const items = (await call('GET', '/v1/notifications', alice.headers)).json()
      .items;
    expect(items).toEqual([
      expect.objectContaining({ id: second, key: 'k1', count: 2, read: false }),
    ]);
  });

  it('refuses a type nobody declared, and the system principal is told nothing', async () => {
    await expect(
      send({ type: 'nobody.declared', to: 'user:x', data: {} }),
    ).rejects.toThrow(/not declared/);
    expect(
      await send({
        type: 'notification.test',
        to: 'system:job',
        data: { at: new Date().toISOString() },
      }),
    ).toEqual([]);
  });

  it('shows each tenant its own notifications', async () => {
    const alice = await person();
    const other = await tenantWithAdmin(app);
    await testNotification(alice);
    expect(
      (await call('GET', '/v1/notifications', other.admin.headers)).json()
        .items,
    ).toEqual([]);
  });

  it('lists the types and takes preferences, refusing what is not valid by name', async () => {
    const alice = await person();
    const types = (
      await call('GET', '/v1/notifications/types', alice.headers)
    ).json();
    // The watched records' types (record.*) are declared by the module too.
    expect(
      types.items.filter((item: { type: string }) =>
        item.type.startsWith('notification.'),
      ),
    ).toEqual([
      expect.objectContaining({
        type: 'notification.test',
        label: 'Test notification',
        mandatory: false,
        channels: { email: 'immediate', push: true },
      }),
    ]);
    expect(
      (
        await call('GET', '/v1/notifications/preferences', alice.headers)
      ).json(),
    ).toMatchObject({
      types: { 'notification.test': { email: 'immediate', push: true } },
    });

    const put = (body: object) =>
      call('PUT', '/v1/notifications/preferences', alice.headers, body);
    const updated = await put({ 'notification.test': { email: 'daily' } });
    expect(updated.json()).toMatchObject({
      types: { 'notification.test': { email: 'daily', push: true } },
    });
    for (const [body, path] of [
      [{ 'notification.test': { email: 'often' } }, 'notification.test.email'],
      [{ 'nope.type': { email: false } }, 'nope.type'],
      [{ 'notification.test': { sms: true } }, 'notification.test.sms'],
    ] as const) {
      const bad = await put(body);
      expect(bad.statusCode).toBe(400);
      expect(bad.json().errors.map((e: { path: string }) => e.path)).toContain(
        path,
      );
    }
    // Back to the defaults: an empty body replaces the overrides.
    await put({});
    expect(
      (await call('GET', '/v1/notifications/preferences', alice.headers)).json()
        .types['notification.test'].email,
    ).toBe('immediate');
  });

  it('bundles a daily preference into a digest mail, once', async () => {
    const alice = await person();
    await call('PUT', '/v1/notifications/preferences', alice.headers, {
      'notification.test': { email: 'daily' },
    });
    const ids = [await testNotification(alice), await testNotification(alice)];
    for (const id of ids) {
      const row = await delivered(id);
      expect(row?.digest).toBe('daily');
      expect(row?.emailedAt).toBeNull();
    }
    expect(subjects(alice.email)).toEqual([]);
    // The digest is due at the next 08:00 of the recipient's day: two days on.
    const due = new Date(Date.now() + 2 * 86_400_000);
    const first = await app.get(NotificationDigestJob).run(due);
    expect(first.mails).toBeGreaterThanOrEqual(1);
    await vi.waitFor(() =>
      expect(subjects(alice.email)).toEqual(['2 new notifications in api']),
    );
    const rows = await inTenant(tenantId, () =>
      db()
        .select()
        .from(notifications)
        .where(eq(notifications.recipient, `user:${alice.id}`)),
    );
    expect(rows.every((row) => row.digest === null && row.emailedAt)).toBe(
      true,
    );
    // Run again: nothing is left to send.
    await app.get(NotificationDigestJob).run(due);
    expect(subjects(alice.email)).toHaveLength(1);
  });

  it('leaves a tenant that switched its mail off out of the digest', async () => {
    const bob = await person();
    await call('PUT', '/v1/notifications/preferences', bob.headers, {
      'notification.test': { email: 'daily' },
    });
    const id = await testNotification(bob);
    expect((await delivered(id))?.digest).toBe('daily');
    mailOff.add(tenantId);
    try {
      await app
        .get(NotificationDigestJob)
        .run(new Date(Date.now() + 2 * 86_400_000));
    } finally {
      mailOff.delete(tenantId);
    }
    // Not waiting to be sent later, and not marked as mailed.
    const [row] = await inTenant(tenantId, () =>
      db().select().from(notifications).where(eq(notifications.id, id)),
    );
    expect(row).toMatchObject({ digest: null, emailedAt: null });
    expect(subjects(bob.email)).toEqual([]);
  });

  it("holds a push back during quiet hours, and the quiet hours are the person's to set", async () => {
    const alice = await person();
    await call('PUT', '/v1/devices', alice.headers, {
      name: 'Phone',
      subscription: {
        endpoint: 'https://push.example.com/send/alice-phone',
        keys: { p256dh: 'BPublicKey', auth: 'secret' },
      },
    });
    const hour = (offset: number) =>
      String((new Date().getUTCHours() + 24 + offset) % 24).padStart(2, '0') +
      ':00';
    const set = await call(
      'PUT',
      '/v1/notifications/quiet-hours',
      alice.headers,
      {
        start: hour(-1),
        end: hour(2),
      },
    );
    expect(set.json().quietHours).toMatchObject({
      start: hour(-1),
      end: hour(2),
      timezone: 'UTC',
    });
    const id = await testNotification(alice);
    await delivered(id);
    const devices = (await call('GET', '/v1/devices', alice.headers)).json()
      .items;
    const queue = app.get<Queue>(getQueueToken(PUSH_QUEUE));
    const job = await queue.getJob(`push-${id}-${devices[0].id}`);
    expect(job?.opts.delay).toBeGreaterThan(0);

    const cleared = await call(
      'DELETE',
      '/v1/notifications/quiet-hours',
      alice.headers,
    );
    expect(cleared.json()).toEqual({ quietHours: null });
    expect(
      (
        await call('PUT', '/v1/notifications/quiet-hours', alice.headers, {
          start: '08:00',
          end: '08:00',
        })
      ).statusCode,
    ).toBe(400);
  });

  it('unsubscribes with the mail link, without signing in: described by GET, done by POST, only that type', async () => {
    const alice = await person();
    const links = app.get(UnsubscribeLinks);
    const token = await links.signType(alice.id, 'notification.test');

    const described = await app.inject({
      method: 'GET',
      url: `/v1/notifications/unsubscribe/${token}`,
    });
    expect(described.json()).toEqual({
      kind: 'type',
      label: 'Test notification',
    });
    // A GET changes nothing.
    expect(
      (await call('GET', '/v1/notifications/preferences', alice.headers)).json()
        .types['notification.test'].email,
    ).toBe('immediate');

    const post = () =>
      app.inject({
        method: 'POST',
        url: `/v1/notifications/unsubscribe/${token}`,
        payload: { 'List-Unsubscribe': 'One-Click' },
      });
    expect((await post()).statusCode).toBe(204);
    expect((await post()).statusCode).toBe(204);
    expect(
      (await call('GET', '/v1/notifications/preferences', alice.headers)).json()
        .types['notification.test'],
    ).toEqual({ email: false, push: true });

    for (const bad of [`${token}x`, 'garbage', `${token.split('.')[0]}.AAAA`]) {
      const response = await app.inject({
        method: 'POST',
        url: `/v1/notifications/unsubscribe/${bad}`,
        payload: { 'List-Unsubscribe': 'One-Click' },
      });
      expect(response.statusCode).toBe(400);
    }
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/v1/notifications/unsubscribe/${token}`,
          payload: { nope: true },
        })
      ).statusCode,
    ).toBe(400);
    const digest = await links.signDigests(alice.id, ['hourly']);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/notifications/unsubscribe/${digest}`,
        })
      ).json(),
    ).toEqual({ kind: 'digest', modes: ['hourly'] });
  });

  it('deletes old read notifications and any past the maximum age, nightly', async () => {
    const alice = await person();
    const to = { kind: 'user' as const, id: alice.id };
    const data = { at: new Date().toISOString() };
    const [oldRead] = await send({ type: 'notification.test', to, data });
    const [oldUnread] = await send({ type: 'notification.test', to, data });
    const [ancient] = await send({ type: 'notification.test', to, data });
    const [fresh] = await send({ type: 'notification.test', to, data });
    const days = (n: number) => new Date(Date.now() - n * 86_400_000);
    await inTenant(tenantId, async () => {
      const set = (
        id: string,
        values: Partial<typeof notifications.$inferInsert>,
      ) =>
        db().update(notifications).set(values).where(eq(notifications.id, id));
      await set(oldRead!, { readAt: days(100) });
      await set(oldUnread!, { createdAt: days(100) });
      await set(ancient!, { createdAt: days(400) });
      await set(fresh!, { readAt: days(1) });
    });
    await app.get(NotificationRetentionJob).run();
    const left = await inTenant(tenantId, () =>
      db()
        .select({ id: notifications.id })
        .from(notifications)
        .where(eq(notifications.recipient, `user:${alice.id}`)),
    );
    expect(left.map((row) => row.id).sort()).toEqual(
      [oldUnread!, fresh!].sort(),
    );
  });

  it("tells the watchers of a record but the one who changed it, and those who may no longer read it; lists and ends one's own watching", async () => {
    const alice = await person(['administrator']);
    const bob = await person(['administrator']);
    // Watched while they could read it; their role was taken away since.
    const carol = await person();
    const sender = app.get(Sender);
    await inTenant(tenantId, async () => {
      await sender.watch({ kind: 'user', id: alice.id });
      await sender.watch({ kind: 'user', id: bob.id });
      await sender.watch({ kind: 'user', id: carol.id });
    });
    const ids = await inTenant(tenantId, () =>
      sender.changeWidget(`user:${bob.id}`),
    );
    expect(ids).toHaveLength(1);
    expect(
      (await call('GET', '/v1/notifications', carol.headers)).json().items,
    ).toEqual([]);
    const mine = (await call('GET', '/v1/notifications', alice.headers)).json()
      .items;
    expect(mine.map((item: { id: string }) => item.id)).toContain(ids[0]);
    expect(
      (await call('GET', '/v1/notifications', bob.headers))
        .json()
        .items.map((item: { id: string }) => item.id),
    ).not.toContain(ids[0]);

    const watched = (
      await call('GET', '/v1/subscriptions?subject=Widget', alice.headers)
    ).json();
    expect(watched.items).toEqual([
      expect.objectContaining({ subject: 'Widget', recordId: WIDGET }),
    ]);
    expect(
      (
        await call(
          'DELETE',
          `/v1/subscriptions/Widget/${WIDGET}`,
          alice.headers,
        )
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await call(
          'DELETE',
          `/v1/subscriptions/Widget/${WIDGET}`,
          alice.headers,
        )
      ).statusCode,
    ).toBe(404);
  });

  it('lets a person watch a record they may read, and answers 404 for any other', async () => {
    const reader = await person(['administrator']);
    const stranger = await person();
    expect(
      (await call('PUT', `/v1/subscriptions/Widget/${WIDGET}`, reader.headers))
        .statusCode,
    ).toBe(204);
    expect(
      await inTenant(tenantId, () =>
        app
          .get(SubscriptionsService)
          .isWatching(
            { kind: 'user', id: reader.id },
            { subject: 'Widget', recordId: WIDGET },
          ),
      ),
    ).toBe(true);
    for (const [who, id] of [
      [stranger, WIDGET],
      [reader, '0199a3f2-0000-7000-8000-00000000ffff'],
    ] as const) {
      expect(
        (await call('PUT', `/v1/subscriptions/Widget/${id}`, who.headers))
          .statusCode,
      ).toBe(404);
    }
  });

  it('moves a browser to whoever registers it last, and removes it on request', async () => {
    const alice = await person();
    const bob = await person();
    const subscription = {
      endpoint: 'https://push.example.com/send/shared',
      keys: { p256dh: 'BPublicKey', auth: 'secret' },
    };
    await call('PUT', '/v1/devices', alice.headers, {
      name: 'Shared',
      subscription,
    });
    const moved = await call('PUT', '/v1/devices', bob.headers, {
      name: 'Shared',
      subscription,
    });
    expect(moved.statusCode).toBe(200);
    expect(
      (await call('GET', '/v1/devices', alice.headers)).json().items,
    ).toEqual([]);
    const { id } = moved.json() as { id: string };
    expect(
      (await call('DELETE', `/v1/devices/${id}`, alice.headers)).statusCode,
    ).toBe(404);
    expect(
      (await call('DELETE', `/v1/devices/${id}`, bob.headers)).statusCode,
    ).toBe(204);
  });

  it('forgets every browser of a person who signs out everywhere, nobody else’s', async () => {
    const alice = await person();
    const bob = await person();
    for (const [who, endpoint] of [
      [alice, 'https://push.example.com/send/alice-everywhere'],
      [bob, 'https://push.example.com/send/bob-stays'],
    ] as const) {
      await call('PUT', '/v1/devices', who.headers, {
        name: 'Browser',
        subscription: { endpoint, keys: { p256dh: 'BPublicKey', auth: 's' } },
      });
    }
    await app.get(SignInService).signOutEverywhere(alice.id);
    await vi.waitFor(async () =>
      expect(await app.get(DevicesService).forSending(alice.id)).toEqual([]),
    );
    expect(await app.get(DevicesService).forSending(bob.id)).toHaveLength(1);
  });

  it('pushes nothing to a browser whose token sign-in went idle for good', async () => {
    const alice = await person();
    // `person()` signs in with an access token; a cookie session besides.
    for (const [headers, name] of [
      [(await signIn(app, alice.email)).headers, 'browser-session'],
      [alice.headers, 'token-client'],
    ] as const) {
      await call('PUT', '/v1/devices', headers, {
        name,
        subscription: {
          endpoint: `https://push.example.com/send/${name}-${alice.id}`,
          keys: { p256dh: 'BPublicKey', auth: 's' },
        },
      });
    }
    const devices = app.get(DevicesService);
    const before = await devices.forSending(alice.id);
    expect(before).toHaveLength(2);
    // No refresh for the idle lifetime: every refresh token has lapsed.
    await db()
      .update(refreshTokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(refreshTokens.userId, alice.id));

    const after = await devices.forSending(alice.id);
    expect(after.map((device) => device.endpoint)).toEqual([
      expect.stringContaining('browser-session'),
    ]);
    // A push held back by quiet hours asks again.
    const lapsed = before.find((d) => d.endpoint.includes('token-client'))!;
    expect(await devices.find(lapsed.id, alice.id)).toBeUndefined();
  });

  it('keeps the 20 browsers a person’s app saw last', async () => {
    const alice = await person();
    const register = (n: number) =>
      call('PUT', '/v1/devices', alice.headers, {
        name: `Browser ${n}`,
        subscription: {
          endpoint: `https://push.example.com/send/${n}-${alice.id}`,
          keys: { p256dh: 'BPublicKey', auth: 's' },
        },
      });
    for (let n = 0; n < 20; n++) await register(n);
    // Seen again: the second is now the one unseen the longest.
    await register(0);
    await register(20);
    const names = (await call('GET', '/v1/devices', alice.headers))
      .json()
      .items.map((device: { name: string }) => device.name);
    expect(names).toHaveLength(20);
    expect(names).toContain('Browser 0');
    expect(names).toContain('Browser 20');
    expect(names).not.toContain('Browser 1');
  });

  describe('a browser sign-in that ends', () => {
    /** Alice signed in on two browsers, each registered for push under its own session. */
    async function twoBrowsers(tenant = tenantId) {
      const alice = await member(app, tenant);
      const browsers = [];
      for (const name of ['laptop', 'phone']) {
        const { cookie } = await signIn(app, alice.email);
        const endpoint = `https://push.example.com/send/${name}-${alice.id}`;
        const response = await call(
          'PUT',
          '/v1/devices',
          { cookie },
          {
            name,
            subscription: {
              endpoint,
              keys: { p256dh: 'BPublicKey', auth: 's' },
            },
          },
        );
        expect(response.statusCode).toBe(200);
        browsers.push({ cookie, endpoint, session: await sessionOf(cookie) });
      }
      return { alice, laptop: browsers[0]!, phone: browsers[1]! };
    }

    const sessionOf = async (cookie: string) =>
      (await app
        .get(SessionService)
        .validate(cookie.slice(cookie.indexOf('=') + 1)))!;

    const endpointsOf = async (userId: string) =>
      (await app.get(DevicesService).forSending(userId)).map(
        (device) => device.endpoint,
      );

    it('signing out forgets its browser only, after a rotation too', async () => {
      const { alice, laptop, phone } = await twoBrowsers();
      // A new session id (a step-up, a tenant switch) is the same sign-in.
      const rotated = await app.get(SessionService).rotate(laptop.session);
      expect(await endpointsOf(alice.id)).toHaveLength(2);

      const signedOut = await call('POST', '/v1/auth/sign-out', {
        cookie: cookieOf(rotated!.cookie),
      });
      expect(signedOut.statusCode).toBe(204);
      expect(await endpointsOf(alice.id)).toEqual([phone.endpoint]);
    });

    it('revoking it from the other browser forgets its browser only', async () => {
      const { alice, laptop, phone } = await twoBrowsers();
      // What DELETE /auth/sessions/:id does, from the phone.
      expect(
        await app
          .get(SessionService)
          .revoke(laptop.session.id, { userId: alice.id }),
      ).toBe(true);
      expect(await endpointsOf(alice.id)).toEqual([phone.endpoint]);
    });

    it('deactivating a tenant forgets the browsers signed in to it', async () => {
      const closing = (await tenantWithAdmin(app)).tenantId;
      const gone = await twoBrowsers(closing);
      const kept = await twoBrowsers();
      // What a deactivation (PATCH /tenants/:id, a deletion request) does after its commit.
      await app.get(TenantsService).afterDeactivation(closing);
      expect(await endpointsOf(gone.alice.id)).toEqual([]);
      expect(await endpointsOf(kept.alice.id)).toHaveLength(2);
    });

    it('pruning its expired session forgets its browser only', async () => {
      const { alice, laptop, phone } = await twoBrowsers();
      await db()
        .update(sessions)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(sessions.id, laptop.session.id));
      await app.get(SessionPruneJob).run();
      expect(await endpointsOf(alice.id)).toEqual([phone.endpoint]);
    });
  });

  it('never sends a held-back push to the account a browser moved to since', async () => {
    const alice = await person();
    const bob = await person();
    const subscription = {
      endpoint: 'https://push.example.com/send/moved-while-quiet',
      keys: { p256dh: 'BPublicKey', auth: 'secret' },
    };
    await call('PUT', '/v1/devices', alice.headers, {
      name: 'Shared',
      subscription,
    });
    const hour = (offset: number) =>
      String((new Date().getUTCHours() + 24 + offset) % 24).padStart(2, '0') +
      ':00';
    await call('PUT', '/v1/notifications/quiet-hours', alice.headers, {
      start: hour(-1),
      end: hour(2),
    });
    const id = await testNotification(alice);
    await delivered(id);
    const [device] = (await call('GET', '/v1/devices', alice.headers)).json()
      .items as { id: string }[];
    const queue = app.get<Queue>(getQueueToken(PUSH_QUEUE));
    const job = (await queue.getJob(`push-${id}-${device!.id}`))!;
    expect(job.opts.delay).toBeGreaterThan(0);

    // Bob signs in on the same browser while the push waits: the row moves to him, its id kept.
    const moved = await call('PUT', '/v1/devices', bob.headers, {
      name: 'Shared',
      subscription,
    });
    expect(moved.json().id).toBe(device!.id);

    // Due now: the worker runs it, and the browser hears nothing written for Alice.
    await job.promote();
    await vi.waitFor(
      async () => {
        const done = (await queue.getJob(job.id!))!;
        expect(await done.getState()).toBe('completed');
        expect(done.returnvalue).toEqual({ sent: false });
      },
      { timeout: 20_000 },
    );
    expect(
      pushed.mock.calls.filter(
        ([sent]) =>
          (sent as { endpoint: string }).endpoint === subscription.endpoint,
      ),
    ).toEqual([]);
    // Bob's registration is untouched.
    expect(
      (await call('GET', '/v1/devices', bob.headers)).json().items,
    ).toMatchObject([{ id: device!.id }]);
  });

  it('forgets a browser the push service says is gone', async () => {
    const alice = await person();
    await call('PUT', '/v1/devices', alice.headers, {
      name: 'Gone',
      subscription: {
        endpoint: 'https://push.example.com/send/gone',
        keys: { p256dh: 'BPublicKey', auth: 'secret' },
      },
    });
    const { WebPushError } = await import('web-push');
    const error = new WebPushError(
      'gone',
      410,
      {},
      '',
      'https://push.example.com',
    );
    pushed.mockRejectedValueOnce(error);
    await testNotification(alice);
    await vi.waitFor(
      async () =>
        expect(
          (await call('GET', '/v1/devices', alice.headers)).json().items,
        ).toEqual([]),
      { timeout: 20_000 },
    );
  });

  it('refuses a push endpoint that is not https, carries credentials, or is a private or metadata address', async () => {
    const alice = await person();
    for (const endpoint of [
      'http://push.example.com/send/alice',
      'https://user:secret@push.example.com/send/alice',
      'https://169.254.169.254/latest/meta-data',
      'https://127.0.0.1:8443/send',
      'https://[::1]/send',
      'https://10.0.0.5/send',
    ]) {
      const response = await call('PUT', '/v1/devices', alice.headers, {
        name: 'Laptop',
        subscription: {
          endpoint,
          keys: { p256dh: 'BPublicKey', auth: 'secret' },
        },
      });
      expect(response.statusCode, endpoint).toBe(400);
    }
    expect(
      (await call('GET', '/v1/devices', alice.headers)).json().items,
    ).toEqual([]);
  });

  it('never connects the real push transport to a private address, by name or by IP literal', async () => {
    // A listener on this machine stands for an internal service.
    let connections = 0;
    const listener = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => listener.listen(0, resolve));
    const { port } = listener.address() as AddressInfo;
    // Real keys: web-push encrypts before it connects, and must get that far.
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const keys = {
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    };
    const real = new WebPushTransport();
    pushed.mockImplementation((...args: Parameters<WebPushTransport['send']>) =>
      real.send(...args),
    );
    try {
      // A host name passes the schema; what it resolves to is refused at connect.
      const alice = await person();
      const register = await call('PUT', '/v1/devices', alice.headers, {
        name: 'Laptop',
        subscription: { endpoint: `https://localhost:${port}/send`, keys },
      });
      expect(register.statusCode).toBe(200);
      const id = await testNotification(alice);
      await delivered(id);
      const queue = app.get<Queue>(getQueueToken(PUSH_QUEUE));
      const [device] = (await call('GET', '/v1/devices', alice.headers)).json()
        .items as { id: string }[];
      const job = await vi.waitFor(
        async () => {
          const found = (await queue.getJob(`push-${id}-${device!.id}`))!;
          expect(found.attemptsMade).toBeGreaterThan(0);
          return found;
        },
        { timeout: 20_000 },
      );
      expect(connections).toBe(0);
      // Refused for good: not retried.
      expect(await job.getState()).toBe('failed');
      expect(job.attemptsMade).toBe(1);

      // A device stored before the rule, with an IP literal: refused at sending too.
      await expect(
        real.send(
          { endpoint: `https://127.0.0.1:${port}/send`, keys },
          'payload',
          {
            subject: 'mailto:ops@example.com',
            ...(await import('web-push')).generateVAPIDKeys(),
          },
          false,
        ),
      ).rejects.toBeInstanceOf(UnsafeDestinationError);
      expect(connections).toBe(0);
    } finally {
      pushed.mockReset().mockResolvedValue({ statusCode: 201 });
      await new Promise((resolve) => listener.close(resolve));
    }
  });

  it('mails once when a delivery is retried after its mail job left the queue', async () => {
    const alice = await person();
    const id = await testNotification(alice);
    await delivered(id);
    await vi.waitFor(() =>
      expect(subjects(alice.email)).toEqual(['Test notification']),
    );
    // A sent mail's job is removed at once (MAIL_JOB_OPTIONS); were it kept,
    // the last 1000 finished jobs, 1001 more would push it out.
    const mailQueue = app.get<Queue>(getQueueToken(MAIL_QUEUE));
    await mailQueue.addBulk(
      Array.from({ length: 1001 }, () => ({
        name: 'filler',
        data: {
          from: { address: 'app@example.com' },
          replyTo: [],
          to: [],
          cc: [],
          bcc: [],
          subject: 'filler',
          headers: {},
        },
      })),
    );
    await vi.waitFor(
      async () =>
        expect(await mailQueue.getJob(`notification-${id}`)).toBeUndefined(),
      { timeout: 30_000 },
    );

    // The first attempt queued the mail and then rolled back (the row is as
    // before it); the outbox runs the handler again.
    await inTenant(tenantId, () =>
      db()
        .update(notifications)
        .set({ deliveredAt: null, emailedAt: null })
        .where(eq(notifications.id, id)),
    );
    const retry = {
      // The tenant the event was published in (core/outbox/events.ts).
      message: { headers: { tenantId } },
      signal: new AbortController().signal,
      processInTransaction: async (_tx: unknown, work: () => unknown) => {
        await work();
        return { duplicate: false };
      },
    } as unknown as Parameters<NotificationDelivery['deliver']>[1];
    await app.get(NotificationDelivery).deliver({ notificationId: id }, retry);
    await delivered(id);
    await mailQueue.drain();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(subjects(alice.email)).toEqual(['Test notification']);
  }, 60_000);

  // `pnpm ops notifications:settle` (notifications.commands.ts).
  it("notifications:settle marks a person's undelivered notifications delivered and read, audited", async () => {
    const command = app.get(NotificationsSettleCommand);
    const by = { user: 'alice', host: 'server-1' };
    const person = await member(app, tenantId, []);
    const recipient = `user:${person.id}`;
    await inTenant(tenantId, () =>
      db()
        .insert(notifications)
        .values([
          { recipient, type: 'storm.noise', data: {} },
          { recipient, type: 'storm.noise', data: {} },
        ]),
    );
    const plan = await command.plan(person.email, {});
    expect(plan.summary.join(' ')).toContain('2 notification(s)');
    expect((await plan.apply(by)).notifications).toBe(2);

    const rows = await inTenant(tenantId, () =>
      db()
        .select()
        .from(notifications)
        .where(eq(notifications.recipient, recipient)),
    );
    expect(rows.every((row) => row.deliveredAt && row.readAt)).toBe(true);
    expect(
      (await (await command.plan(person.email, {})).apply(by)).notifications,
    ).toBe(0);
    const [entry] = await app.get(Tenancy).run(null, () =>
      db()
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.action, 'ops.notifications-settled'),
            eq(auditLog.targetId, person.id),
          ),
        ),
    );
    expect(entry).toMatchObject({
      actor: 'system:ops',
      details: { notifications: 2, via: 'cli', operator: by },
    });
  });
});
