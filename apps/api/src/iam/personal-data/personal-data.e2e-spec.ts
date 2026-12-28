import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Module } from '@nestjs/common';
import { InjectTransaction, TransactionHost } from '@nestjs-cls/transactional';
import { getDrizzleToken } from '@nestjs/drizzle';
import { InMemoryMailTransport, MailTransport } from '@nestjs/mail';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import {
  accessModules,
  member,
  tenantWithAdmin,
} from '../../../test/access.js';
import { browser, CheapPasswordsModule } from '../../../test/account.js';
import { apiClient, createUser, TEST_PASSWORD } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import { tenantItems } from '../../../test/fixtures/tenant-items.tables.js';
import type { Database } from '../../core/database/database.js';
import { normalizers } from '../../core/encryption/data-cipher.js';
import { MAIL_QUEUE, MailQueue } from '../../core/mail/mail.queue.js';
import {
  defineEvent,
  Events,
  OnDomainEvent,
} from '../../core/outbox/events.js';
import { SharedOutboxModule } from '../../core/outbox/outbox.module.js';
import { outboxMessages } from '../../core/outbox/outbox-store.view.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { tenants } from '../../core/tenancy/tenancy.tables.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { apiClientRoles, userRoles } from '../access/access.tables.js';
import { AccountModule } from '../account/account.module.js';
import { userIdentities } from '../account/account.tables.js';
import { auditLog } from '../audit/audit.tables.js';
import { memberships, sessions, users } from '../auth/auth.tables.js';
import { systemPrincipal } from '../auth/principal.js';
import { HoldsModule } from '../holds/holds.module.js';
import { LegalHoldsService } from '../holds/holds.service.js';
import { legalHolds, notHeld } from '../holds/holds.tables.js';
import { AccountDeletionJob } from './account-deletion.job.js';
import {
  type ExternalErasureRequest,
  ExternalPersonalData,
  type ExternalPersonalDataSection,
  type ExternalPersonalDataSubject,
  PersonalData,
  type PersonalDataSection,
  type PersonalDataSubject,
} from './personal-data.js';
import { PersonalDataModule } from './personal-data.module.js';
import {
  type PersonalDataBatch,
  PersonalDataService,
} from './personal-data.service.js';
import { accountDeletions, consents } from './personal-data.tables.js';

const contactRecorded = defineEvent<{ phone: string }>('test.contact-recorded');

@ExternalPersonalData({ name: 'test-contacts', kinds: ['phone'] })
@Injectable()
class TestContactsErasure implements ExternalPersonalDataSection {
  readonly erased: ExternalPersonalDataSubject[] = [];

  @OnDomainEvent(contactRecorded, { consumer: 'test-contacts-consumer' })
  onContactRecorded() {
    return undefined;
  }

  async erase(subject: ExternalPersonalDataSubject) {
    this.erased.push(subject);
    return 2;
  }
}

/** Real rows, named by a number in the form each was typed in, or `opt-out:<number>`. */
@ExternalPersonalData({
  name: 'test-callers',
  kinds: { mobile: normalizers.phone },
  options: { removeOptOut: z.boolean().default(false) },
})
@Injectable()
class TestCallersErasure implements ExternalPersonalDataSection {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async erase(
    { value }: ExternalPersonalDataSubject,
    { raw, options }: ExternalErasureRequest,
  ) {
    const names = [value, raw];
    if (options.removeOptOut) names.push(`opt-out:${value}`);
    const { rowCount } = await this.db
      .delete(tenantItems)
      .where(
        and(
          inArray(tenantItems.name, names),
          notHeld('TenantItem', tenantItems.id),
        ),
      );
    return rowCount ?? 0;
  }
}

@PersonalData({ name: 'test-notes', scopes: ['tenant'] })
@Injectable()
class TestNotesErasure implements PersonalDataSection {
  readonly erased: PersonalDataSubject[] = [];
  /** Whose erasure fails. */
  failing?: string;

  async erase(subject: PersonalDataSubject) {
    if (subject.userId === this.failing) throw new Error('Not now');
    this.erased.push(subject);
  }
}

@Module({
  providers: [TestContactsErasure, TestCallersErasure, TestNotesErasure],
})
class TestPersonalDataModule {}

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    OUTBOX_RELAY: 'off',
    MAIL_TRANSPORT: 'memory',
    APP_ROLE: 'all',
    REDIS_PREFIX: `test-personal-data-${process.pid}-${Date.now()}`,
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    PASSWORD_BREACH_CHECK: 'off',
    WEB_URL: 'https://web.example.com',
    ACCOUNT_DELETION_GRACE_DAYS: '14',
  });
});

const DAY = 86_400_000;

describe('personal data: consents, deletion, export (e2e)', () => {
  let app: NestNodeApplication;
  let db: Database;
  let mailbox: InMemoryMailTransport;

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      SharedOutboxModule,
      AccountModule,
      HoldsModule,
      PersonalDataModule,
      TestPersonalDataModule,
      CheapPasswordsModule,
    );
    db = app.get<Database>(getDrizzleToken());
    mailbox = app.get(MailTransport) as InMemoryMailTransport;
  });

  afterAll(async () => {
    await app
      ?.get<Queue>(`BullQueue_${MAIL_QUEUE}`)
      .obliterate({ force: true });
    await app?.close();
  });

  /** A member signed in in a browser, from its own address (the per-address limits). */
  async function signedIn() {
    const created = await createUser(app);
    const agent = browser(
      app,
      `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
    );
    const response = await agent.post('/v1/auth/sign-in', {
      email: created.email,
      password: created.password,
    });
    expect(response.statusCode).toBe(200);
    return { ...created, agent };
  }

  async function cancelToken(to: string) {
    let token: string | undefined;
    await vi.waitFor(
      () => {
        const mail = [...mailbox.mails]
          .reverse()
          .find((m) => m.to.some((a) => a.address === to));
        token = mail?.html?.match(/cancel-deletion\?token=([\w.-]+)/)?.[1];
        expect(token).toBeDefined();
      },
      { timeout: 15_000 },
    );
    return token!;
  }

  const inNoTenant = <T>(work: () => Promise<T>) =>
    app.get(Tenancy).run(null, work);

  it('lists the consent kinds to anyone, records and withdraws consents, keeps the history', async () => {
    const kinds = await app.inject({
      method: 'GET',
      url: '/v1/account/consent-kinds',
    });
    expect(kinds.statusCode).toBe(200);
    expect(kinds.json().items.map((k: { kind: string }) => k.kind)).toEqual([
      'terms',
      'privacy',
      'marketing',
    ]);
    const { agent, user } = await signedIn();
    expect(
      (await agent.post('/v1/account/consents', { kind: 'nope', version: '1' }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await agent.post('/v1/account/consents', {
          kind: 'marketing',
          version: '2020-01',
        })
      ).statusCode,
    ).toBe(400);
    for (const kind of ['terms', 'marketing']) {
      expect(
        (await agent.post('/v1/account/consents', { kind, version: '2026-01' }))
          .statusCode,
      ).toBe(201);
    }
    expect((await agent.delete('/v1/account/consents/terms')).statusCode).toBe(
      409,
    );
    const withdrawn = await agent.delete('/v1/account/consents/marketing');
    expect(withdrawn.statusCode).toBe(200);
    expect(withdrawn.json().withdrawnAt).toEqual(expect.any(String));
    expect(
      (await agent.delete('/v1/account/consents/marketing')).statusCode,
    ).toBe(404);
    const state = (await agent.get('/v1/account')).json();
    expect(state.deletion).toBeNull();
    expect(state.consents).toHaveLength(2);
    const rows = await inNoTenant(() =>
      db.select().from(consents).where(eq(consents.userId, user.id)),
    );
    expect(rows).toHaveLength(2);
  });

  it('wants the password to ask for the deletion, signs out the other sessions, and cancels', async () => {
    const { agent, user, email, password } = await signedIn();
    const other = browser(app, '10.9.9.9');
    await other.post('/v1/auth/sign-in', { email, password });
    expect((await agent.post('/v1/account/deletion', {})).statusCode).toBe(400);
    expect(
      (await agent.post('/v1/account/deletion', { password: 'wrong' }))
        .statusCode,
    ).toBe(403);
    const asked = await agent.post('/v1/account/deletion', { password });
    expect(asked.statusCode).toBe(200);
    const scheduled = new Date(asked.json().scheduledFor).getTime();
    expect(scheduled).toBeGreaterThan(Date.now() + 13 * DAY);
    // Asked again: the same request.
    expect(
      (await agent.post('/v1/account/deletion', { password })).json(),
    ).toEqual(asked.json());
    expect((await other.get('/v1/auth/me')).statusCode).toBe(401);
    expect((await agent.get('/v1/account')).json().deletion).toEqual(
      asked.json(),
    );
    await cancelToken(email);
    expect((await agent.delete('/v1/account/deletion')).statusCode).toBe(204);
    expect((await agent.delete('/v1/account/deletion')).statusCode).toBe(404);
    const actions = (
      await inNoTenant(() =>
        db.select().from(auditLog).where(eq(auditLog.targetId, user.id)),
      )
    ).map((entry) => entry.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'account.deletion-refused',
        'account.deletion-requested',
        'account.deletion-cancelled',
      ]),
    );
  });

  it('makes one request of two asked at once, so one cancel keeps the account', async () => {
    const { agent, user, password } = await signedIn();
    const [first, second] = await Promise.all([
      agent.post('/v1/account/deletion', { password }),
      agent.post('/v1/account/deletion', { password }),
    ]);
    expect(first.json()).toEqual(second.json());
    expect((await agent.delete('/v1/account/deletion')).statusCode).toBe(204);
    const open = await inNoTenant(() =>
      db
        .select()
        .from(accountDeletions)
        .where(
          and(
            eq(accountDeletions.userId, user.id),
            isNull(accountDeletions.cancelledAt),
          ),
        ),
    );
    expect(open).toEqual([]);
  });

  it("cancels with the mail's link once, without a sign-in", async () => {
    const { agent, email, password, user } = await signedIn();
    await agent.post('/v1/account/deletion', { password });
    const token = await cancelToken(email);
    const cancel = (value: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/account/deletion/cancel',
        payload: { token: value },
      });
    expect((await cancel('forged')).statusCode).toBe(400);
    expect((await cancel(token)).statusCode).toBe(204);
    expect((await cancel(token)).statusCode).toBe(400);
    // Audited as the account itself, through the link.
    const [entry] = await inNoTenant(() =>
      db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.targetId, user.id),
            eq(auditLog.action, 'account.deletion-cancelled'),
          ),
        ),
    );
    expect(entry).toMatchObject({
      actor: `user:${user.id}`,
      actorLabel: email,
      details: { via: 'link' },
    });
    expect((await agent.get('/v1/account')).json().deletion).toBeNull();
  });

  it('exports what every section holds about the person', async () => {
    const { agent, user } = await signedIn();
    await agent.post('/v1/account/consents', {
      kind: 'terms',
      version: '2026-01',
    });
    const batches: PersonalDataBatch[] = [];
    await app.get(PersonalDataService).export(user.id, async (batch) => {
      batches.push(batch);
    });
    const sections = new Set(batches.map((batch) => batch.section));
    expect([...sections]).toEqual(
      expect.arrayContaining([
        'account',
        'consents',
        'audit',
        'sign-in-methods',
      ]),
    );
    const profile = batches
      .find((batch) => batch.section === 'account')!
      .rows.find((row) => row.kind === 'profile')!;
    expect(profile).toMatchObject({ id: user.id, email: user.email });
    expect(profile).not.toHaveProperty('passwordHash');
  });

  it('erases the account after the grace period: anonymised, signed out, its entries relabelled', async () => {
    const { agent, user, tenantId, email, password } = await signedIn();
    await inNoTenant(() =>
      db.insert(userIdentities).values({
        provider: 'google',
        subject: randomUUID(),
        userId: user.id,
        email,
      }),
    );
    await agent.post('/v1/account/deletion', { password });
    const job = app.get(AccountDeletionJob);
    // Not due yet.
    await job.deleteDue(new Date());
    expect((await agent.get('/v1/account')).statusCode).toBe(200);

    expect(await job.deleteDue(new Date(Date.now() + 15 * DAY))).toBe(1);
    const [account] = await inNoTenant(() =>
      db.select().from(users).where(eq(users.id, user.id)),
    );
    expect(account).toMatchObject({
      name: 'Deleted user',
      email: `deleted-${user.id}@anonymized.invalid`,
      passwordHash: null,
      active: false,
    });
    const left = await inNoTenant(async () => ({
      memberships: await db
        .select()
        .from(memberships)
        .where(eq(memberships.userId, user.id)),
      sessions: await db
        .select()
        .from(sessions)
        .where(eq(sessions.userId, user.id)),
      identities: await db
        .select()
        .from(userIdentities)
        .where(eq(userIdentities.userId, user.id)),
      labels: await db
        .select({ label: auditLog.actorLabel })
        .from(auditLog)
        .where(eq(auditLog.actor, `user:${user.id}`)),
    }));
    expect(left.memberships).toEqual([]);
    expect(left.sessions).toEqual([]);
    expect(left.identities).toEqual([]);
    expect(left.labels.length).toBeGreaterThan(0);
    expect(left.labels.every((row) => row.label === 'Deleted user')).toBe(true);
    const inTenant = await app.get(Tenancy).run(tenantId, () =>
      db
        .select({ label: auditLog.actorLabel })
        .from(auditLog)
        .where(eq(auditLog.actor, `user:${user.id}`)),
    );
    expect(inTenant.every((row) => row.label === 'Deleted user')).toBe(true);
    expect((await agent.get('/v1/auth/me')).statusCode).toBe(401);
    const [done] = await inNoTenant(() =>
      db
        .select()
        .from(accountDeletions)
        .where(eq(accountDeletions.userId, user.id)),
    );
    expect(done!.completedAt).not.toBeNull();
  });

  it('keeps the account whole while a legal hold names the person', async () => {
    const { agent, user, tenantId, password } = await signedIn();
    await agent.post('/v1/account/deletion', { password });
    await app.get(Tenancy).run(tenantId, () =>
      db.insert(legalHolds).values({
        subject: 'User',
        recordId: user.id,
        reason: 'A court order',
        placedBy: 'user:someone',
      }),
    );
    expect(
      await app
        .get(AccountDeletionJob)
        .deleteDue(new Date(Date.now() + 15 * DAY)),
    ).toBe(0);
    const state = (await agent.get('/v1/account')).json();
    expect(state.deletion).not.toBeNull();
  });

  it('erases again what a legal hold kept, once it is released, and what another still keeps after that one', async () => {
    const { agent, user, tenantId, password } = await signedIn();
    const inTenant = <T>(work: () => Promise<T>) =>
      app.get(Tenancy).run(tenantId, work);
    const hold = async () => {
      const [placed] = await inTenant(() =>
        db
          .insert(legalHolds)
          .values({
            subject: 'Invoice',
            reason: 'A case',
            placedBy: 'user:someone',
          })
          .returning(),
      );
      return placed!.id;
    };
    const lawyer = systemPrincipal({ key: 'test', label: 'Test' });
    const release = (id: string) =>
      inTenant(() => app.get(LegalHoldsService).release(lawyer, id, {}));
    /** How often the tenant's sections erased the person, after one more night. */
    const erasures = async () => {
      await app
        .get(AccountDeletionJob)
        .deleteDue(new Date(Date.now() + 15 * DAY));
      return app
        .get(TestNotesErasure)
        .erased.filter((s) => s.userId === user.id && s.tenantId === tenantId)
        .length;
    };

    const first = await hold();
    await agent.post('/v1/account/deletion', { password });
    expect(await erasures()).toBe(1);
    expect(await erasures()).toBe(1);

    const second = await hold();
    await release(first);
    expect(await erasures()).toBe(2);
    expect(await erasures()).toBe(2);

    await release(second);
    expect(await erasures()).toBe(3);
    expect(await erasures()).toBe(3);
  });

  it('erases the others again when one of them fails, and that one the next night', async () => {
    const { tenantId } = await createUser(app);
    const inTenant = <T>(work: () => Promise<T>) =>
      app.get(Tenancy).run(tenantId, work);
    // Of accounts this server never had: the tenant came from another one.
    const [first, second] = [randomUUID(), randomUUID()];
    await inTenant(() =>
      db.insert(legalHolds).values({
        subject: 'Invoice',
        reason: 'A case',
        placedBy: 'user:someone',
        releasedAt: new Date(),
        erasedUserIds: [first, second],
      }),
    );
    const notes = app.get(TestNotesErasure);
    const erased = () =>
      notes.erased.filter((s) => s.tenantId === tenantId).map((s) => s.userId);

    notes.failing = first;
    await expect(app.get(AccountDeletionJob).deleteDue()).rejects.toThrow();
    expect(erased()).toEqual([second]);

    notes.failing = undefined;
    await app.get(AccountDeletionJob).deleteDue();
    expect(erased()).toEqual(expect.arrayContaining([first, second]));
    expect(
      await inTenant(() =>
        db.select({ left: legalHolds.erasedUserIds }).from(legalHolds),
      ),
    ).toEqual([{ left: [] }]);
  });

  it('keeps the only administrator of a tenant: refused when asked, left open by the job, which tells them once, until the tenant is closed', async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const name = `Acme ${randomUUID().slice(0, 8)}`;
    await db.update(tenants).set({ name }).where(eq(tenants.id, tenantId));
    await member(app, tenantId, ['viewer']);
    const agent = browser(app, '10.1.0.1');
    await agent.post('/v1/auth/sign-in', {
      email: admin.email,
      password: TEST_PASSWORD,
    });
    // In another tenant they are no administrator: it isn't named.
    const other = await tenantWithAdmin(app);
    await db
      .insert(memberships)
      .values({ tenantId: other.tenantId, userId: admin.id });
    const ask = () =>
      agent.post('/v1/account/deletion', { password: TEST_PASSWORD });
    const pending = async () =>
      (await agent.get('/v1/account')).json<{ deletion: unknown }>().deletion;
    const nightAfter = () =>
      app.get(AccountDeletionJob).deleteDue(new Date(Date.now() + 15 * DAY));

    const refused = await ask();
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      code: 'last_administrator',
      detail: `You are the last administrator of ${name}. Make another member an administrator there first, with no end date.`,
    });
    expect(await pending()).toBeNull();

    // With another one it is scheduled; that one steps down before it is due.
    const second = await member(app, tenantId, ['administrator']);
    expect((await ask()).statusCode).toBe(200);
    await app
      .get(Tenancy)
      .run(tenantId, () =>
        db.delete(userRoles).where(eq(userRoles.userId, second.id)),
      );
    const send = vi.spyOn(app.get(MailQueue), 'send');
    await nightAfter();
    expect(await pending()).toBeTruthy();
    expect(send).toHaveBeenCalledOnce();
    await vi.waitFor(
      () => {
        const mail = mailbox.mails.find((m) => m.html?.includes(name));
        expect(mail?.to).toMatchObject([{ address: admin.email }]);
        expect(mail?.html).toContain('https://web.example.com/account/privacy');
      },
      { timeout: 15_000 },
    );
    await nightAfter();
    expect(send).toHaveBeenCalledOnce();

    // Nobody can name another in a closed tenant: it holds no one back.
    await db
      .update(tenants)
      .set({ active: false })
      .where(eq(tenants.id, tenantId));
    await nightAfter();
    const [account] = await inNoTenant(() =>
      db.select().from(users).where(eq(users.id, admin.id)),
    );
    expect(account).toMatchObject({ name: 'Deleted user', active: false });
  });

  it('lets the only member of a tenant go: nobody is left without an administrator', async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const left = await member(app, tenantId, ['viewer']);
    await db
      .update(memberships)
      .set({ active: false })
      .where(eq(memberships.userId, left.id));
    const agent = browser(app, '10.1.0.2');
    await agent.post('/v1/auth/sign-in', {
      email: admin.email,
      password: TEST_PASSWORD,
    });
    const asked = await agent.post('/v1/account/deletion', {
      password: TEST_PASSWORD,
    });
    expect(asked.statusCode, asked.body).toBe(200);
  });

  it('cancels nothing once the job claimed the request', async () => {
    const { agent, user, password } = await signedIn();
    await agent.post('/v1/account/deletion', { password });
    await inNoTenant(() =>
      db
        .update(accountDeletions)
        .set({ startedAt: new Date() })
        .where(eq(accountDeletions.userId, user.id)),
    );
    expect((await agent.delete('/v1/account/deletion')).statusCode).toBe(404);
  });

  it('erases a non-account external subject across @ExternalPersonalData sections, deletes tagged outbox messages, and audits without raw PII', async () => {
    const { user, tenantId } = await signedIn();
    const phone = '+15550192837';
    const key = app.get(PersonalDataService).subjectKey('phone', phone);

    // Publish a domain event tagged with the subject key so erasure can redact it.
    const published = await app
      .get(Tenancy)
      .run(tenantId, () =>
        app
          .get(TransactionHost)
          .withTransaction(() =>
            app
              .get(Events)
              .publish(contactRecorded, { phone }, { subject: key }),
          ),
      );
    expect(published?.id).toBeTruthy();

    const result = await app.get(Tenancy).run(tenantId, () =>
      app.get(PersonalDataService).eraseSubject(
        {
          kind: 'user',
          id: user.id,
          email: user.email,
          name: user.name,
          emailVerified: true,
          locale: null,
          timezone: null,
          tenantId,
        },
        { kind: 'phone', value: phone },
      ),
    );

    expect(result).toEqual({
      subject: key,
      sections: { 'test-contacts': 2 },
      outbox: { messages: 1, deadLetters: 0 },
    });
    expect(app.get(TestContactsErasure).erased).toEqual([
      { kind: 'phone', value: phone, key, tenantId },
    ]);

    // The tagged outbox message is gone; the key is no plain digest of the number.
    const left = await db
      .select({ id: outboxMessages.id })
      .from(outboxMessages)
      .where(eq(outboxMessages.id, published!.id));
    expect(left).toEqual([]);
    expect(key).not.toContain(
      createHash('sha256').update(`phone\0${phone}`).digest('hex').slice(0, 32),
    );

    // The audit entry uses the opaque subject key and never contains the raw phone number.
    const entries = await app.get(Tenancy).run(tenantId, () =>
      db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.action, 'personal-data.subject-erased'),
            eq(auditLog.targetId, key),
          ),
        ),
    );
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries[0])).not.toContain(phone);
  });

  describe('POST /v1/personal-data/erasures', () => {
    const RAW = '+49 (30) 555-0100';
    const NUMBER = '+49305550100';
    type Headers = Record<string, string>;

    const erase = (headers: Headers, payload: object = {}) =>
      app.inject({
        method: 'POST',
        url: '/v1/personal-data/erasures',
        headers,
        payload: { kind: 'mobile', value: RAW, ...payload },
      });
    const inTenant = <T>(tenantId: string, work: () => Promise<T>) =>
      app.get(Tenancy).run(tenantId, work);
    const names = (tenantId: string) =>
      inTenant(tenantId, async () =>
        (await db.select().from(tenantItems)).map(({ name }) => name).sort(),
      );
    const created = async (url: string, headers: Headers, payload: object) => {
      const response = await app.inject({
        method: 'POST',
        url,
        headers,
        payload,
      });
      expect(response.statusCode, response.body).toBe(201);
      return response.json<{ id: string }>().id;
    };

    /** A tenant with an administrator and the caller's rows. */
    async function tenantWithRows() {
      const tenant = await tenantWithAdmin(app);
      const rows = await inTenant(tenant.tenantId, () =>
        db
          .insert(tenantItems)
          .values(
            [NUMBER, RAW, `opt-out:${NUMBER}`, 'someone else'].map((name) => ({
              name,
            })),
          )
          .returning(),
      );
      return { ...tenant, rows };
    }

    it('erases both forms of the value in this tenant only, audited without it, and may be repeated', async () => {
      const { tenantId, admin } = await tenantWithRows();
      const other = await tenantWithRows();
      const theirs = await names(other.tenantId);
      const subject = app.get(PersonalDataService).subjectKey('mobile', NUMBER);

      const erased = await erase(admin.headers);
      expect(erased.statusCode, erased.body).toBe(200);
      expect(erased.json()).toEqual({
        subject,
        sections: { 'test-callers': 2 },
        outbox: { messages: 0, deadLetters: 0 },
      });
      expect(await names(tenantId)).toEqual([
        `opt-out:${NUMBER}`,
        'someone else',
      ]);
      expect(await names(other.tenantId)).toEqual(theirs);

      const again = await erase(admin.headers, {
        options: { removeOptOut: true },
      });
      expect(again.json().sections).toEqual({ 'test-callers': 1 });
      expect(await names(tenantId)).toEqual(['someone else']);

      const entries = await inTenant(tenantId, () =>
        db
          .select()
          .from(auditLog)
          .where(eq(auditLog.action, 'personal-data.subject-erased'))
          .orderBy(auditLog.id),
      );
      expect(entries).toMatchObject([
        {
          actor: `user:${admin.id}`,
          targetId: subject,
          details: { options: [], sections: { 'test-callers': 2 } },
        },
        {
          targetId: subject,
          details: {
            options: ['removeOptOut'],
            sections: { 'test-callers': 1 },
          },
        },
      ]);
      expect(JSON.stringify(entries)).not.toMatch(/555-?0100/);
    });

    it('leaves a record under a legal hold, and erases it when asked again after its release', async () => {
      const { tenantId, admin, rows } = await tenantWithRows();
      const [hold] = await inTenant(tenantId, () =>
        db
          .insert(legalHolds)
          .values({
            subject: 'TenantItem',
            recordId: rows.find(({ name }) => name === RAW)!.id,
            reason: 'Case 12',
            placedBy: `user:${admin.id}`,
          })
          .returning(),
      );
      const held = await erase(admin.headers);
      expect(held.json().sections).toEqual({ 'test-callers': 1 });
      expect(await names(tenantId)).toContain(RAW);

      await inTenant(tenantId, () =>
        app
          .get(LegalHoldsService)
          .release(
            systemPrincipal({ key: 'test', label: 'Test' }),
            hold!.id,
            {},
          ),
      );
      const released = await erase(admin.headers);
      expect(released.json().sections).toEqual({ 'test-callers': 1 });
      expect(await names(tenantId)).not.toContain(RAW);
    });

    it('takes the permission, from a user or an API client of the whole tenant', async () => {
      const { tenantId, admin } = await tenantWithRows();
      const before = await names(tenantId);
      const roleId = await created('/v1/access/roles', admin.headers, {
        name: 'Privacy desk',
        permissions: [
          {
            subject: 'Access',
            action: 'eraseExternalSubjects',
            conditions: [],
          },
        ],
      });
      const unitId = await created(
        '/v1/access/organizational-units',
        admin.headers,
        { type: 'team', name: 'North' },
      );
      const client = async (unit: string | null, ...roles: string[]) => {
        const made = await apiClient(app, tenantId, { unitId: unit });
        await inTenant(tenantId, async () => {
          for (const role of roles) {
            await db
              .insert(apiClientRoles)
              .values({ clientId: made.client.id, roleId: role });
          }
        });
        return made.headers;
      };
      const seeded = await member(app, tenantId, [
        'editor',
        'unit-lead',
        'viewer',
      ]);

      expect((await erase({})).statusCode).toBe(401);
      for (const headers of [
        seeded.headers,
        await client(null),
        await client(unitId, roleId),
      ]) {
        expect((await erase(headers)).statusCode).toBe(403);
      }
      expect(await names(tenantId)).toEqual(before);

      const desk = await member(app, tenantId, [roleId]);
      expect((await erase(desk.headers)).json().sections).toEqual({
        'test-callers': 2,
      });
      expect((await erase(await client(null, roleId))).statusCode).toBe(200);
    });

    it('refuses an unknown kind, an unknown option and a value of another kind, erasing nothing', async () => {
      const { tenantId, admin } = await tenantWithRows();
      const before = await names(tenantId);
      // `phone` has a section that takes the normalised value only: not the route's to erase.
      for (const kind of ['passport', 'phone', 'constructor']) {
        const refused = await erase(admin.headers, { kind });
        expect(refused.statusCode).toBe(400);
        expect(refused.json()).toMatchObject({
          code: 'unknown_subject_kind',
          detail: expect.stringContaining('mobile'),
        });
      }
      for (const [payload, path] of [
        [{ options: { removeOptout: true } }, 'options.removeOptout'],
        [{ options: { removeOptOut: 'yes' } }, 'options.removeOptOut'],
        [{ value: '030 5550100' }, 'value'],
      ] as const) {
        const refused = await erase(admin.headers, payload);
        expect(refused.statusCode).toBe(400);
        expect(refused.json()).toMatchObject({
          code: 'validation_failed',
          errors: [{ path, message: expect.not.stringContaining('.unknown') }],
        });
      }
      expect(await names(tenantId)).toEqual(before);
    });
  });
});
