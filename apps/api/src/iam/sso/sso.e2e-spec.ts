import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import {
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import {
  AuthenticationStorage,
  CurrentUser,
  MfaService,
  SessionService,
  TokenService,
} from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { getDrizzleToken } from '@nestjs/drizzle';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { and, desc, eq } from 'drizzle-orm';
import {
  accessModules,
  member,
  roleIds,
  tenantWithAdmin,
} from '../../../test/access.js';
import { signIn, TEST_PASSWORD } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import {
  authnRequestId,
  browser,
  encryptedSamlResponse,
  fakeDns,
  larkUser,
  local,
  oauth2Idp,
  oidcIdp,
  samlIdp,
  samlResponse,
  verifyDomain,
} from '../../../test/sso.js';
import type { Database } from '../../core/database/database.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { userRoles } from '../access/access.tables.js';
import { auditLog } from '../audit/audit.tables.js';
import { PolicyCache } from '../auth/policy-cache.js';
import { AUTH_EVENTS } from '../auth/auth.events.js';
import { memberships, sessions, users } from '../auth/auth.tables.js';
import { tokenClaims } from '../auth/authentication-method.js';
import {
  BreakGlassGrantSource,
  type BreakGlassGrants,
} from '../auth/break-glass-session.js';
import type { Impersonation } from '../auth/impersonation.js';
import type { RequestPrincipal } from '../auth/principal.js';
import { SsoModule } from './sso.module.js';
import { SsoDomainsCheckJob, SsoProcessor } from './sso.processor.js';
import { SSO_TXT_RESOLVER, type TxtResolver } from './sso.queue.js';
import {
  ssoConnections,
  ssoDomainRoutes,
  ssoIdentities,
  ssoPolicies,
} from './sso.tables.js';
import { SsoAccounts, ssoProvider } from './sso-accounts.service.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.APP_ROLE = 'all';
  // The fake providers are plain HTTP on loopback.
  process.env.SSO_ALLOW_LOOPBACK = 'on';
  process.env.WEB_URL = 'https://web.example.com';
  // Connections keep their secrets encrypted (core/encryption).
  process.env.DATA_ENCRYPTION_KEYS = btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  );
  process.env.REDIS_PREFIX = `test-sso-${process.pid}-${Date.now()}`;
  // Every browser here is one address: the file starts more than the 30 sign-ins a minute a route allows it.
  process.env.RATE_LIMIT_MULTIPLIER = '10';
});

// selfsigned (the SP keys of SAML connections) isn't installed yet: the
// test's own certificate builder stands in for it.
vi.mock('selfsigned', async () => {
  const { selfsignedStandIn } = await import('../../../test/sso.js');
  return { ...selfsignedStandIn, default: selfsignedStandIn };
});

/** Who the request is: a route of no module, any principal. */
@Controller({ path: 'probe', version: VERSION_NEUTRAL })
class ProbeController {
  @Can.Anyone()
  @Get('me')
  me(@CurrentUser() user: RequestPrincipal) {
    return user;
  }
}

/** Break-glass is iam/break-glass's: a stand-in opening the grants a test plants (id: tenant). */
const grants = new Map<string, string>();
@BreakGlassGrantSource()
@Injectable()
class TestGrants implements BreakGlassGrants {
  open(_user: unknown, grantId: string) {
    const tenantId = grants.get(grantId);
    if (!tenantId) throw new ForbiddenException();
    return Promise.resolve({
      tenantId,
      expiresAt: new Date(Date.now() + 60_000),
    });
  }
}

/** Two-factor is iam/account's: a stand-in saying who is enrolled. */
const enrolled = new Set<string>();
@Module({
  controllers: [ProbeController],
  providers: [
    TestGrants,
    {
      provide: MfaService,
      useValue: {
        isEnrolled: (id: string) => Promise.resolve(enrolled.has(id)),
      },
    },
  ],
})
class ProbeModule {}

const DOMAIN = 'acme.test';
const newSecret = () => randomBytes(24).toString('base64url');
type Headers = Record<string, string>;

/**
 * Enterprise sign-on (README.md): a tenant's OIDC, OAuth 2.0 and SAML
 * connections against providers the test makes (keys at run time), its
 * verified domains, SSO required and its break-glass exemptions.
 */
describe('enterprise SSO (e2e)', () => {
  let app: NestNodeApplication;
  const dns = fakeDns();
  let tenantId: string;
  let admin: { id: string; headers: Headers };

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    headers: Headers,
    payload?: object,
  ) => app.inject({ method, url, headers, ...(payload && { payload }) });
  const db = () => app.get<Database>(getDrizzleToken());

  /** The reasons this tenant's SSO sign-ins were refused (audited), newest first. */
  const refusals = async () =>
    (
      await app
        .get(Tenancy)
        .run(tenantId, () =>
          db()
            .select({ details: auditLog.details })
            .from(auditLog)
            .where(eq(auditLog.action, 'auth.sign-in-failed'))
            .orderBy(desc(auditLog.at)),
        )
    ).map((row) => String(row.details?.reason));

  const failed = (location: string) =>
    new URL(location).searchParams.get('error') === 'sso_failed';

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      SsoModule,
      ProbeModule,
    );
    // The TXT lookups answer from the fake DNS.
    app.get<TxtResolver>(SSO_TXT_RESOLVER).resolveTxt = (name) =>
      dns.resolver.resolveTxt(name);
    ({ tenantId, admin } = await tenantWithAdmin(app));
    await verifyDomain(app, dns, admin.headers, tenantId, DOMAIN);
  });

  afterAll(async () => {
    await app?.close();
  });

  describe('connections and domains', () => {
    it('need Access.manageSso, start off, and keep the client secret encrypted', async () => {
      const viewer = await member(app, tenantId, ['viewer']);
      expect(
        (await call('GET', '/v1/sso/connections', viewer.headers)).statusCode,
      ).toBe(403);
      const secret = newSecret();
      const created = await call('POST', '/v1/sso/connections', admin.headers, {
        protocol: 'oidc',
        name: `oidc-${randomUUID().slice(0, 8)}`,
        issuer: 'https://login.acme.test',
        clientId: 'app',
        clientSecret: secret,
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().enabled).toBe(false);
      expect(created.body).not.toContain(secret);
      // Off: its sign-in URL is a 404, as an unknown connection's.
      expect(
        (await browser(app).get(local(created.json().loginUrl))).statusCode,
      ).toBe(404);
      const [row] = await app
        .get(Tenancy)
        .run(tenantId, () =>
          db()
            .select({ stored: ssoConnections.clientSecret })
            .from(ssoConnections)
            .where(eq(ssoConnections.id, created.json().id)),
        );
      expect(String(row!.stored)).not.toContain(secret);
    });

    it('take who signs people in only from whoever may grant every role members hold', async () => {
      const role = await call('POST', '/v1/access/roles', admin.headers, {
        name: `SSO manager ${randomUUID().slice(0, 6)}`,
        permissions: [
          { subject: 'Access', action: 'manageSso', conditions: [] },
        ],
      });
      expect(role.statusCode, role.body).toBe(201);
      const manager = await member(app, tenantId, [role.json().id]);
      const oidc = { issuer: 'https://login.acme.test', clientId: 'app' };
      const create = (headers: Record<string, string>) =>
        call('POST', '/v1/sso/connections', headers, {
          protocol: 'oidc',
          name: `managed-${randomUUID().slice(0, 8)}`,
          ...oidc,
          clientSecret: newSecret(),
        });

      // No role mapped: an IdP signs the members in with the roles they hold.
      const theirs = await create(manager.headers);
      expect(theirs.statusCode, theirs.body).toBe(403);
      expect(theirs.json()).toMatchObject({
        code: 'sso_administrator_required',
        detail: expect.stringMatching(/^Ask an administrator/),
      });
      const created = await create(admin.headers);
      expect(created.statusCode, created.body).toBe(201);
      const change = (headers: Record<string, string>, changes: object) =>
        call(
          'PATCH',
          `/v1/sso/connections/${created.json().id}`,
          headers,
          changes,
        );
      for (const changes of [
        { issuer: 'https://evil.acme.test' },
        { clientId: 'theirs' },
        { clientSecret: newSecret() },
        { enabled: true },
      ]) {
        const refused = await change(manager.headers, changes);
        expect(
          refused.statusCode,
          `${Object.keys(changes).join()}: ${refused.body}`,
        ).toBe(403);
      }
      // A new name, sent with the rest as it was (the web app does), and turning it off.
      const renamed = await change(manager.headers, {
        name: `renamed-${randomUUID().slice(0, 8)}`,
        ...oidc,
      });
      expect(renamed.statusCode, renamed.body).toBe(200);
      expect(renamed.json()).toMatchObject({ enabled: false, oidc });
      expect((await change(admin.headers, { enabled: true })).statusCode).toBe(
        200,
      );
      const off = await change(manager.headers, { enabled: false });
      expect(off.statusCode, off.body).toBe(200);
      expect(
        (await change(admin.headers, { issuer: 'https://login2.acme.test' }))
          .statusCode,
      ).toBe(200);
    });

    it('verify a domain through its TXT record only', async () => {
      await call('POST', '/v1/sso/domains', admin.headers, {
        domain: 'unverified.test',
      });
      const domains = (
        await call('GET', '/v1/sso/domains', admin.headers)
      ).json<{
        items: { domain: string; verified: boolean }[];
      }>();
      const byName = (name: string) =>
        domains.items.find((d) => d.domain === name);
      expect(byName('unverified.test')?.verified).toBe(false);
      expect(byName(DOMAIN)?.verified).toBe(true);
    });
  });

  it('checks every verified domain each night, and ends one whose record is gone', async () => {
    const other = await tenantWithAdmin(app);
    const domain = `moving-${randomUUID().slice(0, 6)}.test`;
    await verifyDomain(app, dns, other.admin.headers, other.tenantId, domain);
    const listed = async () =>
      (await call('GET', '/v1/sso/domains', other.admin.headers))
        .json<{ items: { domain: string; verified: boolean }[] }>()
        .items.find((d) => d.domain === domain);
    const routed = async () =>
      (
        await db()
          .select({ tenantId: ssoDomainRoutes.tenantId })
          .from(ssoDomainRoutes)
          .where(eq(ssoDomainRoutes.domain, domain))
      ).length;
    expect((await listed())?.verified).toBe(true);

    // Still there: nothing changes.
    expect(await app.get(SsoDomainsCheckJob).run()).toBeGreaterThan(0);
    expect((await listed())?.verified).toBe(true);
    // Gone (the domain changed hands): the domain is no longer the tenant's.
    dns.records.delete(`_sso-verification.${domain}`);
    await app.get(SsoDomainsCheckJob).run();
    expect((await listed())?.verified).toBe(false);
    expect(await routed()).toBe(0);
    // This tenant's own domain was left alone.
    expect(
      (await call('GET', '/v1/sso/domains', admin.headers))
        .json<{ items: { domain: string; verified: boolean }[] }>()
        .items.find((d) => d.domain === DOMAIN)?.verified,
    ).toBe(true);
  });

  describe('OpenID Connect', () => {
    let idp: Awaited<ReturnType<typeof oidcIdp>>;
    let connection: { id: string; loginUrl: string };

    beforeAll(async () => {
      idp = await oidcIdp('acme-app');
      const created = await call('POST', '/v1/sso/connections', admin.headers, {
        protocol: 'oidc',
        name: `oidc-${randomUUID().slice(0, 8)}`,
        issuer: idp.issuer,
        clientId: 'acme-app',
        clientSecret: newSecret(),
        jitProvisioning: true,
        enabled: true,
      });
      expect(created.statusCode).toBe(201);
      connection = created.json();
      // The worker's job: the discovery document, through the guarded fetch.
      await app
        .get(SsoProcessor)
        .run({ kind: 'oidc-discovery', connectionId: connection.id, tenantId });
      const fetched = (
        await call('GET', `/v1/sso/connections/${connection.id}`, admin.headers)
      ).json();
      expect(fetched.oidc.metadataError).toBeNull();
    });
    afterAll(() => idp.close());

    const start = async () => {
      const b = browser(app);
      const login = await b.get(local(connection.loginUrl));
      expect(login.statusCode).toBe(302);
      const location = login.headers.location as string;
      expect(location).toContain(`${idp.issuer}/authorize?`);
      expect(location).toContain('code_challenge_method=S256');
      return { b, location };
    };
    const callback = async (
      b: ReturnType<typeof browser>,
      params: Record<string, string>,
    ) => {
      const res = await b.get(
        `/v1/auth/sso/${tenantId}/${connection.id}/oidc/callback?${new URLSearchParams(params)}`,
      );
      expect(res.statusCode).toBe(302);
      return res.headers.location as string;
    };

    it('signs a person in just in time from a verified address (PKCE, state, nonce)', async () => {
      const { b, location } = await start();
      const email = `${randomUUID().slice(0, 8)}@${DOMAIN}`;
      const landed = await callback(
        b,
        idp.issue(location, { sub: randomUUID(), email, email_verified: true }),
      );
      expect(new URL(landed).origin).toBe('https://web.example.com');
      expect(failed(landed)).toBe(false);
      const me = await b.get('/probe/me');
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({ email, tenantId });
      expect(idp.tokenRequests.at(-1)!.get('code_verifier')).toBeTruthy();
    });

    it('refuses a wrong nonce, another browser, an unverified address; takes a code once', async () => {
      const first = await start();
      expect(
        failed(
          await callback(
            first.b,
            idp.issue(first.location, {
              sub: randomUUID(),
              email: `a@${DOMAIN}`,
              email_verified: true,
              nonce: 'another',
            }),
          ),
        ),
      ).toBe(true);
      expect((await refusals())[0]).toMatch(/^token_rejected:/);

      const second = await start();
      const params = idp.issue(second.location, {
        sub: randomUUID(),
        email: `b@${DOMAIN}`,
        email_verified: true,
      });
      expect(failed(await callback(browser(app), params))).toBe(true);
      expect((await browser(app).get('/probe/me')).statusCode).toBe(401);

      const third = await start();
      expect(
        failed(
          await callback(
            third.b,
            idp.issue(third.location, {
              sub: randomUUID(),
              email: `c@${DOMAIN}`,
              email_verified: false,
            }),
          ),
        ),
      ).toBe(true);

      const fourth = await start();
      const once = idp.issue(fourth.location, {
        sub: randomUUID(),
        email: `d@${DOMAIN}`,
        email_verified: true,
      });
      expect(failed(await callback(fourth.b, once))).toBe(false);
      expect(failed(await callback(fourth.b, once))).toBe(true);
    });

    it('refuses an address mail cannot be sent to', async () => {
      const { b, location } = await start();
      const params = idp.issue(location, {
        sub: randomUUID(),
        email: `not an address@${DOMAIN}`,
        email_verified: true,
      });
      expect(failed(await callback(b, params))).toBe(true);
      expect((await refusals())[0]).toBe('email_invalid');
    });

    it('refuses an ID token signed with another key', async () => {
      const { b, location } = await start();
      const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      const params = idp.issue(
        location,
        {
          sub: randomUUID(),
          email: `forged-${randomUUID().slice(0, 8)}@${DOMAIN}`,
          email_verified: true,
        },
        privateKey,
      );
      expect(failed(await callback(b, params))).toBe(true);
      expect((await refusals())[0]).toMatch(/^token_rejected:/);
      expect((await b.get('/probe/me')).statusCode).toBe(401);
    });

    it('signs nobody in through a connection turned off or deleted meanwhile', async () => {
      const accounts = app.get(SsoAccounts);
      const resolve = accounts.resolve.bind(accounts);
      const change = (method: 'PATCH' | 'DELETE', payload?: object) =>
        call(
          method,
          `/v1/sso/connections/${connection.id}`,
          admin.headers,
          payload,
        );
      for (const meanwhile of [
        () => change('PATCH', { enabled: false }),
        () => change('DELETE'),
      ]) {
        expect((await change('PATCH', { enabled: true })).statusCode).toBe(200);
        const { b, location } = await start();
        // The provider answered, and there is no session yet.
        const resolved = vi
          .spyOn(accounts, 'resolve')
          .mockImplementationOnce(async (...args) => {
            const userId = await resolve(...args);
            expect((await meanwhile()).statusCode).toBeLessThan(300);
            return userId;
          });
        const landed = await callback(
          b,
          idp.issue(location, {
            sub: randomUUID(),
            email: `${randomUUID().slice(0, 8)}@${DOMAIN}`,
            email_verified: true,
          }),
        );
        resolved.mockRestore();
        expect(failed(landed)).toBe(true);
        expect((await refusals())[0]).toBe('connection_off');
        expect((await b.get('/probe/me')).statusCode).toBe(401);
      }
    });
  });

  it('matches people again once a connection points at another provider', async () => {
    const old = await oidcIdp('moved');
    const next = await oidcIdp('moved');
    try {
      const { id, loginUrl } = (
        await call('POST', '/v1/sso/connections', admin.headers, {
          protocol: 'oidc',
          name: 'moved',
          issuer: old.issuer,
          clientId: 'moved',
          clientSecret: newSecret(),
          jitProvisioning: true,
          enabled: true,
        })
      ).json<{ id: string; loginUrl: string }>();
      const discover = () =>
        app
          .get(SsoProcessor)
          .run({ kind: 'oidc-discovery', connectionId: id, tenantId });
      const change = async (changes: object) => {
        const url = `/v1/sso/connections/${id}`;
        const changed = await call('PATCH', url, admin.headers, changes);
        expect(changed.statusCode, changed.body).toBe(200);
        await discover();
      };
      const address = () => `${randomUUID().slice(0, 8)}@${DOMAIN}`;
      const signInAt = async (idp: typeof old, sub: string, email: string) => {
        const b = browser(app);
        const login = await b.get(local(loginUrl));
        const params = idp.issue(login.headers.location as string, {
          sub,
          email,
          email_verified: true,
        });
        await b.get(
          `/v1/auth/sso/${tenantId}/${id}/oidc/callback?${new URLSearchParams(params)}`,
        );
        const me = await b.get('/probe/me');
        expect(me.statusCode, me.body).toBe(200);
        return { b, userId: me.json<{ id: string }>().id };
      };
      const inTenant = <T>(work: () => Promise<T>) =>
        app.get(Tenancy).run(tenantId, work);
      await discover();
      const email = address();
      const { userId } = await signInAt(old, 'employee-1', email);
      const away = await signInAt(old, 'employee-2', address());

      // The same provider, a new secret: the link holds, whatever the address.
      await change({ issuer: `${old.issuer}/`, clientSecret: newSecret() });
      expect((await signInAt(old, 'employee-1', address())).userId).toBe(
        userId,
      );

      const [before] = await inTenant(() =>
        db().select().from(ssoConnections).where(eq(ssoConnections.id, id)),
      );
      await change({ issuer: next.issuer });

      // Its employee-1 is someone else; the first one is known by address.
      expect((await signInAt(next, 'employee-1', address())).userId).not.toBe(
        userId,
      );
      expect((await signInAt(next, 'employee-7', email)).userId).toBe(userId);

      const [entry] = await inTenant(() =>
        db()
          .select({ details: auditLog.details })
          .from(auditLog)
          .where(
            and(
              eq(auditLog.action, 'sso.connection-updated'),
              eq(auditLog.targetId, id),
            ),
          )
          .orderBy(desc(auditLog.at))
          .limit(1),
      );
      expect(entry!.details).toMatchObject({
        changed: ['issuer'],
        identitiesRemoved: 2,
      });

      // The old one's answer to a sign-in the change overtook links nobody.
      await expect(
        inTenant(() =>
          app.get(SsoAccounts).resolve(before!, {
            subject: 'employee-3',
            email: address(),
            emailVerified: true,
          }),
        ),
      ).rejects.toThrow('provider_changed');

      // Not back since, and still signed in: until the connection is off.
      expect((await away.b.get('/probe/me')).statusCode).toBe(200);
      await change({ enabled: false });
      expect((await away.b.get('/probe/me')).statusCode).toBe(401);
    } finally {
      await old.close();
      await next.close();
    }
  });

  describe('roles from the IdP groups', () => {
    let gamma: Awaited<ReturnType<typeof tenantWithAdmin>>;
    let idp: Awaited<ReturnType<typeof oidcIdp>>;
    let connection: { id: string; loginUrl: string };
    let administrator: string;
    let editor: string;
    const GAMMA = 'gamma.test';

    beforeAll(async () => {
      gamma = await tenantWithAdmin(app);
      await verifyDomain(app, dns, gamma.admin.headers, gamma.tenantId, GAMMA);
      [administrator, editor] = await roleIds(
        app,
        gamma.tenantId,
        'administrator',
        'editor',
      );
      idp = await oidcIdp('gamma-app');
      const created = await call(
        'POST',
        '/v1/sso/connections',
        gamma.admin.headers,
        {
          protocol: 'oidc',
          name: 'gamma',
          issuer: idp.issuer,
          clientId: 'gamma-app',
          clientSecret: newSecret(),
          jitProvisioning: true,
          enabled: true,
          roleMappings: [
            { group: 'admins', roleId: administrator },
            { group: 'editors', roleId: editor },
          ],
        },
      );
      expect(created.statusCode, created.body).toBe(201);
      connection = created.json();
      await app.get(SsoProcessor).run({
        kind: 'oidc-discovery',
        connectionId: connection.id,
        tenantId: gamma.tenantId,
      });
    });
    afterAll(() => idp.close());

    /** Signs `sub` in with these groups: the account's id. */
    const signInWith = async (sub: string, email: string, groups: string[]) => {
      const b = browser(app);
      const login = await b.get(local(connection.loginUrl));
      const params = idp.issue(login.headers.location as string, {
        sub,
        email,
        email_verified: true,
        groups,
      });
      const landed = await b.get(
        `/v1/auth/sso/${gamma.tenantId}/${connection.id}/oidc/callback?${new URLSearchParams(params)}`,
      );
      expect(failed(landed.headers.location as string)).toBe(false);
      return (await b.get('/probe/me')).json<{ id: string }>().id;
    };
    const rolesOf = async (userId: string) =>
      (
        await app
          .get(Tenancy)
          .run(gamma.tenantId, () =>
            db()
              .select({ roleId: userRoles.roleId })
              .from(userRoles)
              .where(eq(userRoles.userId, userId)),
          )
      )
        .map((row) => row.roleId)
        .sort();
    const setAdministrator = (userId: string, held: boolean) =>
      app.get(Tenancy).run(gamma.tenantId, () =>
        held
          ? db().insert(userRoles).values({ userId, roleId: administrator })
          : db()
              .delete(userRoles)
              .where(
                and(
                  eq(userRoles.userId, userId),
                  eq(userRoles.roleId, administrator),
                ),
              ),
      );

    it("grants and takes back a group's role, never the last administrator's", async () => {
      const sub = randomUUID();
      const email = `${randomUUID().slice(0, 8)}@${GAMMA}`;
      const id = await signInWith(sub, email, ['admins', 'editors']);
      expect(await rolesOf(id)).toEqual([administrator, editor].sort());

      // The IdP drops a group: its role goes at the next sign-in.
      await signInWith(sub, email, ['admins']);
      expect(await rolesOf(id)).toEqual([administrator]);

      // The tenant's only administrator: the IdP can't take it back.
      await setAdministrator(gamma.admin.id, false);
      await signInWith(sub, email, []);
      expect(await rolesOf(id)).toEqual([administrator]);
      const [synced] = await app
        .get(Tenancy)
        .run(gamma.tenantId, () =>
          db()
            .select({ details: auditLog.details })
            .from(auditLog)
            .where(eq(auditLog.action, 'sso.roles-synced'))
            .orderBy(desc(auditLog.at))
            .limit(1),
        );
      expect(synced?.details).toMatchObject({
        keptLastAdministrator: [administrator],
      });
      await setAdministrator(gamma.admin.id, true);

      // Every group mapping removed: what they granted goes too.
      const unmapped = await call(
        'PATCH',
        `/v1/sso/connections/${connection.id}`,
        gamma.admin.headers,
        { roleMappings: [] },
      );
      expect(unmapped.statusCode, unmapped.body).toBe(200);
      await signInWith(sub, email, ['admins', 'editors']);
      expect(await rolesOf(id)).toEqual([]);
    });

    it('signs a known identity in only while its domain stays verified', async () => {
      const sub = randomUUID();
      await signInWith(sub, `${randomUUID().slice(0, 8)}@${GAMMA}`, []);
      // The domain changed hands: the nightly check ends its verification.
      dns.records.delete(`_sso-verification.${GAMMA}`);
      await app.get(SsoDomainsCheckJob).run();
      const b = browser(app);
      const login = await b.get(local(connection.loginUrl));
      const params = idp.issue(login.headers.location as string, {
        sub,
        email: `someone-else@${GAMMA}`,
        email_verified: true,
      });
      const landed = await b.get(
        `/v1/auth/sso/${gamma.tenantId}/${connection.id}/oidc/callback?${new URLSearchParams(params)}`,
      );
      expect(failed(landed.headers.location as string)).toBe(true);
      expect((await b.get('/probe/me')).statusCode).toBe(401);
    });
  });

  describe('OAuth 2.0 (a Lark-shaped provider)', () => {
    let idp: Awaited<ReturnType<typeof oauth2Idp>>;
    const secret = newSecret();
    let connection: { id: string; loginUrl: string };

    beforeAll(async () => {
      idp = await oauth2Idp();
      const created = await call('POST', '/v1/sso/connections', admin.headers, {
        protocol: 'oauth2',
        name: `lark-${randomUUID().slice(0, 8)}`,
        preset: { name: 'lark', region: 'feishu' },
        ...idp.endpoints,
        clientId: 'cli_lark',
        clientSecret: secret,
        jitProvisioning: true,
        enabled: true,
      });
      expect(created.statusCode).toBe(201);
      connection = created.json();
    });
    afterAll(() => idp.close());

    const signIn = async (answer: Parameters<typeof idp.issue>[1]) => {
      const b = browser(app);
      const login = await b.get(local(connection.loginUrl));
      expect(login.statusCode).toBe(302);
      const params = idp.issue(login.headers.location as string, answer);
      const res = await b.get(
        `/v1/auth/sso/${tenantId}/${connection.id}/oauth2/callback?${new URLSearchParams(params)}`,
      );
      expect(res.statusCode).toBe(302);
      return { b, location: res.headers.location as string };
    };

    it('shows the mapping, never the secret, and has no discovery', async () => {
      const shown = await call(
        'GET',
        `/v1/sso/connections/${connection.id}`,
        admin.headers,
      );
      expect(shown.json()).toMatchObject({
        protocol: 'oauth2',
        oauth2: {
          ...idp.endpoints,
          tokenEndpointAuthMethod: 'client_secret_post',
        },
      });
      expect(shown.body).not.toContain(secret);
      const refresh = await call(
        'POST',
        `/v1/sso/connections/${connection.id}/refresh`,
        admin.headers,
      );
      expect(refresh.statusCode).toBe(409);
      expect(refresh.json().code).toBe('sso_no_discovery');
    });

    it('signs a person in (PKCE, the secret posted), and refuses a failed answer', async () => {
      const email = `${randomUUID().slice(0, 8)}@${DOMAIN}`;
      const { b, location } = await signIn(
        larkUser({ open_id: `ou_${randomUUID()}`, enterprise_email: email }),
      );
      expect(failed(location)).toBe(false);
      expect((await b.get('/probe/me')).json()).toMatchObject({ email });
      expect(idp.tokenRequests.at(-1)!.form.get('client_secret')).toBe(secret);

      const refused = await signIn(larkUser({ open_id: 'ou_x' }, 99991663));
      expect(failed(refused.location)).toBe(true);
      expect((await refusals())[0]).toBe('userinfo_error:99991663');
      // A redirect from the user-info endpoint is never followed.
      const redirected = await signIn({ redirect: '/elsewhere' });
      expect(failed(redirected.location)).toBe(true);
      expect(idp.elsewhere).toBe(0);
    });
  });

  describe('SAML', () => {
    const idp = samlIdp();
    let connection: {
      id: string;
      loginUrl: string;
      saml: { spEntityId: string; acsUrl: string; metadataUrl: string };
    };

    beforeAll(async () => {
      const created = await call('POST', '/v1/sso/connections', admin.headers, {
        protocol: 'saml',
        name: `saml-${randomUUID().slice(0, 8)}`,
        idpEntityId: idp.entityId,
        idpSsoUrl: 'https://idp.acme.test/sso',
        idpCertificates: [idp.cert],
        jitProvisioning: true,
        enabled: true,
      });
      expect(created.statusCode).toBe(201);
      connection = created.json();
    });

    const start = async () => {
      const b = browser(app);
      const login = await b.get(local(connection.loginUrl));
      expect(login.statusCode).toBe(302);
      expect(login.headers.location).toMatch(
        /^https:\/\/idp\.acme\.test\/sso\?SAMLRequest=/,
      );
      return { b, requestId: authnRequestId(login.headers.location as string) };
    };
    /** The IdP's form post, from its own site, then the hand-over: where it landed. */
    const post = async (b: ReturnType<typeof browser>, response: string) => {
      const acs = await b.send({
        method: 'POST',
        url: local(connection.saml.acsUrl),
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'https://idp.acme.test',
          'sec-fetch-site': 'cross-site',
        },
        payload: new URLSearchParams({ SAMLResponse: response }).toString(),
      });
      expect(acs.statusCode).toBe(303);
      const location = acs.headers.location as string;
      if (!location.includes('/saml/complete')) return location;
      const complete = await b.get(local(location));
      expect(complete.statusCode).toBe(302);
      return complete.headers.location as string;
    };
    const valid = (
      requestId: string | undefined,
      overrides: Partial<Parameters<typeof samlResponse>[1]> = {},
    ) => ({
      audience: connection.saml.spEntityId,
      acs: connection.saml.acsUrl,
      nameId: `employee-${randomUUID()}`,
      email: `${randomUUID().slice(0, 8)}@${DOMAIN}`,
      inResponseTo: requestId,
      ...overrides,
    });

    /** Ours, which the IdP encrypts to. */
    const spCertificate = async () =>
      (
        await call('GET', `/v1/sso/connections/${connection.id}`, admin.headers)
      ).json<{ saml: { spCertificate: { pem: string } } }>().saml.spCertificate
        .pem;

    it('serves its SP metadata', async () => {
      const metadata = await browser(app).get(
        local(connection.saml.metadataUrl),
      );
      expect(metadata.statusCode).toBe(200);
      expect(metadata.headers['content-type']).toContain(
        'application/samlmetadata+xml',
      );
      expect(metadata.body).toContain(connection.saml.acsUrl);
    });

    it('signs a person in from a validly signed assertion, once', async () => {
      const { b, requestId } = await start();
      const assertion = valid(requestId);
      const response = samlResponse(idp, assertion);
      expect(failed(await post(b, response))).toBe(false);
      expect((await b.get('/probe/me')).json()).toMatchObject({
        email: assertion.email,
        tenantId,
      });
      // Replayed, from another browser: refused.
      const attacker = browser(app);
      expect(failed(await post(attacker, response))).toBe(true);
      expect((await attacker.get('/probe/me')).statusCode).toBe(401);
    });

    it('refuses a changed assertion, another key, audience, issuer or an expired one', async () => {
      const cases: Partial<Parameters<typeof samlResponse>[1]>[] = [
        { tamper: (xml) => xml.replace(/employee-[0-9a-f-]+/, 'employee-ceo') },
        { signWith: samlIdp() },
        { audience: 'https://other.example.com/sp' },
        { issuer: 'https://evil.example.com' },
        // Past the clock skew allowed.
        { notOnOrAfter: Date.now() - 10 * 60_000 },
      ];
      for (const [index, overrides] of cases.entries()) {
        const { b, requestId } = await start();
        const landed = await post(
          b,
          samlResponse(idp, valid(requestId, overrides)),
        );
        expect(failed(landed), `case ${index}`).toBe(true);
        expect((await b.get('/probe/me')).statusCode).toBe(401);
      }
    });

    it('shows its certificates, so the next one goes beside the one in use', async () => {
      const url = `/v1/sso/connections/${connection.id}`;
      const next = samlIdp();
      const { saml } = (await call('GET', url, admin.headers)).json<{
        saml: { idpCertificates: { pem: string }[] };
      }>();
      const both = await call('PATCH', url, admin.headers, {
        idpCertificates: [
          ...saml.idpCertificates.map(({ pem }) => pem),
          next.cert,
        ],
      });
      expect(both.statusCode, both.body).toBe(200);
      try {
        // While the IdP changes keys, an answer signed by either signs in.
        for (const signWith of [idp, next]) {
          const { b, requestId } = await start();
          expect(
            failed(
              await post(b, samlResponse(idp, valid(requestId, { signWith }))),
            ),
          ).toBe(false);
        }
      } finally {
        await call('PATCH', url, admin.headers, {
          idpCertificates: [idp.cert],
        });
      }
    });

    it('refuses a Response that is not signed itself', async () => {
      const { b, requestId } = await start();
      expect(
        failed(
          await post(
            b,
            samlResponse(idp, valid(requestId, { signResponse: false })),
          ),
        ),
      ).toBe(true);
      expect((await refusals())[0]).toMatch(/^response_invalid:/);
      expect((await b.get('/probe/me')).statusCode).toBe(401);
    });

    it('refuses an answer that is slow to read before it checks the signature', async () => {
      for (const [content, reason] of [
        ['<a/>'.repeat(2_000), 'too_large'],
        ['<!a>', 'not_xml'],
      ]) {
        const { b, requestId } = await start();
        const response = `<Response InResponseTo="${requestId}">${content}</Response>`;
        expect(
          failed(await post(b, Buffer.from(response).toString('base64'))),
        ).toBe(true);
        expect((await refusals())[0]).toBe(`response_invalid:${reason}`);
      }
    });

    it('refuses an IdP-initiated sign-in unless allowed, then takes it once', async () => {
      const url = `/v1/sso/connections/${connection.id}`;
      expect(
        failed(await post(browser(app), samlResponse(idp, valid(undefined)))),
      ).toBe(true);
      const allowed = await call('PATCH', url, admin.headers, {
        allowIdpInitiated: true,
      });
      expect(allowed.statusCode, allowed.body).toBe(200);
      try {
        const response = samlResponse(idp, valid(undefined));
        const b = browser(app);
        expect(failed(await post(b, response))).toBe(false);
        expect((await b.get('/probe/me')).statusCode).toBe(200);
        // No request of ours to bind it: the assertion's ID refuses a replay.
        const attacker = browser(app);
        expect(failed(await post(attacker, response))).toBe(true);
        expect((await refusals())[0]).toBe('assertion_replayed');
        expect((await attacker.get('/probe/me')).statusCode).toBe(401);
      } finally {
        await call('PATCH', url, admin.headers, { allowIdpInitiated: false });
      }
    });

    it('accepts an answer that starts with a byte order mark or a line break', async () => {
      for (const first of ['\uFEFF', '\n']) {
        const { b, requestId } = await start();
        const xml = Buffer.from(samlResponse(idp, valid(requestId)), 'base64');
        const response = Buffer.concat([Buffer.from(first), xml]);
        expect(
          failed(await post(b, response.toString('base64'))),
          JSON.stringify(first),
        ).toBe(false);
        expect((await b.get('/probe/me')).statusCode).toBe(200);
      }
    });

    it('accepts an encrypted assertion, and only that once it is required', async () => {
      const url = `/v1/sso/connections/${connection.id}`;
      const first = await start();
      const pem = await spCertificate();
      expect(
        failed(
          await post(
            first.b,
            await encryptedSamlResponse(idp, valid(first.requestId), pem),
          ),
        ),
      ).toBe(false);
      expect((await first.b.get('/probe/me')).statusCode).toBe(200);
      const required = await call('PATCH', url, admin.headers, {
        requireEncryptedAssertions: true,
      });
      expect(required.statusCode, required.body).toBe(200);
      try {
        // One encrypted elsewhere in the answer doesn't stand in for it.
        const elsewhere = {
          attributes: { note: ['<saml:EncryptedAssertion/>'] },
        };
        for (const overrides of [{}, elsewhere]) {
          const { b, requestId } = await start();
          const plain = samlResponse(idp, valid(requestId, overrides));
          expect(failed(await post(b, plain))).toBe(true);
          expect((await refusals())[0]).toBe('assertion_not_encrypted');
        }
        const encrypted = await start();
        expect(
          failed(
            await post(
              encrypted.b,
              await encryptedSamlResponse(idp, valid(encrypted.requestId), pem),
            ),
          ),
        ).toBe(false);
      } finally {
        await call('PATCH', url, admin.headers, {
          requireEncryptedAssertions: false,
        });
      }
    });

    it('refuses an encrypted assertion that is slow to read, or not readable', async () => {
      const pem = await spCertificate();
      const reason = async (
        overrides: Parameters<typeof valid>[1],
        ...encryption: [string, { namespace: string }?]
      ) => {
        const { b, requestId } = await start();
        const response = await encryptedSamlResponse(
          idp,
          valid(requestId, overrides),
          ...encryption,
        );
        expect(failed(await post(b, response))).toBe(true);
        return (await refusals())[0];
      };
      const slow = { attributes: { groups: ['<a/>'.repeat(2_000)] } };
      expect(await reason(slow, pem)).toBe('response_invalid:too_large');
      expect(await reason(slow, pem, { namespace: 'urn:other' })).toBe(
        'response_invalid:too_large',
      );
      const unclean = (xml: string) => xml.replace('<saml:Subject', '<a b/>$&');
      expect(await reason({ tamper: unclean }, pem)).toBe(
        'response_invalid:not_xml',
      );
      // Encrypted to a key that isn't ours.
      expect(await reason({}, idp.cert)).toMatch(/^response_invalid:/);
    });

    it('refuses an address of an unverified domain', async () => {
      const { b, requestId } = await start();
      expect(
        failed(
          await post(
            b,
            samlResponse(idp, valid(requestId, { email: 'x@unverified.test' })),
          ),
        ),
      ).toBe(true);
    });
  });

  describe('SSO required', () => {
    let beta: Awaited<ReturnType<typeof tenantWithAdmin>>;
    let idp: Awaited<ReturnType<typeof oidcIdp>>;
    let connection: { id: string; loginUrl: string };
    const BETA = 'beta.test';

    beforeAll(async () => {
      beta = await tenantWithAdmin(app);
      await verifyDomain(app, dns, beta.admin.headers, beta.tenantId, BETA);
      idp = await oidcIdp('beta-app');
    });
    afterAll(() => idp.close());

    const setPolicy = (requireSso: boolean) =>
      call('PUT', '/v1/sso/policy', beta.admin.headers, { requireSso });
    /** A browser signed in through the connection. */
    const ssoSession = async () => {
      const b = browser(app);
      const login = await b.get(local(connection.loginUrl));
      const params = idp.issue(login.headers.location as string, {
        sub: randomUUID(),
        email: `${randomUUID().slice(0, 8)}@${BETA}`,
        email_verified: true,
      });
      const landed = await b.get(
        `/v1/auth/sso/${beta.tenantId}/${connection.id}/oidc/callback?${new URLSearchParams(params)}`,
      );
      expect(failed(landed.headers.location as string)).toBe(false);
      expect((await b.get('/probe/me')).statusCode).toBe(200);
      return b;
    };
    /** The same, as an administrator. */
    const ssoAdministrator = async () => {
      const b = await ssoSession();
      const { id: userId } = (await b.get('/probe/me')).json<{ id: string }>();
      const [administrator] = await roleIds(
        app,
        beta.tenantId,
        'administrator',
      );
      await app
        .get(Tenancy)
        .run(beta.tenantId, () =>
          db().insert(userRoles).values({ userId, roleId: administrator! }),
        );
      return { b, userId };
    };

    it('is refused while it would lock everyone out', async () => {
      expect((await setPolicy(true)).json().code).toBe(
        'sso_connection_required',
      );
      const created = await call(
        'POST',
        '/v1/sso/connections',
        beta.admin.headers,
        {
          protocol: 'oidc',
          name: 'beta',
          issuer: idp.issuer,
          clientId: 'beta-app',
          clientSecret: newSecret(),
          jitProvisioning: true,
          enabled: true,
        },
      );
      connection = created.json();
      await app.get(SsoProcessor).run({
        kind: 'oidc-discovery',
        connectionId: connection.id,
        tenantId: beta.tenantId,
      });
      // A password session, not exempted: they would lock themselves out.
      const lockout = await setPolicy(true);
      expect(lockout.statusCode).toBe(409);
      expect(lockout.json().code).toBe('sso_lockout');
    });

    it('closes every other way in, save the exempted administrator (two-factor)', async () => {
      const viewer = await member(app, beta.tenantId, ['viewer']);
      const exempt = (headers: Headers) =>
        call('PUT', `/v1/sso/exemptions/${beta.admin.id}`, headers, {
          reason: 'Break-glass administrator',
        });
      expect((await exempt(beta.admin.headers)).json().code).toBe(
        'sso_exemption_needs_mfa',
      );
      enrolled.add(beta.admin.id);
      expect((await exempt(beta.admin.headers)).statusCode).toBe(200);
      const policy = await setPolicy(true);
      expect(policy.statusCode).toBe(200);
      expect(policy.json()).toMatchObject({
        requireSso: true,
        exemptions: [{ userId: beta.admin.id }],
      });

      const restricted = await call('GET', '/probe/me', viewer.headers);
      expect(restricted.statusCode).toBe(403);
      expect(restricted.json().code).toBe('sso_required');
      expect(
        (await call('GET', '/probe/me', beta.admin.headers)).statusCode,
      ).toBe(200);
      // Their own exemption is how they are in: not removable by them.
      const own = await call(
        'DELETE',
        `/v1/sso/exemptions/${beta.admin.id}`,
        beta.admin.headers,
      );
      expect(own.json().code).toBe('sso_lockout');

      // Signed in through the tenant's own connection: in.
      const b = browser(app);
      const login = await b.get(local(connection.loginUrl));
      const params = idp.issue(login.headers.location as string, {
        sub: randomUUID(),
        email: `${randomUUID().slice(0, 8)}@${BETA}`,
        email_verified: true,
      });
      const landed = await b.get(
        `/v1/auth/sso/${beta.tenantId}/${connection.id}/oidc/callback?${new URLSearchParams(params)}`,
      );
      expect(failed(landed.headers.location as string)).toBe(false);
      expect((await b.get('/probe/me')).statusCode).toBe(200);

      // A password sign-in asks too: refused where every tenant of the
      // person requires SSO, else it lands in one that doesn't.
      const password = await app.inject({
        method: 'POST',
        url: '/v1/auth/sign-in',
        payload: { email: viewer.email, password: TEST_PASSWORD },
      });
      expect(password.statusCode).toBe(403);
      expect(password.json().code).toBe('sso_required');
      const both = await member(app, beta.tenantId, ['viewer']);
      await db()
        .insert(memberships)
        .values({ tenantId, userId: both.id, selectedAt: new Date(0) });
      await db()
        .update(memberships)
        .set({ selectedAt: new Date() })
        .where(
          and(
            eq(memberships.userId, both.id),
            eq(memberships.tenantId, beta.tenantId),
          ),
        );
      const landed2 = await signIn(app, both.email);
      const me = await call('GET', '/probe/me', landed2.headers);
      expect(me.statusCode).toBe(200);
      expect(me.json().tenantId).toBe(tenantId);

      expect((await setPolicy(false)).statusCode).toBe(200);
      expect((await call('GET', '/probe/me', viewer.headers)).statusCode).toBe(
        200,
      );
    });

    it('counts an exemption only while the two-factor it needs is on', async () => {
      const asExempted = () => call('GET', '/probe/me', beta.admin.headers);
      expect((await setPolicy(true)).statusCode).toBe(200);
      const withTwoFactor = await signIn(app, beta.admin.email);
      await db()
        .update(sessions)
        .set({ mfa: 'verified' })
        .where(eq(sessions.userId, beta.admin.id));
      enrolled.delete(beta.admin.id);
      try {
        const refused = await asExempted();
        expect(refused.statusCode).toBe(403);
        expect(refused.json().code).toBe('sso_required');
        // A sign-in that passed it stays in, to set up a new phone.
        expect(
          (await call('GET', '/probe/me', withTwoFactor.headers)).statusCode,
        ).toBe(200);
        // Another administrator, in through the connection, sees that.
        const { b } = await ssoAdministrator();
        expect((await b.get('/v1/sso/policy')).json().exemptions).toEqual([
          expect.objectContaining({
            userId: beta.admin.id,
            mfaEnabled: false,
          }),
        ]);
      } finally {
        enrolled.add(beta.admin.id);
      }
      expect((await asExempted()).statusCode).toBe(200);
      const off = await setPolicy(false);
      expect(off.json().exemptions[0].mfaEnabled).toBe(true);
    });

    it('tells what keeps connections open that the rule changed, or an exemption ended', async () => {
      const { headers } = beta.admin;
      const exempted = await member(app, beta.tenantId, ['viewer']);
      enrolled.add(exempted.id);
      const exemption = `/v1/sso/exemptions/${exempted.id}`;
      const emit = vi.spyOn(app.get(EventEmitter2), 'emit');
      for (const response of [
        await call('PUT', exemption, headers, { reason: 'Break-glass' }), // only lets in: not told
        await setPolicy(true),
        await call('DELETE', exemption, headers),
        await setPolicy(false),
      ]) {
        expect(response.statusCode, response.body).toBeLessThan(300);
      }
      const told = emit.mock.calls.filter(
        ([name]) => name === AUTH_EVENTS.policyChanged,
      );
      emit.mockRestore();
      expect(told.map(([, event]) => event as unknown)).toEqual(
        Array(3).fill({ tenantId: beta.tenantId }),
      );
    });

    it('keeps the last connection, and the one the administrator is signed in through', async () => {
      const url = (id: string) => `/v1/sso/connections/${id}`;
      const turnOff = (id: string) =>
        call('PATCH', url(id), beta.admin.headers, { enabled: false });
      expect((await setPolicy(true)).statusCode).toBe(200);

      // The only one that is on: neither off nor deleted.
      for (const refused of [
        await turnOff(connection.id),
        await call('DELETE', url(connection.id), beta.admin.headers),
      ]) {
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json().code).toBe('sso_lockout');
      }
      expect(
        (await call('GET', url(connection.id), beta.admin.headers)).json()
          .enabled,
      ).toBe(true);

      // Five that are on, turned off at the same time: one stays.
      const ids = [connection.id];
      for (const name of ['beta-2', 'beta-3', 'beta-4', 'beta-5']) {
        const created = await call(
          'POST',
          '/v1/sso/connections',
          beta.admin.headers,
          {
            protocol: 'oidc',
            name,
            issuer: idp.issuer,
            clientId: 'beta-app',
            clientSecret: newSecret(),
            enabled: true,
          },
        );
        ids.push(created.json().id);
      }
      const off = await Promise.all(ids.map(turnOff));
      expect(
        off.map((response) => response.statusCode).sort((a, b) => a - b),
      ).toEqual([200, 200, 200, 200, 409]);
      for (const id of ids) {
        await call('PATCH', url(id), beta.admin.headers, { enabled: true });
      }

      // Others are on, but this one is how they are signed in.
      const { b } = await ssoAdministrator();
      const own = await b.send({ method: 'DELETE', url: url(connection.id) });
      expect(own.statusCode, own.body).toBe(409);
      expect(own.json().code).toBe('sso_lockout');
      expect((await setPolicy(false)).statusCode).toBe(200);
    });

    it("keeps the domain of the administrator's address", async () => {
      const { b, userId } = await ssoAdministrator();
      const requireSso = (on: boolean) =>
        b.send({
          method: 'PUT',
          url: '/v1/sso/policy',
          payload: { requireSso: on },
        });
      const domains = async () =>
        (await b.get('/v1/sso/domains')).json<{ items: { id: string }[] }>()
          .items;
      const remove = async () => {
        const [domain] = await domains();
        return b.send({
          method: 'DELETE',
          url: `/v1/sso/domains/${domain!.id}`,
        });
      };
      const verify = () =>
        verifyDomain(app, dns, beta.admin.headers, beta.tenantId, BETA);
      const exemption = `/v1/sso/exemptions/${userId}`;
      const endExemption = () => b.send({ method: 'DELETE', url: exemption });
      const lockedOut = (response: Awaited<ReturnType<typeof remove>>) => {
        expect(response.statusCode, response.body).toBe(409);
        expect(response.json().code).toBe('sso_lockout');
      };

      expect((await requireSso(true)).statusCode).toBe(200);
      lockedOut(await remove());
      expect(await domains()).toHaveLength(1);

      // Exempted, they need no domain; then the exemption is what stays.
      enrolled.add(userId);
      const exempted = await b.send({
        method: 'PUT',
        url: exemption,
        payload: { reason: 'Break-glass' },
      });
      expect(exempted.statusCode, exempted.body).toBe(200);
      expect((await remove()).statusCode).toBe(204);
      lockedOut(await endExemption());

      // With neither, SSO can't be required.
      expect((await requireSso(false)).statusCode).toBe(200);
      expect((await endExemption()).statusCode).toBe(204);
      lockedOut(await requireSso(true));

      // Not required, a verified one is removed.
      await verify();
      expect((await remove()).statusCode).toBe(204);

      // Both at the same time: one is refused.
      await verify();
      const both = await Promise.all([requireSso(true), remove()]);
      expect(both.map((response) => response.statusCode)).toContain(409);
      expect((await requireSso(false)).statusCode).toBe(200);
      if ((await domains()).length === 0) {
        await verify();
      }
    });

    it('stops counting a connection once it is off, and ends the sessions it signed in', async () => {
      const setEnabled = (enabled: boolean) =>
        app
          .get(Tenancy)
          .run(beta.tenantId, () =>
            db()
              .update(ssoConnections)
              .set({ enabled })
              .where(eq(ssoConnections.id, connection.id)),
          );
      const first = await ssoSession();
      expect((await setPolicy(true)).statusCode).toBe(200);
      expect((await first.get('/probe/me')).statusCode).toBe(200);

      // Off, its sessions left in place: they no longer satisfy SSO required.
      await setEnabled(false);
      const stale = await first.get('/probe/me');
      expect(stale.statusCode).toBe(403);
      expect(stale.json().code).toBe('sso_required');

      // Turned off by an administrator (others are on): its sessions end.
      await setEnabled(true);
      const second = await ssoSession();
      // A token client of the same person through the connection (a native
      // app's handoff issues these), and one through a password.
      const [{ userId }] = await app
        .get(Tenancy)
        .run(beta.tenantId, () =>
          db()
            .select({ userId: ssoIdentities.userId })
            .from(ssoIdentities)
            .innerJoin(users, eq(users.id, ssoIdentities.userId))
            .where(eq(ssoIdentities.connectionId, connection.id))
            .orderBy(desc(ssoIdentities.createdAt))
            .limit(1),
        );
      const tokens = app.get(TokenService);
      const issue = (method: string) =>
        tokens.issue(userId!, {
          method,
          claims: tokenClaims([], new Date(), beta.tenantId, { method }),
        });
      const viaSso = await issue(ssoProvider(connection.id));
      const viaLink = await issue('magic-link');
      // An impersonation they run, stored under the member as
      // iam/impersonation stores it: its stop would restore their SSO sign-in.
      const actedAs = await member(app, beta.tenantId, ['viewer']);
      const impersonation = await app.get(SessionService).create(actedAs.id, {
        metadata: {
          method: 'impersonation',
          tenantId: beta.tenantId,
          impersonator: {
            id: userId,
            email: 'someone@beta.test',
            mfa: null,
            authentication: { method: 'sso', provider: connection.id },
            startedAt: new Date().toISOString(),
            endsAt: new Date(Date.now() + 3_600_000).toISOString(),
            tenantId: beta.tenantId,
          } satisfies Impersonation,
        },
      });
      const off = await call(
        'PATCH',
        `/v1/sso/connections/${connection.id}`,
        beta.admin.headers,
        { enabled: false },
      );
      expect(off.statusCode).toBe(200);
      expect((await second.get('/probe/me')).statusCode).toBe(401);
      expect(
        await app
          .get(AuthenticationStorage)
          .sessions.getSession(impersonation.session.id),
      ).toBeUndefined();
      await expect(tokens.refresh(viaSso.refreshToken!)).rejects.toThrow();
      await expect(tokens.refresh(viaLink.refreshToken!)).resolves.toEqual(
        expect.objectContaining({ refreshToken: expect.any(String) }),
      );

      // Deleted: the same, SSO required or not. A session that gets a new id
      // just then (a second factor, another tenant) ends too.
      expect((await setPolicy(false)).statusCode).toBe(200);
      await setEnabled(true);
      const third = await ssoSession();
      const sessions = app.get(SessionService);
      const revoke = sessions.revoke.bind(sessions);
      const revoked = vi
        .spyOn(sessions, 'revoke')
        .mockImplementationOnce(async (id, owner) => {
          const session = await app
            .get(AuthenticationStorage)
            .sessions.getSession(id);
          const rotated = await sessions.rotate(session!);
          third.jar.set('__Host-sid', rotated!.token);
          expect((await third.get('/probe/me')).statusCode).toBe(200);
          return revoke(id, owner);
        });
      expect(
        (
          await call(
            'DELETE',
            `/v1/sso/connections/${connection.id}`,
            beta.admin.headers,
          )
        ).statusCode,
      ).toBe(204);
      revoked.mockRestore();
      expect((await third.get('/probe/me')).statusCode).toBe(401);
    });
  });

  it("judges a break-glass read by the operators' own tenant's rule", async () => {
    const requireSso = async (tenant: string, on: boolean) => {
      await app.get(Tenancy).run(tenant, () =>
        db()
          .insert(ssoPolicies)
          .values({ requireSso: on })
          .onConflictDoUpdate({
            target: ssoPolicies.tenantId,
            set: { requireSso: on },
          }),
      );
      await app.get(PolicyCache).invalidate(tenant);
    };
    const operators = await tenantWithAdmin(app);
    const enterprise = await tenantWithAdmin(app);
    await requireSso(enterprise.tenantId, true);
    const grantId = randomUUID();
    grants.set(grantId, enterprise.tenantId);
    const headers = { ...operators.admin.headers, 'break-glass': grantId };
    // The operator never signs in through that tenant's IdP.
    const read = await call('GET', '/probe/me', headers);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().tenantId).toBe(enterprise.tenantId);
    // Their own tenant's rule is what holds.
    await requireSso(operators.tenantId, true);
    const refused = await call('GET', '/probe/me', headers);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('sso_required');
  });

  describe('finding the connection by address', () => {
    const discover = (email: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/auth/sso/discover',
        payload: { email },
      });

    it("answers a verified domain's login URL, and nothing about accounts", async () => {
      const found = await discover(`someone@${DOMAIN.toUpperCase()}`);
      expect(found.statusCode).toBe(200);
      expect(found.json().loginUrl).toMatch(
        new RegExp(`/v1/auth/sso/${tenantId}/[0-9a-f-]{36}/login$`),
      );
      expect(
        (await discover(`nobody-${randomUUID()}@${DOMAIN}`)).json(),
      ).toEqual(found.json());
      expect((await discover('someone@unknown.test')).json()).toEqual({
        loginUrl: null,
      });
    });

    it('answers as many people behind one address as the login it leads to lets through', async () => {
      const fromOffice = () =>
        app.inject({
          method: 'POST',
          url: '/v1/auth/sso/discover',
          payload: { email: `someone@${DOMAIN}` },
          remoteAddress: '203.0.113.70',
        });
      // The login's 30 a minute (times this file's multiplier); the
      // discovery once refused past a third of it.
      const limit = 30 * Number(process.env.RATE_LIMIT_MULTIPLIER);
      for (let i = 0; i < limit; i++) {
        expect((await fromOffice()).statusCode).toBe(200);
      }
      expect((await fromOffice()).statusCode).toBe(429);
    });
  });
});
