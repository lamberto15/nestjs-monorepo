import type { WsAuthenticator } from '@nestjs/authentication';
import { ClsServiceManager } from 'nestjs-cls';
import type { Namespace, Socket } from 'socket.io';
import type { ApiKeyAuth } from '../../iam/auth/api-key-auth.provider.js';
import type { AuthPolicy } from '../../iam/auth/auth-policy.js';
import { DelegatedPrincipalTypes } from '../../iam/auth/delegated-principal.js';
import type { DrizzleAuthenticationStore } from '../../iam/auth/drizzle-authentication.store.js';
import type { JwtAuth } from '../../iam/auth/jwt-auth.provider.js';
import type { Principal } from '../../iam/auth/principal.js';
import type { SessionAuth } from '../../iam/auth/session-auth.provider.js';
import { SessionLifetime } from '../../iam/auth/session-lifetime.js';
import type { SignInGates } from '../../iam/auth/sign-in-gate.js';
import { RealtimeGateway } from './realtime.gateway.js';
import type { MessageLimit } from './realtime.limit.js';
import { principalRoom, tenantRoom, tokenRoom } from './realtime.rooms.js';

/** A tenant's rules, asking nothing of its users unless told. */
const rules = (mfaEnrollmentRequired = () => Promise.resolve(false)) =>
  [
    { mfaEnrollmentRequired } as unknown as AuthPolicy,
    { admits: () => Promise.resolve(true) } as unknown as SignInGates,
    {} as MessageLimit,
  ] as const;

describe('RealtimeGateway and token families', () => {
  const principal = {
    kind: 'user',
    id: 'u1',
    tenantId: 't1',
  } as unknown as Principal;

  /** A gateway whose handshake middleware and joined rooms the test reads. */
  function gateway(session: object, revoked = false) {
    const familyRevoked = vi.fn().mockResolvedValue(revoked);
    const authenticateConnection = vi
      .fn()
      .mockResolvedValue({ user: principal, session });
    const gateway = new RealtimeGateway(
      { authenticateConnection } as unknown as WsAuthenticator,
      { familyRevoked } as unknown as JwtAuth,
      {} as ApiKeyAuth,
      {} as DrizzleAuthenticationStore,
      {} as SessionLifetime,
      {} as SessionAuth,
      {} as DelegatedPrincipalTypes,
      ...rules(),
    );
    let middleware:
      ((socket: Socket, next: (error?: Error) => void) => void) | undefined;
    gateway.afterInit({
      on: vi.fn(),
      use: (fn: typeof middleware) => (middleware = fn),
    } as unknown as Namespace);

    /** The handshake, then the connection: the error, or the rooms joined. */
    const connect = async (conn = { readyState: 'open' }) => {
      const join = vi.fn();
      const disconnect = vi.fn();
      const socket = {
        conn,
        handshake: { auth: { token: 'a.b.c' }, headers: {} },
        data: {},
        join,
        disconnect,
      } as unknown as Socket;
      const error = await new Promise<Error | undefined>((resolve) =>
        middleware!(socket, resolve),
      );
      if (error) {
        return { error };
      }
      gateway.handleConnection(socket);
      // The check after the join settles.
      await new Promise((resolve) => setImmediate(resolve));
      return { rooms: join.mock.calls[0]?.[0] as string[], disconnect };
    };
    return { authenticateConnection, familyRevoked, connect };
  }

  it('judges four handshakes at once, the next in their turn, and none that left meanwhile', async () => {
    const { authenticateConnection, connect } = gateway({});
    const answers: (() => void)[] = [];
    authenticateConnection.mockImplementation(
      () =>
        new Promise((resolve) =>
          answers.push(() => resolve({ user: principal, session: {} })),
        ),
    );
    const left = { readyState: 'open' };
    const arrivals = [1, 2, 3, 4].map(() => connect());
    arrivals.push(connect(left), connect());
    await new Promise((resolve) => setImmediate(resolve));
    expect(authenticateConnection).toHaveBeenCalledTimes(4);
    left.readyState = 'closed';
    for (const answer of answers.splice(0)) answer();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]!();
    const errors = (await Promise.all(arrivals)).map(({ error }) => !!error);
    expect(errors).toEqual([false, false, false, false, true, false]);
    expect(authenticateConnection).toHaveBeenCalledTimes(5);
  });

  it("puts a token client's socket in its family's room", async () => {
    const { connect, familyRevoked } = gateway({ sub: 'u1', sid: 'family-1' });
    const { rooms } = await connect();
    expect(familyRevoked).toHaveBeenCalledWith({ sub: 'u1', sid: 'family-1' });
    expect(rooms).toContain(tokenRoom('family-1'));
  });

  it('refuses the access token of a revoked family at the handshake', async () => {
    const { connect } = gateway({ sub: 'u1', sid: 'family-1' }, true);
    expect((await connect()).error?.message).toBe('unauthorized');
  });

  it("joins no family room for a token without a sid, or another user's", async () => {
    for (const session of [{ sub: 'u1' }, { sub: 'u2', sid: 'family-1' }]) {
      const { connect, familyRevoked } = gateway(session);
      const { rooms } = await connect();
      expect(familyRevoked).not.toHaveBeenCalled();
      expect(rooms!.some((room) => room.startsWith('token:'))).toBe(false);
    }
  });

  it('disconnects a socket whose family was revoked between the check and the join', async () => {
    const { connect, familyRevoked } = gateway({ sub: 'u1', sid: 'family-1' });
    // The handshake's check: live. The one after the join: revoked meanwhile.
    familyRevoked.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { disconnect } = await connect();
    expect(familyRevoked).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it('keeps a socket whose family is still live after the join', async () => {
    const { connect } = gateway({ sub: 'u1', sid: 'family-1' });
    const { disconnect } = await connect();
    expect(disconnect).not.toHaveBeenCalled();
  });
});

describe('RealtimeGateway and browser sessions', () => {
  const IDLE_MS = 30 * 60_000;
  const MAX_MS = 8 * 3_600_000;
  const principal = {
    kind: 'user',
    id: 'u1',
    tenantId: 't1',
  } as unknown as Principal;

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-11-19T09:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A session as the store keeps it, last used at `lastActiveAt`; an
   * impersonation's when it carries an `impersonator` ending at `endsAt`.
   */
  const stored = (lastActiveAt: number, endsAt?: number) => ({
    id: 's1',
    userId: 'u1',
    createdAt: new Date(Date.parse('2026-11-19T08:00:00Z')),
    expiresAt: new Date(Date.parse('2026-11-26T08:00:00Z')),
    lastActiveAt: new Date(lastActiveAt),
    extra: { previousActiveAt: new Date(lastActiveAt) },
    ...(endsAt !== undefined && {
      metadata: {
        tenantId: 't1',
        impersonator: {
          id: 'admin',
          tenantId: 't1',
          endsAt: new Date(endsAt).toISOString(),
        },
      },
    }),
  });

  /** What another instance's change of the tenant's rules calls on this one. */
  let policyChanged: (tenantId: string | null) => void;

  /**
   * A gateway over a session store and the lifetime rule as the app has
   * them (the tenant's idle and maximum, from SessionLifetime's own code),
   * with SessionAuth's answer (`revalidate`: accepted by default).
   */
  async function connected(
    getSession: ReturnType<typeof vi.fn>,
    {
      endsAt,
      revalidate = vi.fn().mockResolvedValue(principal),
      mfaEnrollmentRequired,
    }: {
      endsAt?: number;
      revalidate?: ReturnType<typeof vi.fn>;
      mfaEnrollmentRequired?: () => Promise<boolean>;
    } = {},
  ) {
    const lifetime = new SessionLifetime(
      {
        sessionLimits: () =>
          Promise.resolve({ idleMs: IDLE_MS, maxMs: MAX_MS, chosen: {} }),
      } as never,
      {} as never,
    );
    const gateway = new RealtimeGateway(
      {
        authenticateConnection: vi.fn().mockResolvedValue({
          user:
            endsAt === undefined
              ? principal
              : { ...principal, impersonator: { id: 'admin' } },
          session: stored(Date.now(), endsAt),
        }),
      } as unknown as WsAuthenticator,
      {} as JwtAuth,
      {} as ApiKeyAuth,
      { getSession } as unknown as DrizzleAuthenticationStore,
      lifetime,
      { revalidate } as unknown as SessionAuth,
      {} as DelegatedPrincipalTypes,
      ...rules(mfaEnrollmentRequired),
    );
    let middleware:
      ((socket: Socket, next: (error?: Error) => void) => void) | undefined;
    const open = new Map<string, Socket>();
    gateway.afterInit({
      on: (_event: string, fn: typeof policyChanged) => (policyChanged = fn),
      use: (fn: typeof middleware) => (middleware = fn),
      sockets: open,
    } as unknown as Namespace);
    const disconnect = vi.fn();
    const socket = {
      conn: { readyState: 'open' },
      handshake: { auth: {}, headers: { host: 'app.example.com' } },
      data: {},
      join: vi.fn(),
      disconnect,
      connected: true,
    } as unknown as Socket;
    await new Promise((resolve) => middleware!(socket, resolve));
    gateway.handleConnection(socket);
    return { disconnect, open };
  }

  it('ends a passive socket when its session times out idle, without touching it', async () => {
    const connectedAt = Date.now();
    const getSession = vi.fn().mockResolvedValue(stored(connectedAt));
    const { disconnect } = await connected(getSession);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1000);
    expect(getSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(getSession).toHaveBeenCalledWith('s1');
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it('keeps a socket whose session was used meanwhile, until the moved deadline', async () => {
    const connectedAt = Date.now();
    const usedAt = connectedAt + 20 * 60_000;
    const getSession = vi.fn().mockResolvedValue(stored(usedAt));
    const { disconnect } = await connected(getSession);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(usedAt + IDLE_MS - Date.now());
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it('ends the socket at the deadline when the session is gone (a prune)', async () => {
    const { disconnect } = await connected(
      vi.fn().mockResolvedValue(undefined),
    );
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it('ends the socket at the deadline when SessionAuth no longer accepts the session', async () => {
    const session = stored(Date.now());
    const revalidate = vi.fn().mockResolvedValue(null); // e.g. the membership ended
    const { disconnect } = await connected(vi.fn().mockResolvedValue(session), {
      revalidate,
    });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(revalidate).toHaveBeenCalledWith(session, 'app.example.com');
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it('asks the rules again of a socket that was connecting when they changed', async () => {
    let required = false;
    const { disconnect } = await connected(
      vi.fn().mockResolvedValue(stored(Date.now())),
      {
        mfaEnrollmentRequired: () => {
          const answer = required;
          if (!required) {
            required = true;
            policyChanged('t1'); // before the socket is among the open ones
          }
          return Promise.resolve(answer);
        },
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it('judges many sockets a few at a time, and one still waiting once, however often the rules change', async () => {
    const answers: (() => void)[] = [];
    const cls = ClsServiceManager.getClsService();
    const read: unknown[] = [];
    const getSession = vi.fn(() => {
      read.push(cls.get('rules'));
      return new Promise<void>((resolve) => answers.push(resolve));
    });
    const { open } = await connected(getSession);
    for (let i = 0; i < 10; i++) {
      open.set(`socket-${i}`, {
        data: { principal, sessionId: `s${i}` },
        connected: true,
        disconnect: vi.fn(),
      } as unknown as Socket);
    }
    cls.run(() => {
      cls.set('rules', 'as this request read them before it changed them');
      policyChanged(null);
      policyChanged(null);
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(getSession).toHaveBeenCalledTimes(4);
    while (answers.length) {
      answers.shift()!();
      await vi.advanceTimersByTimeAsync(0);
    }
    // The four under way at the second change may have read the rules before it: again.
    expect(getSession).toHaveBeenCalledTimes(14);
    expect(new Set(read)).toEqual(new Set([undefined]));
  });

  it("ends an impersonation's socket at its end, before the session's idle timeout", async () => {
    const endsAt = Date.now() + 10 * 60_000;
    const getSession = vi.fn().mockResolvedValue(stored(Date.now(), endsAt));
    // As SessionAuth answers past the impersonation's end.
    const revalidate = vi.fn().mockResolvedValue(null);
    const { disconnect } = await connected(getSession, { endsAt, revalidate });
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1000);
    expect(getSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it("asks an impersonation's rules at the idle deadline, and ends it at its end however used", async () => {
    const connectedAt = Date.now();
    const endsAt = connectedAt + 45 * 60_000;
    const usedAt = connectedAt + 20 * 60_000;
    const getSession = vi.fn().mockResolvedValue(stored(usedAt, endsAt));
    const revalidate = vi.fn().mockResolvedValue(principal);
    const { disconnect } = await connected(getSession, { endsAt, revalidate });
    // The idle deadline: still accepted, used since; the next one is its end.
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(endsAt - Date.now() - 1000);
    expect(revalidate).toHaveBeenCalledTimes(1);
    // Accepted or not, a deadline past is the end (the package's expiry included).
    await vi.advanceTimersByTimeAsync(1000);
    expect(revalidate).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledWith(true);
  });

  it("ends an impersonation's socket at the idle deadline when its rule no longer holds", async () => {
    const endsAt = Date.now() + 45 * 60_000;
    const revalidate = vi.fn().mockResolvedValue(null); // a role changed
    const { disconnect } = await connected(
      vi.fn().mockResolvedValue(stored(Date.now(), endsAt)),
      { endsAt, revalidate },
    );
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(disconnect).toHaveBeenCalledWith(true);
  });
});

describe('RealtimeGateway and delegated principals', () => {
  const kiosk = {
    kind: 'delegated',
    type: 'kiosk',
    id: 'kiosk:k1',
    name: 'Kiosk 1',
    tenantId: 't1',
    clientId: 'c1',
  } as const;

  /** The rooms a kiosk's socket joins when its type is declared so. */
  async function roomsOf(declaration: { type: string; tenantRoom?: boolean }) {
    const types = new DelegatedPrincipalTypes(
      {
        getProviders: () => [{}],
        getMetadataByDecorator: () => declaration,
      } as never,
      {} as never,
    );
    types.onModuleInit();
    const gateway = new RealtimeGateway(
      {
        authenticateConnection: vi.fn().mockResolvedValue({ user: kiosk }),
      } as unknown as WsAuthenticator,
      {} as JwtAuth,
      {} as ApiKeyAuth,
      {} as DrizzleAuthenticationStore,
      {} as SessionLifetime,
      {} as SessionAuth,
      types,
      ...rules(),
    );
    let middleware:
      ((socket: Socket, next: (error?: Error) => void) => void) | undefined;
    gateway.afterInit({
      on: vi.fn(),
      use: (fn: typeof middleware) => (middleware = fn),
    } as unknown as Namespace);
    const join = vi.fn();
    const socket = {
      conn: { readyState: 'open' },
      handshake: { auth: {}, headers: {} },
      data: {},
      join,
    } as unknown as Socket;
    await new Promise((resolve) => middleware!(socket, resolve));
    gateway.handleConnection(socket);
    return join.mock.calls[0]?.[0] as string[];
  }

  it("keeps a delegated principal out of its tenant's room by default", async () => {
    expect(await roomsOf({ type: 'kiosk' })).toEqual([
      principalRoom(kiosk, 't1'),
    ]);
  });

  it('puts it in the tenant room when its declaration says so', async () => {
    expect(await roomsOf({ type: 'kiosk', tenantRoom: true })).toEqual([
      tenantRoom('t1'),
      principalRoom(kiosk, 't1'),
    ]);
  });
});
