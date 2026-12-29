import { randomBytes, randomUUID } from 'node:crypto';
import { TransactionHost } from '@nestjs-cls/transactional';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Module,
} from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import { InMemoryMailTransport, MailTransport } from '@nestjs/mail';
import { OnEvent } from '@nestjs/event-emitter';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { and, eq, isNull } from 'drizzle-orm';
import {
  accessModules,
  member,
  tenantWithAdmin,
} from '../../../test/access.js';
import { cookieOf, createUser, signIn } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import type { Database } from '../../core/database/database.js';
import { httpConfig } from '../../core/http/http.config.js';
import { Events, OnDomainEvent } from '../../core/outbox/events.js';
import { SharedOutboxModule } from '../../core/outbox/outbox.module.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { tenants } from '../../core/tenancy/tenancy.tables.js';
import { roles } from '../access/access.tables.js';
import { RolesService } from '../access/roles.service.js';
import { SystemContext } from '../access/system-context.js';
import { BreachedPasswordsService } from '../account/breached-passwords.service.js';
import { type AuthConfig, authConfig } from '../auth/auth.config.js';
import { memberships, sessions, users } from '../auth/auth.tables.js';
import { UsersRepository } from '../auth/users.repository.js';
import { auditLog } from '../audit/audit.tables.js';
import { DomainChangeGuard } from './domain-change-guard.js';
import { SignUpSweepJob } from './sign-up-sweep.job.js';
import { SignUpService } from './sign-up.service.js';
import { TenantDeletionJob } from './tenant-deletion.job.js';
import { TenantDomainsService } from './tenant-domains.service.js';
import { invitations } from '../invitations/invitations.tables.js';
import {
  TENANT_EVENTS,
  type TenantDeactivatedEvent,
  tenantDeactivated,
} from './tenants.events.js';
import { TenantsModule } from './tenants.module.js';
import { TENANT_DOMAINS_JOB } from './tenants.permissions.js';
import { TenantsRepository } from './tenants.repository.js';
import { TenantsService } from './tenants.service.js';
import { tenantLifecycle } from './tenants.tables.js';

const dns = vi.hoisted(() => ({ resolveTxt: vi.fn(), lookup: vi.fn() }));
vi.mock('node:dns/promises', async (original) => ({
  ...(await original<typeof import('node:dns/promises')>()),
  ...dns,
}));

const OPS = await vi.hoisted(async () => {
  const slug = `ops-${process.pid}-${Date.now()}`;
  Object.assign(process.env, {
    SCHEDULER: 'off',
    REDIS_PREFIX: `test-tenants-${process.pid}-${Date.now()}`,
    OPERATOR_TENANT: slug,
    AUTH_SIGN_UP: 'on',
    TENANT_SIGN_UP: 'on',
    CUSTOM_DOMAINS: 'on',
    MAIL_TRANSPORT: 'memory',
  });
  return slug;
});

/** Records the tenants deactivated (realtime's listener, in the app). */
@Injectable()
class Deactivations {
  readonly deactivated: string[] = [];

  @OnEvent(TENANT_EVENTS.deactivated)
  onDeactivated(event: TenantDeactivatedEvent) {
    this.deactivated.push(event.tenantId);
  }
}

/** A subscriber of the outbox event that fails the first delivery of each tenant in `failOnce`. */
@Injectable()
class DeactivationWork {
  readonly failOnce = new Set<string>();
  readonly attempts: { tenantId: string; scope: string | null }[] = [];

  constructor(private readonly tenancy: Tenancy) {}

  @OnDomainEvent(tenantDeactivated, { consumer: 'e2e-deactivation-work' })
  onDeactivated({ tenantId }: { tenantId: string }) {
    this.attempts.push({
      tenantId,
      scope: this.tenancy.current()?.tenantId ?? null,
    });
    if (this.failOnce.delete(tenantId)) throw new Error('not reachable yet');
  }

  of(tenantId: string) {
    return this.attempts.filter((attempt) => attempt.tenantId === tenantId);
  }
}

@Module({ providers: [Deactivations, DeactivationWork] })
class DeactivationsModule {}

/** Stands in for branding's lock (modules/branding): refuses while `locked`. */
@DomainChangeGuard()
@Injectable()
class BrandingLock {
  locked = false;

  assertEditable() {
    if (this.locked) {
      throw new ConflictException({ code: 'branding_locked' });
    }
    return Promise.resolve();
  }
}

@Module({ providers: [BrandingLock] })
class BrandingLockModule {}

const BREACHED = 'breached password 123';

/** The breach check is iam/account's (a network call): a stand-in that refuses one password. */
@Module({
  providers: [
    {
      provide: BreachedPasswordsService,
      useValue: {
        assertNotBreached: (password: string) => {
          if (password === BREACHED) {
            throw new BadRequestException({ code: 'password_breached' });
          }
        },
      },
    },
  ],
})
class BreachCheckModule {}

type Headers = Record<string, string>;

describe('tenants (e2e)', () => {
  let app: NestNodeApplication;
  let db: Database;
  let operator: Headers;
  let operatorTenantId: string;
  let operatorUserId: string;
  let other: { tenantId: string; admin: { headers: Headers } };

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      SharedOutboxModule,
      TenantsModule,
      DeactivationsModule,
      BrandingLockModule,
      BreachCheckModule,
    );
    db = app.get<Database>(getDrizzleToken());
    // The boot makes the operators' tenant (OPERATOR_TENANT), roles seeded.
    let [ops] = await db.select().from(tenants).where(eq(tenants.slug, OPS));
    if (!ops) {
      ops = await app.get(Tenancy).create({ slug: OPS, name: 'Operators' });
      await app
        .get(Tenancy)
        .run(ops.id, () =>
          app
            .get(TransactionHost)
            .withTransaction(() => app.get(RolesService).seedTenantRoles()),
        );
    }
    operatorTenantId = ops.id;
    const operatorMember = await member(app, ops.id, ['administrator']);
    operator = operatorMember.headers;
    operatorUserId = operatorMember.id;
    other = await tenantWithAdmin(app);
  });
  afterAll(() => app.close());

  const call = (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    headers: Headers,
    payload?: object,
  ) => app.inject({ method, url, headers, ...(payload && { payload }) });

  const create = (slug = `t-${randomUUID().slice(0, 8)}`) =>
    call('POST', '/v1/tenants', operator, {
      name: 'Acme',
      slug,
      administratorEmail: 'boss@acme.dev',
    });

  const entries = (
    action: string,
    targetId: string,
    tenantId: string | null = null,
  ) =>
    app.get(Tenancy).run(tenantId, () =>
      db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.action, action),
            eq(auditLog.targetId, targetId),
            tenantId
              ? eq(auditLog.tenantId, tenantId)
              : isNull(auditLog.tenantId),
          ),
        ),
    );

  it('answers only operators, whatever their roles elsewhere', async () => {
    const refused = await call('GET', '/v1/tenants', other.admin.headers);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('operator_required');

    const listed = await call('GET', '/v1/tenants?limit=100', operator);
    expect(listed.statusCode).toBe(200);
    const ops = listed
      .json()
      .items.find((tenant: { id: string }) => tenant.id === operatorTenantId);
    expect(ops).toMatchObject({ slug: OPS, operator: true, active: true });
  });

  it('refuses an administrator address longer than mail carries, before storing it', async () => {
    const refused = await call('POST', '/v1/tenants', operator, {
      name: 'Acme',
      slug: `t-${randomUUID().slice(0, 8)}`,
      administratorEmail: `${randomBytes(1500).toString('hex')}@acme.dev`,
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ code: 'validation_failed' });
  });

  it('creates a tenant with its first administrator invited, its slug once', async () => {
    const slug = `t-${randomUUID().slice(0, 8)}`;
    const created = await create(slug);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      slug,
      active: true,
      operator: false,
      administrator: { email: 'boss@acme.dev', status: 'invited' },
    });
    const taken = await create(slug);
    expect(taken.statusCode).toBe(409);
    expect(taken.json().code).toBe('tenant_slug_taken');
    const operators = await call(
      'GET',
      `/v1/tenants?createdBySignUp=false&slug=${slug}`,
      operator,
    );
    expect(operators.json().items).toMatchObject([{ slug }]);
    const long = await call('POST', '/v1/tenants', operator, {
      name: 'Acme',
      slug: `t-${randomUUID().slice(0, 8)}`,
      administratorEmail: `${randomBytes(1500).toString('base64url')}@acme.dev`,
    });
    expect(long.statusCode).toBe(400);
  });

  it('invites the first administrator as Administrator, and mails the link', async () => {
    const created = (await create()).json();
    const [invitation, administrator] = await app
      .get(Tenancy)
      .run(created.id, () =>
        Promise.all([
          db
            .select()
            .from(invitations)
            .then((rows) => rows[0]),
          db
            .select({ id: roles.id })
            .from(roles)
            .where(eq(roles.key, 'administrator'))
            .then((rows) => rows[0]),
        ]),
      );
    expect(invitation).toMatchObject({
      email: 'boss@acme.dev',
      roleIds: [administrator!.id],
    });
    expect(new Date(created.administrator.expiresAt).getTime()).toBe(
      invitation!.expiresAt!.getTime(),
    );
    const mailbox = app.get(MailTransport) as InMemoryMailTransport;
    await vi.waitFor(
      () =>
        expect(
          mailbox.mails.some(
            (mail) =>
              mail.to.some((to) => to.address === 'boss@acme.dev') &&
              mail.html?.includes('/accept-invitation?token=inv_'),
          ),
        ).toBe(true),
      { timeout: 15_000 },
    );
  });

  it('ends a deactivated tenant’s sessions, never the operators’ tenant', async () => {
    const { tenantId, email } = await createUser(app, {
      tenantId: (await create()).json().id,
    });
    const { headers } = await signIn(app, email);
    expect((await call('GET', '/v1/auth/tenants', headers)).statusCode).toBe(
      200,
    );

    const off = await call('PATCH', `/v1/tenants/${tenantId}`, operator, {
      active: false,
    });
    expect(off.statusCode).toBe(200);
    expect(off.json().active).toBe(false);
    expect((await call('GET', '/v1/auth/tenants', headers)).statusCode).toBe(
      401,
    );
    expect(app.get(Deactivations).deactivated).toContain(tenantId);
    expect(
      await entries('tenant.updated', tenantId, operatorTenantId),
    ).toHaveLength(1);
    expect(await entries('tenant.updated', tenantId, tenantId)).toHaveLength(1);

    const ops = await call(
      'PATCH',
      `/v1/tenants/${operatorTenantId}`,
      operator,
      { active: false },
    );
    expect(ops.statusCode).toBe(409);
    expect(ops.json().code).toBe('operator_tenant');
  });

  it('publishes a deactivation with its change, delivered in that tenant, again when the subscriber fails', async () => {
    const tenantId: string = (await create()).json().id;
    const work = app.get(DeactivationWork);
    const close = () =>
      call('PATCH', `/v1/tenants/${tenantId}`, operator, { active: false });

    // The change fails after the event was written: neither stays.
    const events = app.get(Events);
    const publish = events.publish.bind(events);
    const failing = vi
      .spyOn(events, 'publish')
      .mockImplementationOnce(async (...args) => {
        await publish(...args);
        throw new Error('rolled back');
      });
    expect((await close()).statusCode).toBe(500);
    failing.mockRestore();
    // Longer than the relay's poll: nothing comes.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(work.of(tenantId)).toEqual([]);

    work.failOnce.add(tenantId);
    expect((await close()).statusCode).toBe(200);
    await vi.waitFor(() => expect(work.of(tenantId)).toHaveLength(2), {
      timeout: 15_000,
    });
    expect(work.of(tenantId)[1]).toEqual({ tenantId, scope: tenantId });
  });

  it('closes a frozen tenant, and asked again ends the sessions a first try left', async () => {
    const { tenantId, email, user } = await createUser(app, {
      tenantId: (await create()).json().id,
    });
    const tenancy = app.get(Tenancy);
    const sessionsLeft = () =>
      db.$count(sessions, eq(sessions.userId, user.id));
    const close = () =>
      call('PATCH', `/v1/tenants/${tenantId}`, operator, { active: false });
    await signIn(app, email);
    await tenancy.run(null, () => tenancy.setFrozen(tenantId, true));

    const closed = await close();
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().active).toBe(false);
    expect(await sessionsLeft()).toBe(0);
    expect(app.get(Deactivations).deactivated).toContain(tenantId);
    // The frozen tenant's own log takes no entry; the operators' has it.
    expect(
      await entries('tenant.updated', tenantId, operatorTenantId),
    ).toHaveLength(1);
    expect(await entries('tenant.updated', tenantId, tenantId)).toEqual([]);
    expect((await close()).statusCode).toBe(200);

    const deletion = `/v1/tenants/${tenantId}/deletion`;
    const { slug } = closed.json();
    const asked = await call('POST', deletion, operator, { slug });
    expect(asked.statusCode, asked.body).toBe(200);
    expect((await call('DELETE', deletion, operator)).statusCode).toBe(200);

    // A first try that stopped after its commit: closed, its sessions left.
    await tenancy.run(null, () => tenancy.setFrozen(tenantId, false));
    await call('PATCH', `/v1/tenants/${tenantId}`, operator, { active: true });
    await signIn(app, email);
    await db
      .update(tenants)
      .set({ active: false })
      .where(eq(tenants.id, tenantId));
    expect(await sessionsLeft()).toBe(1);
    expect((await close()).statusCode).toBe(200);
    expect(await sessionsLeft()).toBe(0);
  });

  it('keeps the operators’ slug to their tenant: never changed, never taken', async () => {
    const renamed = await call(
      'PATCH',
      `/v1/tenants/${operatorTenantId}`,
      operator,
      { slug: `${OPS}-moved` },
    );
    expect(renamed.statusCode).toBe(409);
    expect(renamed.json().code).toBe('operator_tenant');
    const [ops] = await db
      .select({ slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.id, operatorTenantId));
    expect(ops?.slug).toBe(OPS);
    // Its name still changes.
    expect(
      (
        await call('PATCH', `/v1/tenants/${operatorTenantId}`, operator, {
          name: 'Operators',
        })
      ).statusCode,
    ).toBe(200);

    // OPERATOR_TENANT naming a slug no tenant has yet: none may take it,
    // made or renamed, or its members would be the operators.
    const config = app.get<AuthConfig>(authConfig.KEY);
    const next = `${OPS}-next`;
    const tenant = (await create()).json();
    const service = app.get(TenantsService);
    const actor = (await app
      .get(UsersRepository)
      .inTenant(operatorUserId, operatorTenantId))!;
    config.operatorTenant = next;
    try {
      await expect(
        service.makeTenant({ name: 'Next', slug: next }, async () => null),
      ).rejects.toMatchObject({
        response: { code: 'tenant_slug_taken' },
      });
      await expect(
        app
          .get(Tenancy)
          .run(operatorTenantId, () =>
            service.update(actor, tenant.id, { slug: next }),
          ),
      ).rejects.toMatchObject({
        response: { code: 'tenant_slug_taken' },
      });
    } finally {
      config.operatorTenant = OPS;
    }
    expect(
      await db.select().from(tenants).where(eq(tenants.slug, next)),
    ).toHaveLength(0);
  });

  it('erases a tenant once its deletion’s grace period passed, unless cancelled', async () => {
    const tenant = (await create()).json();
    const url = `/v1/tenants/${tenant.id}/deletion`;

    const wrong = await call('POST', url, operator, { slug: 'not-it' });
    expect(wrong.statusCode).toBe(400);

    const requested = await call('POST', url, operator, { slug: tenant.slug });
    expect(requested.statusCode).toBe(200);
    expect(requested.json()).toMatchObject({ active: false });
    expect(requested.json().deletionScheduledFor).toBeTruthy();

    // Reactivating wants the deletion cancelled first.
    const back = await call('PATCH', `/v1/tenants/${tenant.id}`, operator, {
      active: true,
    });
    expect(back.statusCode).toBe(409);
    expect(back.json().code).toBe('tenant_deletion_pending');

    expect((await call('DELETE', url, operator)).statusCode).toBeLessThan(300);
    const job = app.get(TenantDeletionJob);
    const later = new Date(Date.now() + 400 * 86_400_000);
    await job.eraseDue(later);
    expect(await app.get(Tenancy).find(tenant.id)).toBeDefined();

    await call('POST', url, operator, { slug: tenant.slug });
    expect(await job.eraseDue(new Date())).toBe(0);
    expect(await job.eraseDue(later)).toBeGreaterThanOrEqual(1);
    expect(await app.get(Tenancy).find(tenant.id)).toBeUndefined();
    const [purged] = await entries('tenant.purged', tenant.id);
    expect(purged?.details).toMatchObject({
      slug: tenant.slug,
      reason: 'deletion',
    });
  });

  it('never erases a tenant whose deletion a cancel holds the lock of', async () => {
    const tenant = (await create()).json();
    await call('POST', `/v1/tenants/${tenant.id}/deletion`, operator, {
      slug: tenant.slug,
    });
    const repository = app.get(TenantsRepository);
    let go!: () => void;
    const released = new Promise<void>((resolve) => (go = resolve));
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    // What a cancel does: the tenant's row locked, read, then unscheduled.
    const cancel = app.get(Tenancy).run(null, () =>
      app.get(TransactionHost).withTransaction(async () => {
        await repository.lock(tenant.id);
        locked();
        await released;
        await repository.unscheduleDeletion(tenant.id);
      }),
    );
    await holding;
    const erasing = app
      .get(TenantDeletionJob)
      .eraseDue(new Date(Date.now() + 400 * 86_400_000));
    await new Promise((resolve) => setTimeout(resolve, 300));
    go();
    await cancel;
    await erasing;
    expect(await app.get(Tenancy).find(tenant.id)).toBeDefined();
  });

  it('lets a sign-up make its own tenant, swept when nobody verifies', async () => {
    const email = `signup-${randomUUID()}@acme.dev`;
    const signedUp = await app.inject({
      method: 'POST',
      url: '/v1/auth/sign-up',
      payload: {
        email,
        name: 'Ada',
        password: 'a long enough password',
        tenantName: 'Ada & Co',
      },
    });
    expect(signedUp.statusCode).toBe(202);
    expect(signedUp.json()).toEqual({ accepted: true });
    await app.get(SignUpService).settled();

    const [row] = await db
      .select({ tenantId: memberships.tenantId, slug: tenants.slug })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
      .where(eq(users.email, email));
    expect(row?.slug).toMatch(/^ada-co-[a-z0-9]{6}$/);
    const [lifecycle] = await db
      .select()
      .from(tenantLifecycle)
      .where(eq(tenantLifecycle.tenantId, row!.tenantId));
    expect(lifecycle?.createdBySignUp).toBe(true);

    const again = await app.inject({
      method: 'POST',
      url: '/v1/auth/sign-up',
      payload: { email, name: 'Ada', password: 'a long enough password' },
    });
    // The same answer for a taken address, and no second tenant.
    expect(again.statusCode).toBe(202);
    expect(again.json()).toEqual({ accepted: true });
    await app.get(SignUpService).settled();
    expect(
      await db
        .select({ tenantId: memberships.tenantId })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(users.email, email)),
    ).toHaveLength(1);

    const sweep = app.get(SignUpSweepJob);
    await sweep.sweep(new Date());
    expect(await app.get(Tenancy).find(row!.tenantId)).toBeDefined();
    await sweep.sweep(new Date(Date.now() + 8 * 86_400_000));
    expect(await app.get(Tenancy).find(row!.tenantId)).toBeUndefined();
    // The account stays, in no tenant.
    const [account] = await db
      .select()
      .from(users)
      .where(eq(users.email, email));
    expect(account).toBeDefined();
  });

  it('answers a sign-up before the address is looked at: the time tells nothing either', async () => {
    const repository = app.get(TenantsRepository);
    const insertUser = repository.insertUser.bind(repository);
    let go!: () => void;
    const released = new Promise<void>((resolve) => (go = resolve));
    const held = vi
      .spyOn(repository, 'insertUser')
      .mockImplementationOnce(async (values) => {
        await released;
        return insertUser(values);
      });
    const signedUp = await app.inject({
      method: 'POST',
      url: '/v1/auth/sign-up',
      payload: {
        email: `held-${randomUUID()}@acme.dev`,
        name: 'Ada',
        password: 'a long enough password',
      },
    });
    expect(signedUp.statusCode).toBe(202);
    go();
    await app.get(SignUpService).settled();
    expect(held).toHaveBeenCalledOnce();
    held.mockRestore();
  });

  it('refuses a sign-up with a breached password, and makes no account', async () => {
    const email = `breached-${randomUUID()}@acme.dev`;
    const refused = await app.inject({
      method: 'POST',
      url: '/v1/auth/sign-up',
      payload: { email, name: 'Ada', password: BREACHED },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ code: 'password_breached' });
    expect(await db.select().from(users).where(eq(users.email, email))).toEqual(
      [],
    );
  });

  it('never sweeps a sign-up’s tenant whose members all left it', async () => {
    const email = `left-${randomUUID()}@acme.dev`;
    await app.inject({
      method: 'POST',
      url: '/v1/auth/sign-up',
      payload: { email, name: 'Ada', password: 'a long enough password' },
    });
    await app.get(SignUpService).settled();
    const [row] = await db
      .select({ tenantId: memberships.tenantId, userId: users.id })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(users.email, email));
    // What erasing the founder's account does (iam/personal-data): no membership left.
    await db.delete(memberships).where(eq(memberships.userId, row!.userId));
    await app.get(SignUpSweepJob).sweep(new Date(Date.now() + 8 * 86_400_000));
    expect(await app.get(Tenancy).find(row!.tenantId)).toBeDefined();
  });

  it('lists a user’s tenants and switches between them', async () => {
    const created = await createUser(app, { tenantId: other.tenantId });
    await db
      .insert(memberships)
      .values({ tenantId: operatorTenantId, userId: created.user.id });
    const { headers } = await signIn(app, created.email);

    const mine = await call('GET', '/v1/auth/tenants', headers);
    expect(mine.statusCode).toBe(200);
    const ids = mine.json().items.map((tenant: { id: string }) => tenant.id);
    expect(ids).toEqual(
      expect.arrayContaining([other.tenantId, operatorTenantId]),
    );

    const current = mine
      .json()
      .items.find((tenant: { current: boolean }) => tenant.current).id;
    const target =
      current === other.tenantId ? operatorTenantId : other.tenantId;
    const switched = await call('POST', '/v1/auth/tenant', headers, {
      tenantId: target,
    });
    expect(switched.statusCode).toBe(204);
    expect(switched.headers['set-cookie']).toBeDefined();

    // The switch rotated the session: the old cookie is gone.
    const rotated = { cookie: cookieOf(switched.headers['set-cookie']) };
    expect((await call('GET', '/v1/auth/tenants', headers)).statusCode).toBe(
      401,
    );
    const stranger = await call('POST', '/v1/auth/tenant', rotated, {
      tenantId: randomUUID(),
    });
    expect(stranger.statusCode).toBe(404);
  });

  it('says what sign-up offers in the sign-in methods', async () => {
    const methods = await call('GET', '/v1/auth/methods', {});
    expect(methods.json()).toMatchObject({
      password: true,
      signUp: true,
      tenantSignUp: true,
    });
  });

  it('lets a tenant’s administrators add and remove its domains', async () => {
    const headers = other.admin.headers;
    const editor = (await member(app, other.tenantId, ['editor'])).headers;
    expect((await call('GET', '/v1/branding/domains', editor)).statusCode).toBe(
      403,
    );
    const bad = await call('POST', '/v1/branding/domains', headers, {
      hostname: '10.0.0.1',
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('invalid_hostname');

    const hostname = `app-${randomUUID().slice(0, 8)}.example.com`;
    const added = await call('POST', '/v1/branding/domains', headers, {
      hostname,
    });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({
      hostname,
      verified: false,
      address: {
        type: 'CNAME',
        name: hostname,
        value: new URL(app.get(httpConfig.KEY).appUrl).hostname,
      },
      record: { type: 'TXT', name: `_app-verification.${hostname}` },
    });
    const listed = await call('GET', '/v1/branding/domains', headers);
    expect(
      listed.json().items.map((d: { hostname: string }) => d.hostname),
    ).toContain(hostname);
    expect(
      await app.get(TenantDomainsService).tenantOfHost(hostname),
    ).toBeNull();

    // The branding lock refuses adding and checking, never removing.
    const lock = app.get(BrandingLock);
    lock.locked = true;
    try {
      const refusedAdd = await call('POST', '/v1/branding/domains', headers, {
        hostname: `other-${hostname}`,
      });
      expect(refusedAdd.statusCode).toBe(409);
      expect(refusedAdd.json().code).toBe('branding_locked');
      const refusedCheck = await call(
        'POST',
        `/v1/branding/domains/${added.json().id}/verify`,
        headers,
      );
      expect(refusedCheck.statusCode).toBe(409);
      expect(refusedCheck.json().code).toBe('branding_locked');
    } finally {
      lock.locked = false;
    }

    const removed = await call(
      'DELETE',
      `/v1/branding/domains/${added.json().id}`,
      headers,
    );
    expect(removed.statusCode).toBe(204);
  });

  it('routes a proved domain, says when it leads nowhere, and drops it once the proof is gone', async () => {
    const { tenantId } = other;
    const { headers } = other.admin;
    const domains = app.get(TenantDomainsService);
    const hostname = `own-${randomUUID().slice(0, 8)}.example.com`;
    const added = await call('POST', '/v1/branding/domains', headers, {
      hostname,
    });
    const { id, record } = added.json();
    const check = async () => {
      await app
        .get(SystemContext)
        .run(TENANT_DOMAINS_JOB, (system) => domains.verify(system, id), {
          transaction: false,
          tenantId,
        });
      const listed = await call('GET', '/v1/branding/domains', headers);
      return listed.json().items.find((d: { id: string }) => d.id === id);
    };
    const gone = Object.assign(new Error('no'), { code: 'ENOTFOUND' });

    dns.resolveTxt.mockResolvedValue([[record.value]]);
    dns.lookup.mockRejectedValue(gone);
    expect(await check()).toMatchObject({
      verified: true,
      lastError: 'The hostname has no address yet: publish its CNAME record.',
    });
    expect(await domains.tenantOfHost(hostname)).toBe(tenantId);

    // On it, a member of two tenants has the domain's alone to choose from.
    const both = await createUser(app, { tenantId });
    await db
      .insert(memberships)
      .values({ tenantId: operatorTenantId, userId: both.user.id });
    const session = (await signIn(app, both.email)).headers;
    const choices = async (on: Headers) =>
      (await call('GET', '/v1/auth/tenants', { ...session, ...on }))
        .json()
        .items.map((tenant: { id: string }) => tenant.id);
    expect(await choices({})).toHaveLength(2);
    expect(await choices({ host: hostname })).toEqual([tenantId]);

    // An address, or a lookup that failed: nothing to say.
    dns.lookup.mockRejectedValue(
      Object.assign(new Error('later'), { code: 'EAI_AGAIN' }),
    );
    expect(await check()).toMatchObject({ verified: true, lastError: null });
    dns.lookup.mockResolvedValue({ address: '192.0.2.1', family: 4 });
    expect(await check()).toMatchObject({ verified: true, lastError: null });

    dns.resolveTxt.mockRejectedValue(gone);
    expect(await check()).toMatchObject({
      verified: false,
      lastError: 'DNS lookup failed: ENOTFOUND',
    });
    expect(await domains.tenantOfHost(hostname)).toBeNull();
  });
});
