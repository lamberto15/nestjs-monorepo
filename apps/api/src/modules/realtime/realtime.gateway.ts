import { Logger } from '@nestjs/common';
import {
  CurrentUser,
  type JwtClaims,
  type SessionRecord,
  WsAuthenticator,
} from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { OnEvent } from '@nestjs/event-emitter';
import { BulkheadPolicy } from '@nestjs/resilience';
import {
  ConnectedSocket,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  type OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { ClsServiceManager } from 'nestjs-cls';
import type { Namespace, Socket } from 'socket.io';
import {
  ACCESS_EVENTS,
  type AbilitiesChangedEvent,
} from '../../iam/access/access.events.js';
import { ApiKeyAuth } from '../../iam/auth/api-key-auth.provider.js';
import { AUTH_EVENTS } from '../../iam/auth/auth.events.js';
import { AuthPolicy } from '../../iam/auth/auth-policy.js';
import { DelegatedPrincipalTypes } from '../../iam/auth/delegated-principal.js';
import { DrizzleAuthenticationStore } from '../../iam/auth/drizzle-authentication.store.js';
import { JwtAuth } from '../../iam/auth/jwt-auth.provider.js';
import { onboardingPending } from '../../iam/auth/onboarding.js';
import {
  type DelegatedPrincipal,
  principalKey,
  type Principal,
  type RequestPrincipal,
  type UserPrincipal,
} from '../../iam/auth/principal.js';
import { SessionAuth } from '../../iam/auth/session-auth.provider.js';
import { SessionLifetime } from '../../iam/auth/session-lifetime.js';
import { SignInGates } from '../../iam/auth/sign-in-gate.js';
import { REALTIME_NAMESPACE } from './realtime.adapter.js';
import { SocketChecks } from './realtime.checks.js';
import { MessageLimit } from './realtime.limit.js';
import {
  keyRoom,
  principalRoom,
  sessionRoom,
  tenantRoom,
  tokenRoom,
} from './realtime.rooms.js';
import { SocketTimers } from './realtime.timers.js';

/**
 * How often an API key's socket asks whether its key still works (revoked,
 * expired, its client or tenant deactivated): what no event reports, such as
 * the end of a rotation's grace period, ends it within this long.
 */
export const KEY_RECHECK_MS = 10 * 60_000;

/**
 * How many handshakes are judged at once. When an instance ends, its thousands
 * of browsers come to the others within seconds: judged all together, they took
 * every database connection, and each request waited behind them for seconds.
 */
const HANDSHAKES_AT_ONCE = 4;

/** What the credential's session is, whichever provider made it. */
interface ConnectionSession {
  id?: unknown;
  userId?: unknown;
  sid?: unknown;
  sub?: unknown;
  exp?: unknown;
  expiresAt?: unknown;
  method?: unknown;
  keyId?: unknown;
}

/** Extracts an expiry epoch ms from a delegated provider's session (`exp` seconds or `expiresAt` Date/ms). */
function delegatedExpiryMs(session: ConnectionSession | undefined) {
  if (!session) return undefined;
  if (typeof session.exp === 'number' && Number.isFinite(session.exp)) {
    return session.exp * 1000;
  }
  if (session.expiresAt instanceof Date) {
    const ms = session.expiresAt.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (
    typeof session.expiresAt === 'number' &&
    Number.isFinite(session.expiresAt)
  ) {
    return session.expiresAt;
  }
  return undefined;
}

/**
 * The connection side of realtime: socket.io, namespace `/realtime`, on
 * every instance (the Redis adapter, realtime.adapter.ts). Pushing is
 * `Realtime` (realtime.service.ts); ending sockets on events is
 * realtime.listeners.ts. README.md has the contract.
 *
 * Authentication runs in socket.io's middleware, before the connection
 * exists, so the client is in its rooms before it hears it's connected and
 * misses nothing sent to it. Anyone else is refused at the handshake
 * (`connect_error` "unauthorized"; socket.io doesn't retry it). The global
 * guard authenticates every message again.
 */
@WebSocketGateway({ namespace: REALTIME_NAMESPACE })
export class RealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger('Realtime');
  /** Each socket's pending end (or key check): cleared on disconnect. */
  private readonly timers = new SocketTimers();
  /** The users' sockets to judge again. */
  private readonly checks = new SocketChecks((client) =>
    this.recheckUser(client),
  );
  private readonly handshakes = new BulkheadPolicy({
    name: 'realtime-handshakes',
    maxConcurrent: HANDSHAKES_AT_ONCE,
    maxQueue: Infinity,
  });
  /** This instance's sockets of the namespace. */
  private server?: Namespace;
  /** The changes that had sockets judged again: one during a handshake asks that socket too. */
  private changes = 0;

  constructor(
    private readonly wsAuth: WsAuthenticator,
    private readonly jwtAuth: JwtAuth,
    private readonly apiKeys: ApiKeyAuth,
    private readonly sessions: DrizzleAuthenticationStore,
    private readonly lifetime: SessionLifetime,
    private readonly sessionAuth: SessionAuth,
    private readonly delegated: DelegatedPrincipalTypes,
    private readonly policy: AuthPolicy,
    private readonly gates: SignInGates,
    private readonly limit: MessageLimit,
  ) {}

  afterInit(server: Namespace) {
    this.server = server;
    server.on(AUTH_EVENTS.policyChanged, (tenantId: string | null) =>
      this.recheck((user) => tenantId === null || user.tenantId === tenantId),
    );
    // Each message within its caller's limit, then in a context of its own,
    // as each request has (the CLS middleware): PrincipalGuard enters the
    // principal's tenant in it, so a handler and its @Can() policy read that
    // tenant's rows. socket.io dispatches the message in a process.nextTick,
    // which keeps the context.
    server.use((socket, next) => {
      socket.use(([message], dispatch) => {
        void this.limit.refusal(socket, message).then((refused) => {
          if (refused) {
            socket.emit('exception', refused);
          } else {
            ClsServiceManager.getClsService().run(() => dispatch());
          }
        });
      });
      next();
    });
    server.use((socket, next) => {
      const judge = async () =>
        // One that left while it waited: socket.io lets go of it, whatever the answer.
        socket.conn.readyState === 'open'
          ? this.authenticate(socket)
          : undefined;
      void this.handshakes.execute(judge).then(
        (user) =>
          user
            ? next()
            : next(
                Object.assign(new Error('unauthorized'), {
                  data: { code: 'unauthorized' },
                }),
              ),
        // A failure of ours (a query, the database away): logged here, and
        // the client hears a word only, never the error's text (SQL, hosts).
        (error: unknown) => {
          this.logger.error(
            'Authenticating a realtime connection failed',
            error instanceof Error ? error.stack : String(error),
          );
          next(
            Object.assign(new Error('unavailable'), {
              data: { code: 'unavailable' },
            }),
          );
        },
      );
    });
  }

  private async authenticate(socket: Socket) {
    socket.data.changes = this.changes;
    // An API key (or access token) in the handshake's auth payload becomes the bearer header the providers read.
    const token = (socket.handshake.auth as { token?: unknown }).token;
    if (typeof token === 'string' && !socket.handshake.headers.authorization) {
      socket.handshake.headers.authorization = `Bearer ${token}`;
    }
    // Not required here: the refusal is next(error), a connect_error, rather
    // than a disconnect of a socket that isn't connected yet.
    const result = await this.wsAuth.authenticateConnection(socket, undefined, {
      required: false,
    });
    const user = result?.user as Principal | undefined;
    // Never the system principal (PrincipalGuard's rule, here at the handshake).
    if (!user || user.kind === 'system') {
      return undefined;
    }
    const session = result?.session as ConnectionSession | undefined;
    if (
      user.kind === 'user' &&
      typeof session?.id === 'string' &&
      session.userId === user.id
    ) {
      socket.data.sessionId = session.id;
      const endsAt = await this.lifetime.endsAt(session as SessionRecord, user);
      if (endsAt !== null) {
        socket.data.sessionEndsAt = endsAt;
      }
    }
    // An access token (the session is its claims) of a family revoked since
    // it was issued opens nothing: the revocation that would end this
    // socket has happened already.
    if (
      user.kind === 'user' &&
      typeof session?.sid === 'string' &&
      session.sub === user.id
    ) {
      if (await this.jwtAuth.familyRevoked(session as JwtClaims)) {
        return undefined;
      }
      socket.data.tokenSessionId = session.sid;
    }
    // The token's `exp` is in epoch seconds: the socket ends then.
    if (
      user.kind === 'user' &&
      typeof session?.exp === 'number' &&
      session.sub === user.id
    ) {
      socket.data.tokenExpiresAt = session.exp * 1000;
    }
    if (user.kind === 'delegated') {
      const expiresAt = delegatedExpiryMs(session);
      if (expiresAt !== undefined) {
        if (expiresAt <= Date.now()) {
          return undefined;
        }
        socket.data.tokenExpiresAt = expiresAt;
      }
    }
    if (
      user.kind === 'client' &&
      session?.method === 'api-key' &&
      typeof session.keyId === 'string'
    ) {
      socket.data.keyId = session.keyId;
    }
    if (await this.restricted(user, session)) {
      return undefined;
    }
    socket.data.principal = user;
    return user;
  }

  /**
   * Whether every request of this session or token is refused until its user
   * does something first: the rules of OnboardingGuard, MfaEnrollmentGuard
   * and SsoRequiredGuard, which a handshake never meets.
   */
  private async restricted(user: RequestPrincipal, session: unknown) {
    return (
      onboardingPending(user) ||
      (await this.policy.mfaEnrollmentRequired(user)) ||
      !(await this.gates.admits(user, session))
    );
  }

  /** Synchronous: the rooms are joined before the client can send or miss anything. */
  handleConnection(client: Socket) {
    const user = client.data.principal as Principal | undefined;
    if (!user || user.kind === 'system') {
      return;
    }
    // A delegated principal hears the tenant's room only if its module says so.
    const inTenantRoom =
      user.kind !== 'delegated' ||
      this.delegated.declarationOf(user)?.tenantRoom === true;
    const rooms = [
      ...(user.tenantId && inTenantRoom ? [tenantRoom(user.tenantId)] : []),
      ...(user.tenantId ? [principalRoom(user, user.tenantId)] : []),
      // The account room (the person's own events, across tenants): never
      // for an administrator acting as them in one tenant.
      ...(user.kind === 'user' && !user.impersonator
        ? [principalRoom(user, null)]
        : []),
    ];
    if (typeof client.data.sessionId === 'string') {
      rooms.push(sessionRoom(client.data.sessionId));
    }
    if (typeof client.data.tokenSessionId === 'string') {
      rooms.push(tokenRoom(client.data.tokenSessionId));
    }
    if (typeof client.data.keyId === 'string') {
      rooms.push(keyRoom(client.data.keyId));
    }
    void client.join(rooms);
    this.logger.debug(`Connected: ${principalKey(user)}`);
    if (typeof client.data.tokenSessionId === 'string') {
      this.recheckFamily(client, user.id, client.data.tokenSessionId);
    }
    if (user.kind === 'delegated') {
      this.recheckDelegated(client, user);
    }
    if (typeof client.data.tokenExpiresAt === 'number') {
      this.timers.schedule(client, client.data.tokenExpiresAt, () =>
        client.disconnect(true),
      );
    }
    if (typeof client.data.keyId === 'string') {
      this.watchKey(client, client.data.keyId);
    }
    if (
      user.kind === 'user' &&
      typeof client.data.sessionId === 'string' &&
      typeof client.data.sessionEndsAt === 'number'
    ) {
      this.timers.schedule(client, client.data.sessionEndsAt, () =>
        this.checks.add(client),
      );
    }
    if (user.kind === 'user' && client.data.changes !== this.changes) {
      this.checks.add(client);
    }
  }

  /** A socket that ends has nothing left to time. */
  handleDisconnect(client: Socket) {
    this.timers.clear(client);
  }

  /**
   * Re-authenticates a delegated principal's socket once it is in its rooms
   * so a revocation between handshake and join still disconnects it.
   */
  private recheckDelegated(client: Socket, expected: DelegatedPrincipal) {
    void this.wsAuth
      .authenticateConnection(client, undefined, { required: false })
      .then(
        (result) => {
          if (!client.connected) return;
          const actual = result?.user as Principal | undefined;
          if (
            !actual ||
            actual.kind !== 'delegated' ||
            principalKey(actual) !== principalKey(expected) ||
            actual.tenantId !== expected.tenantId
          ) {
            client.disconnect(true);
          }
        },
        () => {
          if (client.connected) {
            client.disconnect(true);
          }
        },
      );
  }

  /**
   * An API key's socket: the key is asked again once the socket is in its
   * room (a revocation in between disconnected nobody), then every
   * KEY_RECHECK_MS, and the socket ends at the key's expiry.
   */
  private watchKey(client: Socket, keyId: string) {
    void this.apiKeys.findKey(keyId).then(
      (record) => {
        if (!client.connected) {
          return;
        }
        if (!record) {
          client.disconnect(true);
          return;
        }
        const next = Date.now() + KEY_RECHECK_MS;
        const expiresAt = record.expiresAt?.getTime();
        if (expiresAt !== undefined && expiresAt <= next) {
          this.timers.schedule(client, expiresAt, () =>
            client.disconnect(true),
          );
        } else {
          this.timers.schedule(client, next, () =>
            this.watchKey(client, keyId),
          );
        }
      },
      (error: unknown) => {
        // Unsure: the socket ends rather than outlive its key.
        this.logger.error(
          "Checking a realtime connection's key failed",
          error instanceof Error ? error.stack : String(error),
        );
        client.disconnect(true);
      },
    );
  }

  /**
   * A session's time is up (SessionLifetime.endsAt(): its idle timeout or
   * maximum age, an impersonation's end), unless a request used it since
   * (activity moves the idle deadline). Read again as stored, never touched
   * (a socket is no activity), and judged as a request to the handshake's
   * host would be (SessionAuth.revalidate(): the account, the membership,
   * the tenant's limits, an impersonation's rules; then restricted()).
   * Refused, past its deadline or gone (a sign-out, a prune), the socket
   * ends; else it waits for the new deadline.
   */
  private recheckSession(client: Socket, sessionId: string) {
    return (async () => {
      const session = await this.sessions.getSession(sessionId);
      const user =
        session &&
        (await this.sessionAuth.revalidate(
          session,
          client.handshake.headers.host,
        ));
      return user && !(await this.restricted(user, session))
        ? this.lifetime.endsAt(session, user)
        : null;
    })().then(
      (endsAt) => {
        if (!client.connected) {
          return;
        }
        if (endsAt === null || endsAt <= Date.now()) {
          client.disconnect(true);
          return;
        }
        this.timers.schedule(client, endsAt, () => this.checks.add(client));
      },
      (error: unknown) => {
        // Unsure: the socket ends rather than outlive its session.
        this.logger.error(
          "Checking a realtime connection's session failed",
          error instanceof Error ? error.stack : String(error),
        );
        client.disconnect(true);
      },
    );
  }

  /**
   * Roles, grants or unit memberships changed (AccessService dropped its
   * cache, on this instance as on every other): a unit's rule (two-factor)
   * may reach a user of that tenant now, and an impersonation's (who may act
   * as whom) may no longer hold, wherever its administrator's rights are.
   * What else reaches a socket is decided when it is pushed (a module's rooms
   * are checked again by RealtimeRoomsGateway), and each message is
   * authorised as it comes.
   */
  @OnEvent(ACCESS_EVENTS.abilitiesChanged)
  rightsChanged({ tenantId }: AbilitiesChangedEvent) {
    this.recheck(
      (user) =>
        !!user.impersonator || tenantId === null || user.tenantId === tenantId,
    );
  }

  /** Judges this instance's sockets of these users again, as a request of each would be. */
  private recheck(concerned: (user: UserPrincipal) => boolean) {
    this.changes += 1;
    for (const client of this.server?.sockets.values() ?? []) {
      const user = client.data.principal as Principal | undefined;
      if (user?.kind === 'user' && concerned(user)) {
        this.checks.add(client);
      }
    }
  }

  /** A user's open socket, judged again by its session as stored, or by its token as at the handshake. */
  private async recheckUser(client: Socket) {
    if (!client.connected) {
      return;
    }
    if (typeof client.data.sessionId === 'string') {
      await this.recheckSession(client, client.data.sessionId);
      return;
    }
    const user = await this.authenticate(client).catch((error: unknown) => {
      // Unsure: the socket ends rather than outlive a rule.
      this.logger.error(
        "Checking a realtime connection's token failed",
        error instanceof Error ? error.stack : String(error),
      );
    });
    if (!user) {
      client.disconnect(true);
    }
  }

  /**
   * The handshake asked whether the family was revoked before the socket was
   * in its room: a revocation in between disconnected nobody. Asked again now
   * that it is in the room, so one of the two always sees it.
   */
  private recheckFamily(client: Socket, userId: string, sid: string) {
    void this.jwtAuth.familyRevoked({ sub: userId, sid }).then(
      (revoked) => {
        if (revoked) {
          client.disconnect(true);
        }
      },
      (error: unknown) => {
        // Unsure: the socket ends rather than outlive a revocation.
        this.logger.error(
          'Checking a realtime connection again failed',
          error instanceof Error ? error.stack : String(error),
        );
        client.disconnect(true);
      },
    );
  }

  /** `socket.emitWithAck('whoami')`: who this connection acts as. */
  @Can.Anyone()
  @SubscribeMessage('whoami')
  whoami(@CurrentUser() user: Principal, @ConnectedSocket() client: Socket) {
    return {
      kind: user.kind,
      id: user.id,
      tenantId: user.kind === 'system' ? null : user.tenantId,
      rooms: [...client.rooms].filter((room) => room !== client.id),
    };
  }
}
