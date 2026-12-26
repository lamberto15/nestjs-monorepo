import { createHash } from 'node:crypto';
import {
  HttpException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { passwordSha1 } from './password-sha1.js';
import { PasswordHasher, SignInService } from '@nestjs/authentication';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { t } from '@nestjs/i18n';
import type { Redis } from 'ioredis';
import { REDIS } from '../../core/redis/redis.js';
import { clientNetwork } from '../../core/throttling/client-network.js';
import {
  AUTH_EVENTS,
  type PasswordVerifiedEvent,
  type SignedInEvent,
  type SignInFailedEvent,
} from './auth.events.js';
import { methodMetadata } from './authentication-method.js';
import { sessionTenant } from './impersonation.js';
import { SignInGates } from './sign-in-gate.js';
import { UsersRepository } from './users.repository.js';

/**
 * Failed password checks one address may make in a window, whatever the
 * emails: past them, a 429 before any hash until the window ends. A wrong
 * password costs a hash like a right one (PASSWORD_HASH_CONCURRENCY at a
 * time), and the limits per email don't see one address trying many. A
 * success never counts, so an office behind one address signs in freely.
 */
const FAILURES_PER_ADDRESS = 30;
const FAILURE_WINDOW_SECONDS = 60;

export interface SignInRequest {
  ip: string;
  userAgent: string | undefined;
}

/**
 * Signing in with a password, for a browser session. The hashing is the
 * package's PasswordHasher (scrypt), configured by the `password` option
 * (a module may set it with `@AuthenticationOptionsPart()`). Token
 * clients, sign-up, resets and changes are other modules': they verify a
 * password the same way, with `verify()`.
 */
@Injectable()
export class PasswordSignIn {
  constructor(
    private readonly users: UsersRepository,
    private readonly passwordHasher: PasswordHasher,
    private readonly signInService: SignInService,
    private readonly events: EventEmitter2,
    private readonly gates: SignInGates,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /**
   * The account whose password this is, or a 401, announced
   * (`auth.sign-in-failed`, audited). With no account (or none with a
   * password), verify() checks a dummy hash: an unknown email and a wrong
   * password take the same time and get the same answer. 429 once the
   * address has failed FAILURES_PER_ADDRESS times in the window.
   *
   * Verify first: a password set before its address was proved (a self
   * sign-up) signs nobody in until the address is, else whoever signed up
   * someone else's address would sign in as them. Refused as a wrong one:
   * another answer would tell whoever just signed an address up that it had
   * no account. The first administrator mid-onboarding may sign in with an
   * address not proved yet: a mistyped replacement must not lock the only
   * administrator out.
   */
  async verify(
    email: string,
    password: string,
    { ip, userAgent, via }: SignInRequest & { via?: 'token' },
  ) {
    const failures = `sign-in-failures:${createHash('sha256').update(clientNetwork(ip)).digest('hex')}`;
    await this.refuseFlood(failures);
    const found = await this.users.findActiveByEmail(email);
    const valid = await this.passwordHasher.verify(
      password,
      found?.passwordHash ?? undefined,
    );
    const proved = found?.user.emailVerified || found?.user.onboarding?.email;
    if (!valid || !found?.passwordHash || !proved) {
      // In Redis, so every instance counts the address alike; the window starts at its first failure.
      await this.redis
        .multi()
        .incr(failures)
        .expire(failures, FAILURE_WINDOW_SECONDS, 'NX')
        .exec();
      await this.events.emitAsync(AUTH_EVENTS.signInFailed, {
        email,
        ...(found && { user: found.user }),
        method: 'password',
        ip,
        userAgent,
        via,
      } satisfies SignInFailedEvent);
      throw new UnauthorizedException(t('auth.invalidCredentials'));
    }
    // The cost settings changed since this hash was stored: upgrade it while we have the plaintext.
    let passwordHash = found.passwordHash;
    if (this.passwordHasher.needsRehash(passwordHash)) {
      const rehashed = await this.passwordHasher.hash(password);
      await this.users.updatePasswordHash(
        found.user.id,
        passwordHash,
        rehashed,
      );
      passwordHash = rehashed;
    }
    // The breach re-check (iam/account) starts here and is not waited for.
    await this.events.emitAsync(AUTH_EVENTS.passwordVerified, {
      user: found.user,
      passwordSha1: passwordSha1(password),
      passwordHash,
      ip,
    } satisfies PasswordVerifiedEvent);
    return found.user;
  }

  /**
   * Signs the browser in: the session cookie on the response, in the
   * user's last chosen tenant (else the oldest membership) that lets a
   * password in (`@SignInGate()`: 403 `sso_required` when none does). Announced
   * (`auth.signed-in`, audited). With two-factor on, the session is
   * pending until its second factor (`mfaRequired`).
   */
  async signIn(email: string, password: string, request: SignInRequest) {
    const user = await this.verify(email, password, request);
    const tenantId = await this.gates.tenantFor(user, 'password', request.ip);
    const issued = await this.signInService.signIn(user.id, {
      method: 'password',
      metadata: {
        ...methodMetadata('password'),
        ...(tenantId && { tenantId }),
      },
    });
    await this.events.emitAsync(AUTH_EVENTS.signedIn, {
      user,
      method: 'password',
      ip: request.ip,
      userAgent: request.userAgent,
      tenantId: sessionTenant(issued.session),
    } satisfies SignedInEvent);
    const mfaRequired = issued.session.mfa === 'pending';
    return { signedIn: !mfaRequired, mfaRequired };
  }

  /**
   * Read before the hash and counted after it, so a burst from one address
   * may overshoot by what is in flight: the hasher's queue bounds that.
   */
  private async refuseFlood(failures: string) {
    if (Number(await this.redis.get(failures)) < FAILURES_PER_ADDRESS) {
      return;
    }
    throw new HttpException(
      {
        code: 'rate_limited',
        message: t('auth.tooManyFailedSignIns'),
        retryAfter: Math.max(await this.redis.ttl(failures), 1),
      },
      429,
    );
  }
}
