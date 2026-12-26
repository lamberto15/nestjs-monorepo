import { buildOpenApiDocument } from '../../../core/http/openapi.js';
import { SessionService } from '@nestjs/authentication';
import { randomUUID } from 'node:crypto';
import {
  Controller,
  Get,
  Injectable,
  Module,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { and, eq } from 'drizzle-orm';
import {
  accessModules,
  member,
  tenantWithAdmin,
} from '../../../../test/access.js';
import { apiClient, createUser, signIn } from '../../../../test/auth.js';
import { bootModules } from '../../../../test/boot.js';
import { fakeDns, verifyDomain } from '../../../../test/sso.js';
import type { Database } from '../../../core/database/database.js';
import { QueuesModule } from '../../../core/queues/queues.module.js';
import { Tenancy } from '../../../core/tenancy/tenancy.service.js';
import {
  apiClientRoles,
  rolePermissions,
  roles,
} from '../../access/access.tables.js';
import {
  ACCESS_EVENTS,
  type MemberDeactivatedEvent,
} from '../../access/access.events.js';
import { auditLog } from '../../audit/audit.tables.js';
import { memberships, users } from '../../auth/auth.tables.js';
import type { RequestPrincipal } from '../../auth/principal.js';
import { organizationalUnitMemberships } from '../../organization/organization.tables.js';
import { SsoModule } from '../sso.module.js';
import { SSO_TXT_RESOLVER, type TxtResolver } from '../sso.queue.js';
import { scimDeprovisionedUsers, scimUsers } from '../sso.tables.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.APP_ROLE = 'all';
  process.env.DATA_ENCRYPTION_KEYS = btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))),
  );
  process.env.REDIS_PREFIX = `test-scim-${process.pid}-${Date.now()}`;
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
/** What access announced of deactivations (realtime ends the member's sockets on it). */
@Injectable()
class Deactivations {
  readonly seen: MemberDeactivatedEvent[] = [];
  readonly committed: MemberDeactivatedEvent[] = [];

  @OnEvent(ACCESS_EVENTS.memberDeactivated)
  deactivated(event: MemberDeactivatedEvent) {
    this.seen.push(event);
  }

  @OnEvent(ACCESS_EVENTS.memberDeactivationCommitted)
  deactivationCommitted(event: MemberDeactivatedEvent) {
    this.committed.push(event);
  }
}

@Module({ controllers: [ProbeController], providers: [Deactivations] })
class ProbeModule {}

const DOMAIN = 'acme.test';
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
type Headers = Record<string, string>;

/**
 * SCIM 2.0 provisioning (README.md, "SCIM"): the IdP's token is an API
 * client key whose role holds Access.provisionScim; users and groups
 * (units) of its tenant only.
 */
describe('SCIM provisioning (e2e)', () => {
  let app: NestNodeApplication;
  const dns = fakeDns();
  let tenantId: string;
  let admin: { id: string; headers: Headers };
  let scim: Headers;
  const db = () => app.get<Database>(getDrizzleToken());
  const inTenant = <T>(id: string, work: () => Promise<T>) =>
    app.get(Tenancy).run(id, work);

  /** An API client of the tenant whose role holds Access.provisionScim: its headers. */
  const scimToken = async (
    tenant: string,
    options?: { rateLimitPerMinute: number },
  ) => {
    const { client, headers } = await apiClient(app, tenant, options);
    await inTenant(tenant, async () => {
      const [role] = await db()
        .insert(roles)
        .values({ name: `scim-${randomUUID().slice(0, 8)}` })
        .returning();
      await db().insert(rolePermissions).values({
        roleId: role!.id,
        subject: 'Access',
        action: 'provisionScim',
      });
      await db()
        .insert(apiClientRoles)
        .values({ clientId: client.id, roleId: role!.id });
    });
    return headers;
  };

  const send = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    headers: Headers,
    body?: object,
  ) =>
    app.inject({
      method,
      url: `/v1/scim${path}`,
      headers: {
        ...headers,
        ...(body && { 'content-type': 'application/scim+json' }),
      },
      ...(body && { payload: JSON.stringify(body) }),
    });

  const newUser = (overrides: Record<string, unknown> = {}) => {
    const email = `${randomUUID().slice(0, 8)}@${DOMAIN}`;
    return {
      schemas: [USER],
      userName: email,
      externalId: randomUUID(),
      name: { givenName: 'Ada', familyName: 'Lovelace' },
      emails: [{ value: email, primary: true, type: 'work' }],
      active: true,
      ...overrides,
    };
  };
  const provision = async (overrides: Record<string, unknown> = {}) => {
    const created = await send('POST', '/Users', scim, newUser(overrides));
    expect(created.statusCode, created.body).toBe(201);
    return created.json<{
      id: string;
      userName: string;
      meta: { location: string };
    }>();
  };

  const newGroup = async (...members: string[]) => {
    const created = await send('POST', '/Groups', scim, {
      schemas: [GROUP],
      displayName: `Group ${randomUUID().slice(0, 8)}`,
      externalId: randomUUID(),
      members: members.map((value) => ({ value })),
    });
    expect(created.statusCode, created.body).toBe(201);
    return created.json<{ id: string }>();
  };
  const groupMembers = async (id: string) =>
    (await send('GET', `/Groups/${id}`, scim))
      .json<{ members: { value: string }[] }>()
      .members.map((m) => m.value)
      .sort();
  /** PATCHes the group: its members then, by id. */
  const patchGroup = async (id: string, ...Operations: object[]) => {
    const patched = await send('PATCH', `/Groups/${id}`, scim, {
      schemas: [PATCH],
      Operations,
    });
    expect(patched.statusCode, patched.body).toBe(200);
    return groupMembers(id);
  };
  const unitMemberships = (unitId: string) =>
    inTenant(tenantId, () =>
      db()
        .select()
        .from(organizationalUnitMemberships)
        .where(eq(organizationalUnitMemberships.unitId, unitId)),
    );

  const account = async (id: string) =>
    (await db().select().from(users).where(eq(users.id, id)))[0];
  const membership = async (id: string) =>
    (
      await db()
        .select()
        .from(memberships)
        .where(
          and(eq(memberships.userId, id), eq(memberships.tenantId, tenantId)),
        )
    )[0];
  const audited = (action: string, targetId: string) =>
    inTenant(tenantId, () =>
      db()
        .select()
        .from(auditLog)
        .where(
          and(eq(auditLog.action, action), eq(auditLog.targetId, targetId)),
        ),
    );

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      QueuesModule,
      SsoModule,
      ProbeModule,
    );
    app.get<TxtResolver>(SSO_TXT_RESOLVER).resolveTxt = (name) =>
      dns.resolver.resolveTxt(name);
    ({ tenantId, admin } = await tenantWithAdmin(app));
    await verifyDomain(app, dns, admin.headers, tenantId, DOMAIN);
    scim = await scimToken(tenantId);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('documents what each SCIM route answers', () => {
    const bare = Object.entries(buildOpenApiDocument(app).paths)
      .filter(([path]) => path.includes('/scim/'))
      .flatMap(([path, item]) =>
        Object.entries(
          item as Record<
            string,
            { responses: Record<string, { content?: unknown }> }
          >,
        ).flatMap(([method, { responses }]) =>
          Object.entries(responses)
            .filter(([code, r]) => /^20[01]$/.test(code) && !r.content)
            .map(([code]) => `${method} ${path} ${code}`),
        ),
      );
    expect(bare).toEqual([]);
  });

  it('needs a key whose client holds Access.provisionScim, and answers SCIM errors', async () => {
    const anonymous = await send('GET', '/Users', {});
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers['content-type']).toContain(
      'application/scim+json',
    );
    expect(anonymous.json().schemas).toEqual([ERROR]);
    const plain = await apiClient(app, tenantId);
    expect((await send('GET', '/Users', plain.headers)).statusCode).toBe(403);
    // A user's token is no SCIM token, whatever they may do.
    expect((await send('GET', '/Users', admin.headers)).statusCode).toBe(401);
    const config = await send('GET', '/ServiceProviderConfig', scim);
    expect(config.statusCode).toBe(200);
    expect(config.json().patch.supported).toBe(true);
  });

  it("allows 6000 requests a minute to a route, or the client's own limit", async () => {
    const limits = async (headers: Headers) => {
      const response = await send('GET', '/Users', headers);
      expect(response.statusCode).toBe(200);
      return [
        response.headers['x-ratelimit-limit'],
        response.headers['x-ratelimit-limit-user'],
      ].map(Number);
    };
    expect(await limits(scim)).toEqual([6000, 6000]);
    expect(
      await limits(await scimToken(tenantId, { rateLimitPerMinute: 50 })),
    ).toEqual([6000, 50]);
  });

  it('provisions a user of a verified domain, found as IdPs look, once', async () => {
    const input = newUser();
    const created = await send('POST', '/Users', scim, input);
    expect(created.statusCode).toBe(201);
    const user = created.json();
    expect(created.headers.location).toBe(user.meta.location);
    expect(user).toMatchObject({
      userName: input.userName,
      externalId: input.externalId,
      active: true,
    });
    expect((await membership(user.id))?.active).toBe(true);
    expect(await audited('scim.user-provisioned', user.id)).toHaveLength(1);
    const found = await send(
      'GET',
      `/Users?filter=${encodeURIComponent(`userName eq "${input.userName.toUpperCase()}"`)}`,
      scim,
    );
    expect(found.json()).toMatchObject({
      totalResults: 1,
      Resources: [{ id: user.id }],
    });
    const again = await send('POST', '/Users', scim, input);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      scimType: 'uniqueness',
      status: '409',
    });
  });

  it('refuses an address of an unverified domain, and an unsupported filter', async () => {
    const refused = await send(
      'POST',
      '/Users',
      scim,
      newUser({ userName: 'x@elsewhere.test', emails: [] }),
    );
    expect(refused.statusCode).toBe(400);
    expect(refused.json().scimType).toBe('invalidValue');
    const filter = await send(
      'GET',
      `/Users?filter=${encodeURIComponent('userName co "a"')}`,
      scim,
    );
    expect(filter.statusCode).toBe(400);
    expect(filter.json().scimType).toBe('invalidFilter');
  });

  it('updates a user (PUT, PATCH) without changing the account’s name', async () => {
    const input = newUser();
    const user = await provision(input);
    const replaced = await send('PUT', `/Users/${user.id}`, scim, {
      ...input,
      displayName: 'Ada L.',
      title: 'Engineer',
    });
    expect(replaced.json()).toMatchObject({
      displayName: 'Ada L.',
      title: 'Engineer',
    });
    const patched = await send('PATCH', `/Users/${user.id}`, scim, {
      schemas: [PATCH],
      Operations: [{ op: 'replace', path: 'name.givenName', value: 'Augusta' }],
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().name.givenName).toBe('Augusta');
    expect((await account(user.id))?.name).toBe('Ada Lovelace');
  });

  it('never keeps nor answers the password a directory sends (Okta always does)', async () => {
    const password = 'S3cret-of-the-directory';
    const input = newUser({ password });
    const created = await send('POST', '/Users', scim, input);
    expect(created.statusCode, created.body).toBe(201);
    const { id } = created.json<{ id: string }>();
    const answers = [
      created,
      await send('PUT', `/Users/${id}`, scim, { ...input, Password: password }),
      await send('PATCH', `/Users/${id}`, scim, {
        schemas: [PATCH],
        Operations: [
          { op: 'replace', path: 'password', value: password },
          { op: 'replace', value: { password, title: 'Engineer' } },
        ],
      }),
      await send('GET', `/Users/${id}`, scim),
      await send('GET', '/Users', scim),
    ];
    for (const { statusCode, body } of answers) {
      expect(statusCode, body).toBeLessThan(300);
      expect(body).not.toContain(password);
    }
    const [row] = await inTenant(tenantId, () =>
      db().select().from(scimUsers).where(eq(scimUsers.userId, id)),
    );
    expect(row!.attributes).toMatchObject({ title: 'Engineer' });
    expect(JSON.stringify(row)).not.toContain(password);

    // Nor one that an instance of an earlier release wrote meanwhile.
    await inTenant(tenantId, () =>
      db()
        .update(scimUsers)
        .set({ attributes: { ...row!.attributes, password } })
        .where(eq(scimUsers.userId, id)),
    );
    const read = await send('GET', `/Users/${id}`, scim);
    expect(read.json()).toMatchObject({ title: 'Engineer' });
    expect(read.body).not.toContain(password);
  });

  it('refuses a new userName outside the verified domains, by PUT and PATCH alike', async () => {
    const input = newUser();
    const user = await provision(input);
    const put = await send('PUT', `/Users/${user.id}`, scim, {
      ...input,
      userName: 'ada@elsewhere.test',
    });
    const patch = await send('PATCH', `/Users/${user.id}`, scim, {
      schemas: [PATCH],
      Operations: [
        { op: 'replace', path: 'userName', value: 'ada@elsewhere.test' },
      ],
    });
    for (const refused of [put, patch]) {
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json().scimType).toBe('invalidValue');
    }
    expect((await send('GET', `/Users/${user.id}`, scim)).json().userName).toBe(
      input.userName,
    );
  });

  it('deprovisions the last membership: the account off (kept), its session ended, POST brings it back', async () => {
    // A member with a password, signed in, then taken over by the IdP.
    const email = `${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const created = await createUser(app, { tenantId, email });
    const session = await signIn(app, email, created.password);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/probe/me',
          headers: session.headers,
        })
      ).statusCode,
    ).toBe(200);
    const user = await provision({
      userName: email,
      emails: [{ value: email, primary: true }],
    });
    expect(user.id).toBe(created.user.id);

    // Azure sends its booleans as strings.
    const off = await send('PATCH', `/Users/${user.id}`, scim, {
      schemas: [PATCH],
      Operations: [{ op: 'Replace', path: 'active', value: 'False' }],
    });
    expect(off.json().active).toBe(false);
    expect((await membership(user.id))?.active).toBe(false);
    expect((await account(user.id))?.active).toBe(false);
    // Ended, not only refused: the store announces it, so live sockets close.
    expect(
      await app.get(SessionService, { strict: false }).list(user.id),
    ).toEqual([]);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/probe/me',
          headers: session.headers,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/sign-in',
          payload: { email, password: created.password },
        })
      ).statusCode,
    ).toBe(401);

    // RFC 7644 §3.6: 204, then 404. Deactivated, never deleted.
    expect((await send('DELETE', `/Users/${user.id}`, scim)).statusCode).toBe(
      204,
    );
    expect((await send('GET', `/Users/${user.id}`, scim)).statusCode).toBe(404);
    expect(await account(user.id)).toMatchObject({
      email,
      active: false,
      passwordHash: created.user.passwordHash,
    });
    expect(
      await db()
        .select()
        .from(scimDeprovisionedUsers)
        .where(eq(scimDeprovisionedUsers.userId, user.id)),
    ).toHaveLength(1);
    expect(
      (await audited('scim.account-deactivated', user.id)).length,
    ).toBeGreaterThan(0);

    // Provisioned again: the same account, and its password works again.
    const again = await provision({
      userName: email,
      emails: [{ value: email, primary: true }],
    });
    expect(again.id).toBe(user.id);
    expect((await account(user.id))?.active).toBe(true);
    await signIn(app, email, created.password);
  });

  it('keeps the account active while another tenant’s membership is', async () => {
    const user = await provision();
    const other = await tenantWithAdmin(app);
    await db()
      .insert(memberships)
      .values({ tenantId: other.tenantId, userId: user.id });
    expect((await send('DELETE', `/Users/${user.id}`, scim)).statusCode).toBe(
      204,
    );
    expect((await account(user.id))?.active).toBe(true);
    expect(await audited('scim.account-deactivated', user.id)).toHaveLength(0);
  });

  it('manages groups as units, with provisioned users only', async () => {
    const alice = await provision();
    const bob = await provision();
    const outsider = await member(app, tenantId, ['viewer']);
    const created = await send('POST', '/Groups', scim, {
      schemas: [GROUP],
      displayName: 'Engineering',
      externalId: randomUUID(),
      members: [{ value: alice.id }],
    });
    expect(created.statusCode, created.body).toBe(201);
    const group = created.json();
    expect(group.members.map((m: { value: string }) => m.value)).toEqual([
      alice.id,
    ]);
    const patched = await send('PATCH', `/Groups/${group.id}`, scim, {
      schemas: [PATCH],
      Operations: [
        { op: 'add', path: 'members', value: [{ value: bob.id }] },
        { op: 'remove', path: `members[value eq "${alice.id}"]` },
        { op: 'replace', path: 'displayName', value: 'Platform' },
      ],
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json()).toMatchObject({
      displayName: 'Platform',
      members: [{ value: bob.id }],
    });
    // Alice's membership ended, kept as history.
    const history = await inTenant(tenantId, () =>
      db()
        .select()
        .from(organizationalUnitMemberships)
        .where(eq(organizationalUnitMemberships.unitId, group.id)),
    );
    expect(
      history.find((row) => row.userId === alice.id)?.validTo,
    ).toBeInstanceOf(Date);
    const refused = await send('PATCH', `/Groups/${group.id}`, scim, {
      schemas: [PATCH],
      Operations: [
        { op: 'add', path: 'members', value: [{ value: outsider.id }] },
      ],
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().scimType).toBe('invalidValue');
    const found = await send(
      'GET',
      `/Groups?filter=${encodeURIComponent('displayName eq "platform"')}&excludedAttributes=members`,
      scim,
    );
    expect(found.json()).toMatchObject({
      totalResults: 1,
      Resources: [{ id: group.id }],
    });
    expect(found.json().Resources[0].members).toBeUndefined();
    // As Microsoft Entra ID asks for one: its members left out.
    const bare = await send(
      'GET',
      `/Groups/${group.id}?excludedAttributes=members`,
      scim,
    );
    expect(bare.json()).toMatchObject({
      id: group.id,
      displayName: 'Platform',
    });
    expect(bare.json().members).toBeUndefined();
    expect((await send('DELETE', `/Groups/${group.id}`, scim)).statusCode).toBe(
      204,
    );
    expect((await send('GET', `/Groups/${group.id}`, scim)).statusCode).toBe(
      404,
    );
  });

  it('applies the group messages Microsoft Entra ID sends, its removals of members included', async () => {
    const people = [await provision(), await provision(), await provision()];
    const [ada, bob, cyd] = people.map(({ id }) => id) as [
      string,
      string,
      string,
    ];
    // As its page on SCIM endpoints shows them: `op` capitalised, a null `$ref`.
    const created = await send('POST', '/Groups', scim, {
      schemas: [
        GROUP,
        'http://schemas.microsoft.com/2006/11/ResourceManagement/ADSCIM/2.0/Group',
      ],
      externalId: randomUUID(),
      displayName: `Entra ${randomUUID().slice(0, 8)}`,
      meta: { resourceType: 'Group' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { id } = created.json<{ id: string }>();
    const change = (op: string, ...ids: string[]) =>
      patchGroup(id, {
        op,
        path: 'members',
        value: ids.map((value) => ({ $ref: null, value })),
      });
    expect(await change('Add', ada, bob, cyd)).toEqual([ada, bob, cyd].sort());
    expect(await change('Remove', ada)).toEqual([bob, cyd].sort());
    // With its "SCIM compliant" flag on (aadOptscim062020).
    expect(
      await patchGroup(id, {
        op: 'remove',
        path: `members[value eq "${bob}"]`,
      }),
    ).toEqual([cyd]);
    expect(
      await patchGroup(id, {
        op: 'Replace',
        path: 'displayName',
        value: `Renamed ${randomUUID().slice(0, 8)}`,
      }),
    ).toEqual([cyd]);
    expect(await change('Replace', ada)).toEqual([ada]);
    // Those removed have their membership ended, kept as history.
    const history = await unitMemberships(id);
    expect(history).toHaveLength(4);
    expect(
      history.filter((row) => row.validTo === null).map((row) => row.userId),
    ).toEqual([ada]);
  });

  it('reads null members as none (RFC 7643 §2.5)', async () => {
    const { id: userId } = await provision();
    const { id } = await newGroup(userId);
    expect(
      await patchGroup(id, { op: 'add', value: { members: null } }),
    ).toEqual([userId]);
    expect(
      await patchGroup(id, { op: 'replace', value: { members: null } }),
    ).toEqual([]);
  });

  it('ends the group memberships of a user the directory deletes, who can be added again', async () => {
    const [gone, other] = [await provision(), await provision()];
    const group = await newGroup(gone.id);
    expect((await send('DELETE', `/Users/${gone.id}`, scim)).statusCode).toBe(
      204,
    );
    expect(await unitMemberships(group.id)).toEqual([
      expect.objectContaining({ userId: gone.id, validTo: expect.any(Date) }),
    ]);
    // The group still changes, without them.
    const add = (id: string) =>
      patchGroup(group.id, {
        op: 'add',
        path: 'members',
        value: [{ value: id }],
      });
    expect(await add(other.id)).toEqual([other.id]);

    // Provisioned again: in no group until the directory adds them.
    const back = await provision({
      userName: gone.userName,
      emails: [{ value: gone.userName, primary: true }],
    });
    expect(back.id).toBe(gone.id);
    expect(await groupMembers(group.id)).toEqual([other.id]);
    expect(await add(gone.id)).toEqual([gone.id, other.id].sort());
    // The first membership stays as history, beside the new one.
    const theirs = (await unitMemberships(group.id)).filter(
      (row) => row.userId === gone.id,
    );
    expect(theirs).toHaveLength(2);
    expect(theirs.filter((row) => row.validTo === null)).toHaveLength(1);
  });

  it('drops a membership ended in the moment it began', async () => {
    const user = await provision();
    const [changed, untouched] = [
      await newGroup(user.id),
      await newGroup(user.id),
    ];
    // Begun this very millisecond, or later by the clock of another server.
    await inTenant(tenantId, () =>
      db()
        .update(organizationalUnitMemberships)
        .set({ validFrom: new Date(Date.now() + 60_000) })
        .where(eq(organizationalUnitMemberships.userId, user.id)),
    );
    expect(
      await patchGroup(changed.id, { op: 'remove', path: 'members' }),
    ).toEqual([]);
    expect((await send('DELETE', `/Users/${user.id}`, scim)).statusCode).toBe(
      204,
    );
    for (const { id } of [changed, untouched]) {
      expect(await unitMemberships(id)).toEqual([]);
    }
  });

  it('lets go of a deleted user an earlier version left in a group: at its next change, or theirs', async () => {
    const [gone, other] = [await provision(), await provision()];
    const [changed, untouched] = [
      await newGroup(gone.id),
      await newGroup(gone.id),
    ];
    // What a deletion did before: no longer the directory's, still a member.
    await inTenant(tenantId, () =>
      db().delete(scimUsers).where(eq(scimUsers.userId, gone.id)),
    );
    expect(await groupMembers(changed.id)).toEqual([]);
    expect(
      await patchGroup(changed.id, {
        op: 'add',
        path: 'members',
        value: [{ value: other.id }],
      }),
    ).toEqual([other.id]);
    await provision({
      userName: gone.userName,
      emails: [{ value: gone.userName, primary: true }],
    });
    expect(await groupMembers(untouched.id)).toEqual([]);
    for (const { id } of [changed, untouched]) {
      const left = (await unitMemberships(id)).find(
        (row) => row.userId === gone.id,
      );
      expect(left?.validTo).toBeInstanceOf(Date);
    }
  });

  it('applies PATCHes sent at once one after the other, never from a stale copy', async () => {
    const people = await Promise.all([provision(), provision(), provision()]);
    const created = await send('POST', '/Groups', scim, {
      schemas: [GROUP],
      displayName: `Parallel ${randomUUID().slice(0, 6)}`,
      members: [],
    });
    const group = created.json<{ id: string }>();
    // IdPs push each member change as its own PATCH, at the same time.
    const adds = await Promise.all(
      people.map(({ id }) =>
        send('PATCH', `/Groups/${group.id}`, scim, {
          schemas: [PATCH],
          Operations: [{ op: 'add', path: 'members', value: [{ value: id }] }],
        }),
      ),
    );
    expect(adds.map((add) => add.statusCode)).toEqual([200, 200, 200]);
    const members = (await send('GET', `/Groups/${group.id}`, scim))
      .json<{ members: { value: string }[] }>()
      .members.map((m) => m.value)
      .sort();
    expect(members).toEqual(people.map(({ id }) => id).sort());

    // A rename racing a deactivation can't turn the member back on.
    const user = await provision();
    await Promise.all([
      send('PATCH', `/Users/${user.id}`, scim, {
        schemas: [PATCH],
        Operations: [{ op: 'replace', path: 'active', value: false }],
      }),
      send('PATCH', `/Users/${user.id}`, scim, {
        schemas: [PATCH],
        Operations: [
          { op: 'replace', path: 'name.givenName', value: 'Renamed' },
        ],
      }),
    ]);
    expect((await membership(user.id))?.active).toBe(false);
  });

  it('announces a deprovisioned membership, its actor the IdP’s client', async () => {
    const user = await provision();
    expect((await send('DELETE', `/Users/${user.id}`, scim)).statusCode).toBe(
      204,
    );
    const deactivations = app.get(Deactivations);
    for (const events of [deactivations.seen, deactivations.committed]) {
      const event = events.filter((seen) => seen.userId === user.id);
      expect(event).toEqual([
        expect.objectContaining({
          tenantId,
          actor: expect.objectContaining({ kind: 'client' }),
        }),
      ]);
    }
  });

  it('reactivates a deprovisioned account when an administrator turns its membership on', async () => {
    const user = await provision();
    expect((await send('DELETE', `/Users/${user.id}`, scim)).statusCode).toBe(
      204,
    );
    expect((await account(user.id))?.active).toBe(false);
    const on = await app.inject({
      method: 'PATCH',
      url: `/v1/access/users/${user.id}`,
      headers: admin.headers,
      payload: { active: true },
    });
    expect(on.statusCode, on.body).toBe(204);
    expect((await membership(user.id))?.active).toBe(true);
    expect((await account(user.id))?.active).toBe(true);
    expect(
      await db()
        .select()
        .from(scimDeprovisionedUsers)
        .where(eq(scimDeprovisionedUsers.userId, user.id)),
    ).toHaveLength(0);
    expect(await audited('user.account-reactivated', user.id)).toHaveLength(1);
  });

  it('shows what SCIM manages, and refuses an administrator’s change of its units', async () => {
    const provisioned = await provision();
    const outsider = await member(app, tenantId, ['viewer']);
    const shown = async (id: string) =>
      (
        await app.inject({
          method: 'GET',
          url: `/v1/access/users/${id}`,
          headers: admin.headers,
        })
      ).json().managedByScim;
    expect(await shown(provisioned.id)).toBe(true);
    expect(await shown(outsider.id)).toBe(false);

    const group = (
      await send('POST', '/Groups', scim, {
        schemas: [GROUP],
        displayName: `Team ${randomUUID().slice(0, 8)}`,
        members: [{ value: provisioned.id }],
      })
    ).json();
    const units = (
      await app.inject({
        method: 'GET',
        url: '/v1/access/organizational-units',
        headers: admin.headers,
      })
    ).json().items as { id: string; managedByScim: boolean }[];
    expect(units.find((unit) => unit.id === group.id)?.managedByScim).toBe(
      true,
    );
    const refused = (
      method: 'PATCH' | 'DELETE' | 'POST',
      url: string,
      payload?: object,
    ) =>
      app
        .inject({
          method,
          url: `/v1/access/organizational-units/${group.id}${url}`,
          headers: admin.headers,
          ...(payload && { payload }),
        })
        .then((response) => [response.statusCode, response.json().code]);
    const managed = [409, 'unit_managed_by_scim'];
    expect(await refused('PATCH', '', { name: 'Renamed' })).toEqual(managed);
    expect(await refused('DELETE', '')).toEqual(managed);
    expect(await refused('POST', '/members', { userId: outsider.id })).toEqual(
      managed,
    );
    expect(
      await refused('PATCH', `/members/${provisioned.id}`, { role: 'lead' }),
    ).toEqual(managed);
    expect(await refused('DELETE', `/members/${provisioned.id}`)).toEqual(
      managed,
    );
  });

  it('keeps tenants apart', async () => {
    const user = await provision();
    const group = (
      await send('POST', '/Groups', scim, {
        schemas: [GROUP],
        displayName: 'Ours',
      })
    ).json();
    const other = await tenantWithAdmin(app);
    const theirs = await scimToken(other.tenantId);
    expect((await send('GET', `/Users/${user.id}`, theirs)).statusCode).toBe(
      404,
    );
    expect((await send('GET', `/Groups/${group.id}`, theirs)).statusCode).toBe(
      404,
    );
    expect(
      (
        await send('PUT', `/Users/${user.id}`, theirs, {
          schemas: [USER],
          userName: user.userName,
          active: false,
        })
      ).statusCode,
    ).toBe(404);
    expect((await send('DELETE', `/Users/${user.id}`, theirs)).statusCode).toBe(
      404,
    );
    expect(
      (await send('DELETE', `/Groups/${group.id}`, theirs)).statusCode,
    ).toBe(404);
    expect((await send('GET', '/Users', theirs)).json().totalResults).toBe(0);
    // Their tenant didn't verify acme.test.
    expect((await send('POST', '/Users', theirs, newUser())).statusCode).toBe(
      400,
    );
    expect((await send('GET', `/Users/${user.id}`, scim)).json().active).toBe(
      true,
    );
  });
});
