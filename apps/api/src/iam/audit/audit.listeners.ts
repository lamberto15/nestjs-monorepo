import {
  type AuthenticationEvent,
  AuthenticationEvents,
} from '@nestjs/authentication';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { Redis } from 'ioredis';
import { CLS_REQ, ClsService } from 'nestjs-cls';
import { REDIS } from '../../core/redis/redis.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import {
  AUTH_EVENTS,
  type ClientIpDeniedEvent,
  type SignedInEvent,
  type SignInFailedEvent,
} from '../auth/auth.events.js';
import { deviceLabel } from '../auth/devices.js';
import type { UserPrincipal } from '../auth/principal.js';
import { UsersRepository } from '../auth/users.repository.js';
import { AuditService } from './audit.service.js';
import { SIGN_IN_ACTIONS } from './sign-in-actions.js';

/** How long one entry stands for its repeats: @nestjs/authentication's lockout after wrong codes. */
const REPEATED_SECONDS = 15 * 60;

/**
 * What auth announces, in the audit log. `suppressErrors: false`: an entry
 * that can't be written fails the request that announced it (a sign-in
 * isn't left unrecorded). Two entries per sign-in: the account's own
 * (`auth.signed-in`, `auth.sign-in-failed`), in no tenant, which no
 * tenant's administrator reads; and the tenant's (`member.*`), in the
 * tenant the sign-in lands in, all that tenant ever reads of it.
 *
 * What @nestjs/authentication itself reports of a second factor or a
 * refresh token is an account's entry too (`reported()`).
 */
@Injectable()
export class AuditListeners implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(AuditListeners.name);
  /** Entries being written that no answer waits for. */
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly audit: AuditService,
    private readonly tenancy: Tenancy,
    private readonly users: UsersRepository,
    private readonly authentication: AuthenticationEvents,
    private readonly cls: ClsService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  onModuleInit() {
    this.authentication.events$.subscribe((event) =>
      this.later(event.type, this.reported(event)),
    );
  }

  @OnEvent(AUTH_EVENTS.signedIn, { suppressErrors: false })
  async signedIn(event: SignedInEvent) {
    await this.tenancy.run(null, () =>
      this.audit.record(event.user, {
        action: 'auth.signed-in',
        ip: event.ip,
        details: {
          method: event.method,
          ...(event.userAgent && { userAgent: event.userAgent }),
        },
      }),
    );
    if (event.tenantId) {
      await this.memberEntry(
        event.user,
        SIGN_IN_ACTIONS.succeeded,
        event.tenantId,
        event,
      );
    }
  }

  /**
   * The account-level entry is written before the answer; the tenant's is
   * not waited for: an unknown address has nobody's log to write, and both
   * answers must take the same time. Its failure is logged only.
   */
  @OnEvent(AUTH_EVENTS.signInFailed, { suppressErrors: false })
  async signInFailed(event: SignInFailedEvent) {
    await this.tenancy.run(null, () =>
      this.audit.recordAnonymous(event.email, {
        action: 'auth.sign-in-failed',
        ip: event.ip,
        details: { method: event.method },
      }),
    );
    const user = event.user;
    if (!user) {
      return;
    }
    this.later(
      SIGN_IN_ACTIONS.failed,
      this.users
        .defaultTenant(user.id)
        .then((tenantId) =>
          tenantId
            ? this.memberEntry(user, SIGN_IN_ACTIONS.failed, tenantId, event)
            : undefined,
        ),
    );
  }

  @OnEvent(AUTH_EVENTS.clientIpDenied, { suppressErrors: false })
  async clientIpDenied({ client, ip }: ClientIpDeniedEvent) {
    await this.tenancy.run(client.tenantId, () =>
      this.audit.record(client, {
        action: 'client.ip-denied',
        targetType: 'client',
        targetId: client.id,
        details: { name: client.name },
        ip,
      }),
    );
  }

  /**
   * The account's entry of a wrong code, a lockout, a recovery code used or
   * a refresh token used twice. The package goes on without waiting for it.
   */
  private async reported(event: AuthenticationEvent) {
    switch (event.type) {
      case 'mfa-failed':
        // Each try during a lockout is reported again.
        return event.locked
          ? this.accountEntry('auth.mfa-locked', event, event.userId)
          : this.accountEntry('auth.mfa-failed', event);
      case 'mfa-verified':
        return event.method === 'recovery-code'
          ? this.accountEntry('auth.mfa-recovery-code-used', event)
          : undefined;
      case 'refresh-token-reused':
        // Requests at the same moment each report it.
        return this.accountEntry(
          'auth.refresh-token-reused',
          event,
          event.tokenFamilyId,
        );
    }
  }

  /** `once`: what the entry is about, when its repeats must not fill the log. */
  private async accountEntry(
    action: string,
    { userId, method }: { userId: string; method?: string },
    once?: string,
  ) {
    if (
      once &&
      (await this.redis.set(
        `audited:${action}:${once}`,
        '1',
        'EX',
        REPEATED_SECONDS,
        'NX',
      )) !== 'OK'
    ) {
      return;
    }
    const user = await this.users.findActive(userId);
    await this.tenancy.run(null, () =>
      this.audit.record(user, {
        action,
        targetType: 'user',
        targetId: userId,
        ip: this.cls.get<{ ip?: string } | undefined>(CLS_REQ)?.ip,
        ...(method && { details: { method } }),
      }),
    );
  }

  /** Work no answer waits for: its failure is logged only. */
  private later(what: string, work: Promise<unknown>) {
    const tracked = work
      .catch((error: unknown) =>
        this.logger.warn(`${what} was not logged: ${String(error)}`),
      )
      .finally(() => this.inFlight.delete(tracked));
    this.inFlight.add(tracked);
  }

  /** The entries no answer waited for, once written (tests, shutdown). */
  async settled() {
    await Promise.allSettled(this.inFlight);
  }

  async onApplicationShutdown() {
    await this.settled();
  }

  private memberEntry(
    user: UserPrincipal,
    action: string,
    tenantId: string,
    event: Pick<SignedInEvent, 'method' | 'ip' | 'userAgent' | 'via'>,
  ) {
    const device = deviceLabel(event.userAgent);
    return this.tenancy.run(tenantId, () =>
      this.audit.record(user, {
        action,
        targetType: 'user',
        targetId: user.id,
        ip: event.ip || undefined,
        details: {
          method: event.method,
          ...(event.via && { via: event.via }),
          ...(device && { userAgent: device }),
        },
      }),
    );
  }
}
