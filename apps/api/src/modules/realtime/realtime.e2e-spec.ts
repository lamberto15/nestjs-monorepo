import type { AddressInfo } from 'node:net';
import { type ExecutionContext, Injectable, Module } from '@nestjs/common';
import {
  AuthenticationProvider,
  AuthenticationRegistry,
  type AuthenticationResult,
  MfaService,
} from '@nestjs/authentication';
import { ConfigModule } from '@nestjs/config';
import { getDrizzleToken } from '@nestjs/drizzle';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  accessTokenFor,
  apiClient,
  cookieOf,
  signedInUser,
  signIn,
} from '../../../test/auth.js';
import {
  accessModules,
  member,
  roleIds,
  tenantWithAdmin,
} from '../../../test/access.js';
import type { Database } from '../../core/database/database.js';
import { HttpConventionsModule } from '../../core/http/http-conventions.module.js';
import { createHttpAdapter, setupHttp } from '../../core/http/http-setup.js';
import { MaintenanceSource } from '../../core/http/maintenance.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { ACCESS_EVENTS } from '../../iam/access/access.events.js';
import { ApiKeyAuth } from '../../iam/auth/api-key-auth.provider.js';
import { authenticationOf } from '../../iam/auth/authentication-method.js';
import { authConfig } from '../../iam/auth/auth.config.js';
import {
  AUTH_EVENTS,
  type PolicyChangedEvent,
} from '../../iam/auth/auth.events.js';
import { AuthPolicySource } from '../../iam/auth/auth-policy.js';
import { sessions, users } from '../../iam/auth/auth.tables.js';
import { DelegatedPrincipals } from '../../iam/auth/delegated-principal.js';
import type { Impersonation } from '../../iam/auth/impersonation.js';
import {
  delegatedPrincipal,
  type RequestPrincipal,
  type UserPrincipal,
} from '../../iam/auth/principal.js';
import {
  SignInGate,
  type SignInGateProvider,
  type SigningIn,
} from '../../iam/auth/sign-in-gate.js';
import { UsersRepository } from '../../iam/auth/users.repository.js';
import { ImpersonationModule } from '../../iam/impersonation/impersonation.module.js';
// socket.io-client is a devDependency of apps/api (package.json).
import { io, type Socket } from 'socket.io-client';
import { setupRealtime } from './realtime.adapter.js';
import { defineRealtimeEvent } from './realtime.events.js';
import { REALTIME_DISCONNECT_EVENTS } from './realtime.listeners.js';
import { RealtimeModule } from './realtime.module.js';
import { Realtime } from './realtime.service.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.IMPERSONATION = 'on';
  process.env.CORS_ORIGINS = 'https://admin.example.com';
  process.env.REDIS_PREFIX = `test-realtime-${process.pid}-${Date.now()}`;
});

const thumbnailReady = defineRealtimeEvent(
  'thumbnail.ready',
  z.object({ fileKey: z.string() }),
);

interface StubDelegatedToken {
  subject: string;
  tenantId: string;
  exp: number;
  revokeAfterHandshake?: boolean;
  calls: number;
}

/** A test delegated auth provider (`kiosk:<token>`) to prove expiry and post-join re-check. */
@Injectable()
@DelegatedPrincipals({ type: 'kiosk', anyone: true })
class StubDelegatedAuth extends AuthenticationProvider<RequestPrincipal> {
  readonly tokens = new Map<string, StubDelegatedToken>();

  constructor(registry: AuthenticationRegistry) {
    super();
    registry.registerProvider(this, { order: 10 });
  }

  authenticate(
    context: ExecutionContext,
  ): Promise<AuthenticationResult<RequestPrincipal> | null> {
    const httpHeaders = context.switchToHttp().getRequest<{
      headers?: Record<string, string | string[] | undefined>;
    }>()?.headers;
    const wsHeaders = context.switchToWs().getClient<{
      handshake?: { headers?: Record<string, string | string[] | undefined> };
    }>()?.handshake?.headers;
    const raw = httpHeaders?.authorization ?? wsHeaders?.authorization;
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (!header?.startsWith('Bearer kiosk_')) return Promise.resolve(null);
    const entry = this.tokens.get(header.slice('Bearer '.length));
    if (!entry) return Promise.resolve(null);
    entry.calls += 1;
    if (entry.revokeAfterHandshake && entry.calls > 1) {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      user: delegatedPrincipal('kiosk', {
        subject: entry.subject,
        name: entry.subject,
        tenantId: entry.tenantId,
        clientId: 'client-test',
      }),
      session: { exp: entry.exp },
    });
  }
}

@Module({
  providers: [StubDelegatedAuth],
  exports: [StubDelegatedAuth],
})
class StubDelegatedModule {}

/**
 * The tenants that require two-factor, or SSO, of their members, and the people
 * whose unit requires two-factor: iam/auth-policy's and iam/sso's answers.
 */
const requires = {
  mfa: new Set<string | null>(),
  sso: new Set<string | null>(),
};

@Injectable()
@AuthPolicySource()
class StubPolicies implements AuthPolicySource {
  requireMfa({ id, tenantId }: UserPrincipal) {
    return Promise.resolve(requires.mfa.has(tenantId) || requires.mfa.has(id));
  }
}

@Injectable()
@SignInGate()
class StubGate implements SignInGateProvider {
  constructor(private readonly users: UsersRepository) {}

  signInTenant({ id }: SigningIn) {
    return this.users.defaultTenant(id);
  }

  assertSignInTenant() {
    return Promise.resolve();
  }

  admits(principal: RequestPrincipal, session: unknown) {
    return Promise.resolve(
      !requires.sso.has(principal.tenantId) ||
        authenticationOf(session)?.method !== 'password',
    );
  }
}

/** Whether the deployment is in maintenance: modules/mode's answer. */
let maintenance = false;

@Injectable()
@MaintenanceSource()
class StubMaintenance implements MaintenanceSource {
  inMaintenance() {
    return Promise.resolve(maintenance);
  }
}

@Module({ providers: [StubPolicies, StubGate, StubMaintenance] })
class StubRulesModule {}

/** The server bound to a random port, with the socket.io adapter main.ts sets. */
async function boot() {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ ignoreEnvFile: true }),
      HttpConventionsModule,
      ...accessModules(),
      ImpersonationModule,
      StubDelegatedModule,
      StubRulesModule,
      RealtimeModule,
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestNodeApplication>(
    createHttpAdapter(),
    { logger: false },
  );
  setupHttp(app);
  setupRealtime(app);
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { app, url: `http://127.0.0.1:${port}/realtime` };
}

/** The arguments of the socket's next `name` event. */
const once = (socket: Socket, name: string) =>
  new Promise<unknown[]>((resolve) => {
    socket.once(name, (...args: unknown[]) => resolve(args));
  });

describe('realtime', () => {
  let app: NestNodeApplication;
  let url: string;
  /** Another instance, on the same Redis and database. */
  let second: Awaited<ReturnType<typeof boot>>;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    ({ app, url } = await boot());
    second = await boot();
  });

  afterEach(() => {
    for (const socket of sockets.splice(0)) {
      socket.disconnect();
    }
  });

  afterAll(async () => {
    await second.app.close();
    await app.close();
  });

  /** Connects and waits for the answer: the socket, or the handshake's error. */
  async function connect(options: Parameters<typeof io>[1], to = url) {
    const socket = io(to, {
      transports: ['websocket'],
      reconnection: false,
      ...options,
    });
    sockets.push(socket);
    const [outcome] = await Promise.race([
      once(socket, 'connect').then(() => ['connected'] as const),
      once(socket, 'connect_error') as Promise<[Error & { data?: unknown }]>,
    ]);
    return { socket, error: outcome === 'connected' ? undefined : outcome };
  }

  const whoami = (socket: Socket) =>
    socket.emitWithAck('whoami') as Promise<{
      kind: string;
      id: string;
      tenantId: string | null;
      rooms: string[];
    }>;

  /** The next `name` event the socket hears, or null after a short wait. */
  const heard = (socket: Socket, name: string, ms = 1500) =>
    Promise.race([
      once(socket, name).then(([data]) => data as unknown),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
    ]);

  it('refuses a connection without credentials at the handshake', async () => {
    const { error } = await connect({});
    expect(error?.message).toBe('unauthorized');
  });

  it("takes a browser's cookie from the app's own pages and CORS_ORIGINS, not from another website's", async () => {
    const { headers } = await signedInUser(app);
    const from = (origin: string) =>
      connect({ extraHeaders: { ...headers, origin } });
    expect((await from(new URL(url).origin)).error).toBeUndefined();
    expect((await from('https://admin.example.com')).error).toBeUndefined();
    const { error } = await from('https://elsewhere.example.com');
    expect(error?.message).toBe('unauthorized');
  });

  type Person = Awaited<ReturnType<typeof signedInUser>>;

  it.each<[string, (person: Person) => unknown]>([
    ['two-factor', ({ tenantId }) => requires.mfa.add(tenantId)],
    ['an SSO sign-in', ({ tenantId }) => requires.sso.add(tenantId)],
    [
      'onboarding',
      ({ user }) =>
        app
          .get<Database>(getDrizzleToken())
          .update(users)
          .set({ onboardingPassword: true })
          .where(eq(users.id, user.id)),
    ],
  ])(
    'refuses at the handshake a user whose requests are refused until %s, never an API client',
    async (_first, require) => {
      const person = await signedInUser(app);
      const { key } = await apiClient(app, person.tenantId);
      await require(person);
      const { error } = await connect({ extraHeaders: person.headers });
      expect(error?.message).toBe('unauthorized');
      expect((await connect({ auth: { token: key } })).error).toBeUndefined();
    },
  );

  it('refuses a connection in maintenance, and lets the client in when it tries again after', async () => {
    const { headers } = await signedInUser(app);
    maintenance = true;
    const { socket, error } = await connect({
      extraHeaders: headers,
      reconnection: true,
      reconnectionDelay: 50,
    });
    // The transport's: a refusal of the gateway's own is final for the client.
    expect(error?.message).toBe('websocket error');
    maintenance = false;
    await once(socket, 'connect');
    expect(await whoami(socket)).toMatchObject({ kind: 'user' });
  });

  it("lets a browser in with its session cookie, in its tenant's and its own rooms", async () => {
    const { user, tenantId, headers } = await signedInUser(app);
    const { socket, error } = await connect({ extraHeaders: headers });
    expect(error).toBeUndefined();
    const me = await whoami(socket);
    expect(me).toMatchObject({ kind: 'user', id: user.id, tenantId });
    expect(me.rooms).toEqual(
      expect.arrayContaining([
        `tenant:${tenantId}`,
        `tenant:${tenantId}:principal:user:${user.id}`,
        `principal:user:${user.id}`,
        expect.stringMatching(/^session:/),
      ]),
    );
  });

  it("lets a token client in with its access token, in its family's room", async () => {
    const { user, tenantId } = await signedInUser(app);
    const token = await accessTokenFor(app, user.id, tenantId);
    const { socket, error } = await connect({
      auth: { token: token.accessToken },
    });
    expect(error).toBeUndefined();
    expect((await whoami(socket)).rooms).toEqual(
      expect.arrayContaining([expect.stringMatching(/^token:/)]),
    );
  });

  it("lets an API client in with its key, in its key's room", async () => {
    const { tenantId } = await signedInUser(app);
    const { client, key } = await apiClient(app, tenantId);
    const { socket, error } = await connect({ auth: { token: key } });
    expect(error).toBeUndefined();
    const me = await whoami(socket);
    expect(me).toMatchObject({ kind: 'client', id: client.id, tenantId });
    expect(me.rooms).toEqual(
      expect.arrayContaining([expect.stringMatching(/^key:/)]),
    );
  });

  it("limits a caller's messages as its requests, over all its sockets, before they cost a sign-in check", async () => {
    const { tenantId } = await signedInUser(app);
    const { key } = await apiClient(app, tenantId, { rateLimitPerMinute: 3 });
    const { key: another } = await apiClient(app, tenantId);
    const open = async (token: string, to = url) =>
      (await connect({ auth: { token } }, to)).socket;
    const a = await open(key);
    const b = await open(key, second.url);
    for (const socket of [a, a, b]) await whoami(socket);

    const authenticated = vi.spyOn(second.app.get(ApiKeyAuth), 'authenticate');
    const refused = heard(b, 'exception');
    const answered = vi.fn();
    b.emit('whoami', answered);
    expect(await refused).toEqual({
      status: 'error',
      statusCode: 429,
      errorCode: 'rate_limited',
      message: 'Too many requests: try again later.',
      retryAfter: expect.any(Number),
    });
    expect(answered).not.toHaveBeenCalled();
    expect(authenticated).not.toHaveBeenCalled();
    authenticated.mockRestore();
    // Another message, and another caller, have a count of their own.
    expect(await b.emitWithAck('leave', { kind: 'none', key: '1' })).toEqual({
      joined: false,
    });
    await whoami(await open(another));
  });

  it("pushes to a principal in the current tenant, to a tenant's sockets, and to nobody else", async () => {
    const realtime = app.get(Realtime);
    const tenancy = app.get(Tenancy);
    const alice = await signedInUser(app);
    const bob = await signedInUser(app, { tenantId: alice.tenantId });
    const other = await signedInUser(app);
    const a = (await connect({ extraHeaders: alice.headers })).socket;
    const b = (await connect({ extraHeaders: bob.headers })).socket;
    const o = (await connect({ extraHeaders: other.headers })).socket;

    const toAlice = heard(a, 'thumbnail.ready');
    const toBob = heard(b, 'thumbnail.ready', 500);
    const toOther = heard(o, 'thumbnail.ready', 500);
    await tenancy.run(alice.tenantId, async () => {
      // Another tenant's user of the same id would still be elsewhere.
      realtime.toPrincipal(
        { kind: 'user', id: alice.user.id },
        thumbnailReady,
        { fileKey: 'one' },
      );
    });
    expect(await toAlice).toEqual({ fileKey: 'one' });
    expect(await toBob).toBeNull();
    expect(await toOther).toBeNull();

    const everyone = [heard(a, 'thumbnail.ready'), heard(b, 'thumbnail.ready')];
    const outsider = heard(o, 'thumbnail.ready', 500);
    await tenancy.run(alice.tenantId, async () => {
      realtime.toTenant(thumbnailReady, { fileKey: 'two' });
    });
    expect(await Promise.all(everyone)).toEqual([
      { fileKey: 'two' },
      { fileKey: 'two' },
    ]);
    expect(await outsider).toBeNull();

    // Outside any tenant: the person's account room, whichever tenant they act in.
    const account = heard(a, 'thumbnail.ready');
    realtime.toPrincipal({ kind: 'user', id: alice.user.id }, thumbnailReady, {
      fileKey: 'three',
    });
    expect(await account).toEqual({ fileKey: 'three' });
  });

  it('refuses a payload off its schema outside production, where it is written', () => {
    expect(() =>
      app
        .get(Realtime)
        .toPrincipal({ kind: 'user', id: 'u1' }, thumbnailReady, {
          fileKey: 1,
        } as never),
    ).toThrow(/thumbnail\.ready/);
  });

  it("ends a session's sockets when the session ends, and only them", async () => {
    const first = await signedInUser(app);
    const second = await signedInUser(app);
    const { socket: s1 } = await connect({ extraHeaders: first.headers });
    const { socket: s2 } = await connect({ extraHeaders: second.headers });
    const sessionId = (await whoami(s1)).rooms
      .find((room) => room.startsWith('session:'))!
      .slice('session:'.length);
    const closed = once(s1, 'disconnect');
    await app
      .get(EventEmitter2)
      .emitAsync(AUTH_EVENTS.sessionEnded, { sessionId });
    expect((await closed)[0]).toBe('io server disconnect');
    expect(s2.connected).toBe(true);
  });

  it('ends a passive socket when its session reaches its maximum age, nothing announcing it', async () => {
    const { user, headers } = await signedInUser(app);
    const db = app.get<Database>(getDrizzleToken());
    // The session was signed in long ago: its maximum age is three seconds away.
    const maxMs = app.get(authConfig.KEY).sessionMaxHours * 3_600_000;
    await db
      .update(sessions)
      .set({ createdAt: new Date(Date.now() - maxMs + 3000) })
      .where(eq(sessions.userId, user.id));
    const { socket, error } = await connect({ extraHeaders: headers });
    expect(error).toBeUndefined();
    const [before] = await db
      .select({ lastActiveAt: sessions.lastActiveAt })
      .from(sessions)
      .where(eq(sessions.userId, user.id));
    const closed = once(socket, 'disconnect');
    const [reason] = await Promise.race([
      closed,
      new Promise<unknown[]>((resolve) =>
        setTimeout(() => resolve(['still connected']), 8000),
      ),
    ]);
    expect(reason).toBe('io server disconnect');
    // The check read the session; it did not count as activity.
    const [after] = await db
      .select({ lastActiveAt: sessions.lastActiveAt })
      .from(sessions)
      .where(eq(sessions.userId, user.id));
    expect(after!.lastActiveAt).toEqual(before!.lastActiveAt);
  }, 15_000);

  it("ends a tenant's sockets when it is deactivated, and not another tenant's", async () => {
    const inside = await signedInUser(app);
    const outside = await signedInUser(app);
    const { socket: s1 } = await connect({ extraHeaders: inside.headers });
    const { socket: s2 } = await connect({ extraHeaders: outside.headers });
    const closed = once(s1, 'disconnect');
    await app
      .get(EventEmitter2)
      .emitAsync(REALTIME_DISCONNECT_EVENTS.tenantDeactivated, {
        tenantId: inside.tenantId,
      });
    await closed;
    expect(s2.connected).toBe(true);
  });

  it("ends a member's sockets once their deactivation committed, not while it is under way", async () => {
    const member = await signedInUser(app);
    const other = await signedInUser(app);
    const { socket: s1 } = await connect({ extraHeaders: member.headers });
    const { socket: s2 } = await connect({ extraHeaders: other.headers });
    const event = {
      userId: member.user.id,
      tenantId: member.tenantId,
      actor: other.user,
    };
    const events = app.get(EventEmitter2);
    // Inside the transaction: a reconnect could still pass its handshake.
    await events.emitAsync(ACCESS_EVENTS.memberDeactivated, event);
    await whoami(s1);
    expect(s1.connected).toBe(true);
    const closed = once(s1, 'disconnect');
    events.emit(ACCESS_EVENTS.memberDeactivationCommitted, event);
    expect((await closed)[0]).toBe('io server disconnect');
    expect(s2.connected).toBe(true);
  });

  it("ends an API client's sockets when its key is revoked", async () => {
    const { tenantId } = await signedInUser(app);
    const { key } = await apiClient(app, tenantId);
    const { socket } = await connect({ auth: { token: key } });
    const keyId = (await whoami(socket)).rooms
      .find((room) => room.startsWith('key:'))!
      .slice('key:'.length);
    const closed = once(socket, 'disconnect');
    await app
      .get(EventEmitter2)
      .emitAsync(REALTIME_DISCONNECT_EVENTS.keysRevoked, { keyIds: [keyId] });
    await closed;
  });

  /** An administrator acting as a member: the impersonation's cookie and its session's id. */
  async function impersonating() {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const editor = await member(app, tenantId, ['editor']);
    const started = await app.inject({
      method: 'POST',
      url: `/v1/access/users/${editor.id}/impersonate`,
      headers: (await signIn(app, admin.email)).headers,
    });
    expect(started.statusCode).toBe(204);
    const cookie = cookieOf(started.headers['set-cookie']);
    return { tenantId, admin, editor, headers: { cookie } };
  }

  /** The socket's disconnect reason, or 'still connected' after `ms`. */
  const disconnected = (socket: Socket, ms: number) =>
    Promise.race([
      once(socket, 'disconnect').then(([reason]) => reason),
      new Promise((resolve) =>
        setTimeout(() => resolve('still connected'), ms),
      ),
    ]);

  it("ends an impersonation's socket when it is stopped", async () => {
    const { headers } = await impersonating();
    const { socket, error } = await connect({ extraHeaders: headers });
    expect(error).toBeUndefined();
    const closed = disconnected(socket, 5000);
    const stopped = await app.inject({
      method: 'POST',
      url: '/v1/auth/impersonation/stop',
      headers,
    });
    expect(stopped.statusCode).toBe(204);
    expect(await closed).toBe('io server disconnect');
  });

  it("ends a passive impersonation's socket at the impersonation's end, nothing announcing it", async () => {
    const { editor, headers } = await impersonating();
    const db = app.get<Database>(getDrizzleToken());
    // Its end is three seconds away (the session's own limits are hours).
    const [row] = await db
      .select({ id: sessions.id, metadata: sessions.metadata })
      .from(sessions)
      .where(eq(sessions.userId, editor.id));
    const metadata = row!.metadata as { impersonator: Impersonation };
    await db
      .update(sessions)
      .set({
        metadata: {
          ...metadata,
          impersonator: {
            ...metadata.impersonator,
            endsAt: new Date(Date.now() + 3000).toISOString(),
          },
        },
      })
      .where(eq(sessions.id, row!.id));
    const { socket, error } = await connect({ extraHeaders: headers });
    expect(error).toBeUndefined();
    expect(await whoami(socket)).toMatchObject({ id: editor.id });
    expect(await disconnected(socket, 8000)).toBe('io server disconnect');
    // The HTTP path refuses it too: one rule.
    const after = await app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers,
    });
    expect(after.statusCode).toBe(401);
  }, 15_000);

  /** Sets a member's roles through the route, as an administrator does. */
  const setRoles = async (
    admin: { headers: Record<string, string> },
    userId: string,
    ids: string[],
  ) => {
    const response = await app.inject({
      method: 'PATCH',
      url: `/v1/access/users/${userId}`,
      headers: admin.headers,
      payload: { roleIds: ids },
    });
    expect(response.statusCode).toBe(204);
  };

  it("ends an impersonation's socket at once when a role change ends its rule", async () => {
    const { tenantId, admin, editor, headers } = await impersonating();
    const { socket, error } = await connect({ extraHeaders: headers });
    expect(error).toBeUndefined();
    const closed = disconnected(socket, 3000);
    // The target made an administrator: nobody may act as them any more.
    await setRoles(
      admin,
      editor.id,
      await roleIds(app, tenantId, 'administrator'),
    );
    expect(await closed).toBe('io server disconnect');
  });

  it("keeps an impersonation's socket through a role change its rule survives", async () => {
    const { tenantId, admin, headers } = await impersonating();
    const other = await member(app, tenantId, ['editor']);
    const { socket } = await connect({ extraHeaders: headers });
    const closed = disconnected(socket, 1500);
    await setRoles(admin, other.id, await roleIds(app, tenantId, 'viewer'));
    expect(await closed).toBe('still connected');
  });

  /** The rules changed, as their module says once the change committed. */
  const policyChanged = (event: PolicyChangedEvent) =>
    app.get(EventEmitter2).emit(AUTH_EVENTS.policyChanged, event);

  it('ends the open sockets a new rule of their tenant refuses, on every instance, and only them', async () => {
    const { tenantId, headers: impersonation } = await impersonating();
    const plain = await signedInUser(app, { tenantId });
    const enrolled = await signedInUser(app, { tenantId });
    const outsider = await signedInUser(app);
    const token = await accessTokenFor(app, plain.user.id, tenantId);
    const { key } = await apiClient(app, tenantId);
    const mfa = vi
      .spyOn(second.app.get(MfaService), 'isEnrolled')
      .mockImplementation((id) => Promise.resolve(id === enrolled.user.id));
    const open = async (options: Parameters<typeof io>[1]) =>
      (await connect(options, second.url)).socket;
    // Asked in the order they connected: those that stay before those that go.
    const stay = [
      await open({ extraHeaders: impersonation }),
      await open({ extraHeaders: enrolled.headers }),
      await open({ extraHeaders: outsider.headers }),
      await open({ auth: { token: key } }),
    ];
    const go = [
      await open({ extraHeaders: plain.headers }),
      await open({ auth: { token: token.accessToken } }),
    ];
    const ended = go.map((socket) => disconnected(socket, 10_000));

    requires.mfa.add(tenantId);
    policyChanged({ tenantId });
    expect(await Promise.all(ended)).toEqual([
      'io server disconnect',
      'io server disconnect',
    ]);
    expect(stay.map((socket) => socket.connected)).toEqual(
      stay.map(() => true),
    );
    mfa.mockRestore();
  });

  it('ends the open socket of a member put in a unit that requires two-factor, and no other', async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const moved = await signedInUser(app, { tenantId });
    const stays = await signedInUser(app, { tenantId });
    const { socket } = await connect({ extraHeaders: moved.headers });
    const other = await connect({ extraHeaders: stays.headers });
    const ended = disconnected(socket, 5000);
    const post = (path: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: `/v1/access/organizational-units${path}`,
        headers: admin.headers,
        payload,
      });
    const unit = (await post('', { type: 'team', name: 'Finance' })).json<{
      id: string;
    }>();

    // The unit's rule reaches them once they are in it; nothing says a rule changed.
    requires.mfa.add(moved.user.id);
    const added = await post(`/${unit.id}/members`, { userId: moved.user.id });
    expect(added.statusCode).toBe(201);
    expect(await ended).toBe('io server disconnect');
    expect(other.socket.connected).toBe(true);
  });

  it("asks every tenant's open sockets when a rule changes for all", async () => {
    const { tenantId, headers } = await signedInUser(app);
    const { socket } = await connect({ extraHeaders: headers });
    const ended = disconnected(socket, 10_000);
    requires.sso.add(tenantId);
    policyChanged({ tenantId: null });
    expect(await ended).toBe('io server disconnect');
  });

  it('refuses an expired delegated token, disconnects a delegated socket at its exp, and disconnects one revoked between handshake and join', async () => {
    const { tenantId } = await tenantWithAdmin(app);
    const auth = app.get(StubDelegatedAuth);

    // Already expired at handshake: refused.
    auth.tokens.set('kiosk_expired', {
      subject: 'expired',
      tenantId,
      exp: Math.floor(Date.now() / 1000) - 5,
      calls: 0,
    });
    const refused = await connect({ auth: { token: 'kiosk_expired' } });
    expect(refused.error?.message).toBe('unauthorized');

    // Valid for ~1.5s: connects, then disconnects at exp.
    auth.tokens.set('kiosk_short', {
      subject: 'short',
      tenantId,
      exp: Math.floor(Date.now() / 1000) + 2,
      calls: 0,
    });
    const short = await connect({ auth: { token: 'kiosk_short' } });
    expect(short.error).toBeUndefined();
    expect(await disconnected(short.socket, 6000)).toBe('io server disconnect');

    // Revoked right after handshake: post-join re-check disconnects it promptly.
    auth.tokens.set('kiosk_revoked', {
      subject: 'revoked',
      tenantId,
      exp: Math.floor(Date.now() / 1000) + 60,
      revokeAfterHandshake: true,
      calls: 0,
    });
    const revokedSocket = io(url, {
      transports: ['websocket'],
      reconnection: false,
      auth: { token: 'kiosk_revoked' },
    });
    sockets.push(revokedSocket);
    const revokedClosed = disconnected(revokedSocket, 4000);
    expect(await revokedClosed).toBe('io server disconnect');
  }, 15_000);
});
