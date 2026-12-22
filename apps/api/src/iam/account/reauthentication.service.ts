import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  type HttpException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  AuthenticationError,
  type JwtClaims,
  MfaService,
  PasswordHasher,
  type SessionRecord,
  SessionService,
  type TokenPair,
  TokenService,
} from '@nestjs/authentication';
import { t } from '@nestjs/i18n';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { AuditService } from '../audit/audit.service.js';
import { authConfig } from '../auth/auth.config.js';
import {
  authenticationOf,
  isRecent,
  deviceOfClaims,
  signInOf,
  ssoOfClaims,
  tokenClaims,
} from '../auth/authentication-method.js';
import {
  AUTH_EVENTS,
  type TokenSessionReplacedEvent,
} from '../auth/auth.events.js';
import { notWhileImpersonating } from '../auth/impersonation.js';
import { JwtAuth } from '../auth/jwt-auth.provider.js';
import type { UserPrincipal } from '../auth/principal.js';
import {
  type ReauthenticationMethodSource,
  ReauthenticationMethods,
} from '../auth/recent-authentication.js';
import { AccountRepository } from './account.repository.js';
import { AccountWork } from './account-work.js';
import { accountConfig } from './account.config.js';
import { oidcProviders } from './oidc.providers.js';
import { PasskeyAssertionError, PasskeysService } from './passkeys.service.js';

/** What a re-authentication in place presents (POST /auth/reauthenticate). */
export interface ReauthenticationProof {
  password?: string;
  code?: string;
  recoveryCode?: string;
  /** A token client's current refresh token: its family is revoked once the new tokens are issued. */
  refreshToken?: string;
  /**
   * A passkey's assertion, from POST /auth/passkeys/reauthentication/options:
   * instead of the password, and of the code too (it verified its user).
   */
  passkey?: AuthenticationResponseJSON;
}

/** How a user can re-authenticate, as the 403 and GET /auth/reauthenticate list it. */
export interface ReauthenticationOptions {
  /**
   * In place: `password`, `totp` (a code alone, for an account without a
   * password), `passkey`. By signing in again: `magic-link`,
   * `oidc:<provider>`.
   */
  methods: string[];
  /**
   * In place, a code (or a recovery code) goes with the password: two-factor
   * is on. A passkey needs none from a session (it verified its user); a
   * token client sends one with it too (the token service's rule).
   */
  mfaRequired: boolean;
}

/**
 * Step-up: proving again who the user is, for the sensitive routes
 * (`@RecentAuthentication()`, iam/auth, which asks this provider for the
 * ways besides the password it lists in its 403: `@ReauthenticationMethods()`). A cookie session records when (`authenticatedAt` in its
 * metadata: the sign-in, then each re-authentication, which rotates the
 * session); an access token carries `auth_time`, fixed for its refresh
 * family, so a token client's re-authentication returns new tokens.
 *
 * An impersonation never counts: the person acting is not the account's
 * owner, and can't re-authenticate as them. API clients have no sign-in to
 * repeat: the check doesn't apply to them. Any other principal, or none,
 * is refused.
 *
 * Signing in again (magic link, a provider, a passkey, SSO) is a
 * re-authentication too: every sign-in stamps its new session. A passkey's
 * assertion is also a proof in place (`passkey`, PasskeysService).
 */
@ReauthenticationMethods()
@Injectable()
export class ReauthenticationService implements ReauthenticationMethodSource {
  constructor(
    private readonly accounts: AccountRepository,
    private readonly passwordHasher: PasswordHasher,
    private readonly mfa: MfaService,
    private readonly sessions: SessionService,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
    private readonly work: AccountWork,
    private readonly passkeys: PasskeysService,
    private readonly jwtAuth: JwtAuth,
    private readonly events: EventEmitter2,
    @Inject(accountConfig.KEY)
    private readonly config: ConfigType<typeof accountConfig>,
    @Inject(authConfig.KEY)
    private readonly auth: ConfigType<typeof authConfig>,
  ) {}

  /** How long an authentication counts as recent: `minutes`, or REAUTHENTICATION_MAX_AGE_MINUTES. */
  maxAgeMs(minutes?: number) {
    return (minutes ?? this.auth.reauthenticationMaxAgeMinutes) * 60_000;
  }

  /**
   * The ways besides the password (which iam/auth lists itself) for the
   * 403 `reauthentication_required`.
   */
  async methods(user: UserPrincipal) {
    const { methods } = await this.options(user);
    return methods.filter((method) => method !== 'password');
  }

  /**
   * The credential's authentication, and until when it counts as recent
   * (null: it doesn't, or never will: an impersonation).
   */
  status(session: unknown, maxAgeMinutes?: number) {
    const authentication = authenticationOf(session);
    const at = authentication?.authenticatedAt;
    return {
      authentication,
      recentUntil:
        at && authentication.method !== 'impersonation'
          ? new Date(at.getTime() + this.maxAgeMs(maxAgeMinutes))
          : null,
    };
  }

  /** Whether the request's credential was authenticated within the window. */
  isRecent(session: unknown, maxAgeMinutes?: number) {
    const { authentication, recentUntil } = this.status(session, maxAgeMinutes);
    return isRecent(authentication, recentUntil);
  }

  /** How `user` can re-authenticate: in place, or by signing in again. */
  async options(user: UserPrincipal): Promise<ReauthenticationOptions> {
    const [{ hasPassword, mfaOn }, identities, hasPasskey] = await Promise.all([
      this.factors(user.id),
      this.accounts.identitiesOf(user.id),
      this.passkeys.enabled ? this.passkeys.has(user.id) : false,
    ]);
    const configured = Object.keys(oidcProviders(this.config));
    const methods: string[] = [];
    if (hasPassword) {
      methods.push('password');
    } else if (mfaOn) {
      methods.push('totp');
    }
    if (hasPasskey) {
      methods.push('passkey');
    }
    // Magic links go to verified addresses only (MagicLinkMailer).
    if (this.config.magicLink && user.emailVerified) {
      methods.push('magic-link');
    }
    for (const { provider } of identities) {
      if (configured.includes(provider)) {
        methods.push(`oidc:${provider}`);
      }
    }
    return { methods, mfaRequired: mfaOn };
  }

  /**
   * Records that the user of session `sessionId` proved who they are at
   * `at`: when a sign-in's second factor completes (the package's
   * `completeMfa()` rotates the session and copies the first factor's
   * time, which may be minutes old by then). One atomic merge into the
   * session's metadata, so nothing else it holds is lost.
   */
  async stampAuthenticated(sessionId: string, at: Date) {
    await this.accounts.stampSession(sessionId, at);
  }

  /**
   * Proves again who the user is, with what the account signs in with: its
   * password, and a code when two-factor is on (a code alone for an account
   * without a password); or one of its passkeys, whose user verification
   * counts for both (a token client still sends a code with it when
   * two-factor is on). A session gets a new id with `authenticatedAt` now
   * (`cookie`); a token client gets new tokens with `auth_time` now, and
   * the family of the `refreshToken` it sent, if any, is revoked. Audited,
   * failures too; a wrong code counts towards the lockout. `origin`: the
   * request's `Origin` header, which a passkey's challenge is bound to.
   */
  async reauthenticate(
    user: UserPrincipal,
    session: unknown,
    proof: ReauthenticationProof,
    ip: string,
    origin?: string,
  ): Promise<{
    authenticatedAt: Date;
    recentUntil: Date;
    cookie?: string;
    tokens?: TokenPair;
  }> {
    const fail = async (reason: string, error: HttpException) => {
      await this.work.run(() =>
        this.audit.record(user, {
          action: 'auth.reauthentication-failed',
          targetType: 'user',
          targetId: user.id,
          details: { reason },
          ip,
        }),
      );
      return error;
    };
    try {
      notWhileImpersonating(user);
    } catch (error) {
      throw await fail('impersonating', error as HttpException);
    }
    const authentication = authenticationOf(session);
    // An access token outlives its sign-in: once that was ended, it gets no new one.
    if (
      !authentication ||
      (authentication.via === 'token' &&
        (await this.jwtAuth.familyRevoked(session as JwtClaims)))
    ) {
      throw new UnauthorizedException();
    }
    const { passwordHash, mfaOn } = await this.factors(user.id);
    const byPasskey = proof.passkey !== undefined;
    if (!passwordHash && !mfaOn && !byPasskey) {
      throw new ConflictException({
        code: 'reauthentication_unavailable',
        message: t('account.reauthenticationUnavailable'),
        ...(await this.options(user)),
      });
    }
    // A passkey stands for the password, and, from a session, for the code.
    const codeNeeded = mfaOn && (!byPasskey || authentication.via === 'token');
    const missing = [
      ...(passwordHash && !byPasskey && !proof.password ? ['password'] : []),
      ...(codeNeeded && !proof.code && !proof.recoveryCode ? ['code'] : []),
    ];
    if (missing.length > 0) {
      throw new BadRequestException({
        code: 'validation_failed',
        message: t('account.reauthenticationIncomplete'),
        errors: missing.map((path) => ({
          path,
          message: t('account.required'),
        })),
      });
    }
    const refused = () =>
      new ForbiddenException({
        code: 'reauthentication_failed',
        message: t('account.reauthenticationFailed'),
      });
    if (byPasskey) {
      try {
        await this.passkeys.assertForUser(user, proof.passkey!, {
          sessionId:
            authentication.via === 'session'
              ? (session as SessionRecord).id
              : null,
          origin,
        });
      } catch (error) {
        if (error instanceof PasskeyAssertionError) {
          throw await fail(`passkey:${error.reason}`, refused());
        }
        throw error;
      }
    } else if (
      passwordHash &&
      !(await this.passwordHasher.verify(proof.password!, passwordHash))
    ) {
      throw await fail('password', refused());
    }
    const method = byPasskey ? 'passkey' : passwordHash ? 'password' : 'totp';
    const now = new Date();
    const secondFactor = codeNeeded
      ? proof.recoveryCode
        ? { recoveryCode: proof.recoveryCode }
        : { code: proof.code }
      : undefined;
    let cookie: string | undefined;
    let tokens: TokenPair | undefined;
    if (authentication.via === 'token') {
      const sso = ssoOfClaims(session);
      const claims = tokenClaims(
        // `amr` wins over `method` (authenticationOf()): it would hide the SSO sign-in.
        sso ? [] : { passkey: ['pop'], password: ['pwd'], totp: [] }[method],
        now,
        // The same tenant: a re-authentication doesn't switch.
        user.tenantId,
        // The same device: the family it replaces says which.
        { method: sso, device: deviceOfClaims(session) },
      );
      // The second factor is checked by issue(), once (a code works once).
      try {
        tokens = await this.tokens.issue(user.id, {
          method,
          // The same tenant: a re-authentication doesn't switch.
          claims,
          secondFactor,
        });
      } catch (error) {
        if (error instanceof AuthenticationError) {
          throw await fail('code', refused());
        }
        throw error;
      }
      // Before the old family goes: what it registered stays with the new one.
      const from = signInOf(session);
      if (from) {
        await this.events.emitAsync(AUTH_EVENTS.tokenSessionReplaced, {
          from,
          to: claims.sid,
        } satisfies TokenSessionReplacedEvent);
      }
      // The old family keeps its old time: it goes with the new one issued
      // (an unknown token revokes nothing, and says nothing: RFC 7009).
      if (proof.refreshToken) {
        await this.tokens.revoke(proof.refreshToken);
      }
    } else {
      if (secondFactor) {
        const verified = secondFactor.recoveryCode
          ? await this.mfa.verifyRecoveryCode(
              user.id,
              secondFactor.recoveryCode,
            )
          : await this.mfa.verifyTotp(user.id, secondFactor.code!);
        if (!verified) {
          throw await fail('code', refused());
        }
      }
      const record = session as SessionRecord;
      // A new id for the elevated session, as for any change of privilege;
      // a passkey that verified its user is the second factor as well.
      const issued = await this.sessions.rotate(record, {
        ...(mfaOn && { mfa: 'verified' as const }),
        metadata: { ...record.metadata, authenticatedAt: now.toISOString() },
      });
      if (!issued) {
        throw new UnauthorizedException(); // signed out meanwhile
      }
      cookie = issued.cookie;
    }
    await this.work.run(() =>
      this.audit.record(user, {
        action: 'auth.reauthenticated',
        targetType: 'user',
        targetId: user.id,
        details: {
          method,
          mfa: mfaOn,
          ...(secondFactor?.recoveryCode && { recoveryCode: true }),
          ...(authentication.via === 'token' && { via: 'token' }),
        },
        ip,
      }),
    );
    return {
      authenticatedAt: now,
      recentUntil: new Date(now.getTime() + this.maxAgeMs()),
      cookie,
      tokens,
    };
  }

  /** What the account signs in with: its password's hash, and whether two-factor is on. */
  async factors(userId: string) {
    const [hash, mfaOn] = await Promise.all([
      this.accounts.passwordHashOf(userId),
      this.mfa.isEnrolled(userId),
    ]);
    const passwordHash = hash ?? null;
    return { passwordHash, hasPassword: passwordHash !== null, mfaOn };
  }
}
