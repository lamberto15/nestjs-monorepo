import {
  BadRequestException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  AUTHENTICATION_MODULE_OPTIONS,
  AuthenticationContext,
  AuthenticationError,
  type AuthenticationModuleOptions,
  HandoffService,
  type HandoffRecord,
  OidcService,
  SessionService,
  TokenService,
} from '@nestjs/authentication';
import { createHash } from 'node:crypto';
import { sessionCookieOf } from '../../core/http/session-cookie.js';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { t } from '@nestjs/i18n';
import { httpConfig } from '../../core/http/http.config.js';
import { AuditService } from '../audit/audit.service.js';
import {
  AUTH_EVENTS,
  type TokenSessionReplacedEvent,
  type SignedInEvent,
  type SignInFailedEvent,
} from '../auth/auth.events.js';
import {
  authenticationOf,
  deviceOfClaims,
  ssoOf,
  tokenClaims,
} from '../auth/authentication-method.js';
import { JwtAuth } from '../auth/jwt-auth.provider.js';
import type { UserPrincipal } from '../auth/principal.js';
import { SignInContext } from '../auth/sign-in-context.js';
import { SignInGates } from '../auth/sign-in-gate.js';
import { UsersRepository } from '../auth/users.repository.js';
import { AccountFlowContext } from './account-flow.context.js';
import { AccountStores } from './account.stores.js';
import { accountConfig } from './account.config.js';
import { OidcAccounts } from './account.handlers.js';
import { AccountWork } from './account-work.js';
import { deviceLabel } from '../auth/devices.js';
import {
  type NativeAccountFlow,
  type NativeHandoff,
  NativeHandoffs,
  type NativeLogin,
} from './native-handoff.js';
import { nativeRedirect, verifiesChallenge } from './native-redirect.js';
import {
  ReauthenticationRefused,
  reauthenticationUrl,
} from './oidc-reauthentication.js';
import type { CallbackRequest } from './provider-sign-in.service.js';

/**
 * Sign-ins that end in a native app (RFC 8252, with PKCE), exchanged at
 * POST /auth/token/exchange for tokens, with the same two-factor and tenant
 * handling, audit and new-device alert as POST /auth/token.
 *
 * A magic link the app asked for is the package's (`HandoffService`,
 * `MagicLinkService.handOff()`): its code is only exchanged here, for what
 * the tokens carry (`exchangePackaged()`).
 *
 * Custom: a provider's login opened in the system browser with an
 * allow-listed `redirectUri` and a PKCE challenge, and a signed-in app's
 * link or step-up through one (`ticket()`, `complete()`), whose callback
 * code works only for the token session that asked. @nestjs/authentication
 * 1.0.0 hands off magic links only (OIDC is left for later, nestjs/authentication#112),
 * and `HandoffRecord` keeps no provider's `auth_time`. Its `finish()` always
 * signs in: for a native login it runs outside the request's scope, so the
 * browser keeps the session it had, and the one `finish()` makes is
 * discarded at once (`discardSignIn()`). Move these to `HandoffService`
 * once the package hands OIDC off.
 */
@Injectable()
export class NativeSignIn {
  constructor(
    private readonly handoffs: NativeHandoffs,
    private readonly tokens: TokenService,
    private readonly sessions: SessionService,
    private readonly users: UsersRepository,
    private readonly authentication: AuthenticationContext,
    private readonly oidc: OidcService,
    private readonly packagedHandoffs: HandoffService,
    private readonly stores: AccountStores,
    private readonly signInContext: SignInContext,
    private readonly flow: AccountFlowContext,
    private readonly audit: AuditService,
    private readonly work: AccountWork,
    private readonly oidcAccounts: OidcAccounts,
    private readonly events: EventEmitter2,
    private readonly gates: SignInGates,
    private readonly jwtAuth: JwtAuth,
    @Inject(accountConfig.KEY)
    private readonly config: ConfigType<typeof accountConfig>,
    @Inject(httpConfig.KEY)
    private readonly http: ConfigType<typeof httpConfig>,
    @Inject(AUTHENTICATION_MODULE_OPTIONS)
    private readonly options: AuthenticationModuleOptions,
  ) {}

  /**
   * The native login a login route was asked for, checked before the flow
   * starts: undefined for a browser's (neither part), else both parts and
   * a `redirectUri` of NATIVE_REDIRECT_URIS, or 400.
   */
  nativeLogin({
    redirectUri,
    codeChallenge,
    state,
  }: {
    redirectUri?: string;
    codeChallenge?: string;
    state?: string;
  }): NativeLogin | undefined {
    if (redirectUri === undefined && codeChallenge === undefined) {
      return undefined;
    }
    if (!redirectUri || !codeChallenge) {
      throw new BadRequestException(
        '`redirectUri` and `codeChallenge` go together.',
      );
    }
    if (!this.config.nativeRedirectUris.includes(redirectUri)) {
      throw new BadRequestException({
        code: 'redirect_uri_not_allowed',
        message: 'This redirect URI is not one of NATIVE_REDIRECT_URIS.',
      });
    }
    return {
      redirectUri,
      codeChallenge,
      ...(state !== undefined && { state }),
    };
  }

  /** Remembers a native login under its flow's key (an OIDC `state`). */
  remember(key: string, login: NativeLogin) {
    return this.handoffs.startLogin(key, login);
  }

  /** The native login a callback's key names, if it is one. */
  login(key: unknown) {
    return this.handoffs.login(key);
  }

  /** Forgets it, once its callback was judged. */
  forget(key: unknown) {
    return this.handoffs.forgetLogin(key);
  }

  /**
   * A provider's callback for a native login: the package's checks and the
   * account's resolution; the session `finish()` made is discarded at once,
   * and the browser's own stays as it was. The URL that hands the app its
   * code, and the `cookies` to set (the login's, cleared). The login is
   * forgotten once judged.
   */
  async finishProvider(
    provider: string,
    query: Record<string, string | undefined>,
    login: NativeLogin,
    request: CallbackRequest,
  ) {
    const method = `oidc:${provider}`;
    const { account } = login;
    if (account && account.provider !== provider) {
      await this.forget(query.state);
      throw new BadRequestException("Another provider than the ticket's.");
    }
    const finish = async () => {
      const { result, identity } = await this.flow.run(
        account?.purpose === 'link'
          ? { linking: { id: account.userId } }
          : account
            ? {
                reauthenticating: {
                  userId: account.userId,
                  startedAt: account.startedAt,
                  tenantId: account.tenantId,
                },
              }
            : {},
        () =>
          this.signInContext.run(method, async () => {
            // In no request, the package replaces no session of this browser's
            // and sets no cookie; `request` still ties the login to it.
            const { cookies } = await this.authentication.run(null, () =>
              this.oidc.finish(provider, query, { request }),
            );
            const [session, ...rest] = cookies;
            return {
              userId: await this.discardSignIn(session),
              authenticatedAt: this.signInContext.toldAuthenticatedAt(),
              cookies: rest,
            };
          }),
      );
      return { ...result, identity };
    };
    let finished: Awaited<ReturnType<typeof finish>>;
    try {
      finished = await finish();
    } catch (error) {
      if (error instanceof ReauthenticationRefused) {
        await this.forget(query.state);
        await this.audited(
          account!,
          'auth.reauthentication-failed',
          { reason: error.reason },
          request.ip,
        );
      }
      throw error;
    }
    const { userId, authenticatedAt, identity, cookies } = finished;
    await this.forget(query.state);
    if (!userId) {
      throw new Error(`OidcService.finish(${provider}) resolved no account`);
    }
    if (account) {
      // The resolver links to, or re-authenticates, that user only.
      if (userId !== account.userId) {
        throw new Error('A native link or step-up resolved another account');
      }
      // A step-up's success is audited by complete(), once its second
      // factor checked out and its tokens exist.
    }
    const url = await this.handOff(login, {
      userId,
      method,
      authenticatedAt,
      ...(account && {
        account: {
          purpose: account.purpose,
          sid: account.sid,
          provider: account.provider,
          tenantId: account.tenantId,
          ...(identity && { identity }),
        },
      }),
    });
    return { url, cookies };
  }

  /**
   * The user of the session a sign-in by the package just made (its
   * cookie, `name=value; …`), and the session deleted: a native login
   * ends in tokens, never in a browser session. Custom code: the package's
   * `finish()` and `consume()` have no way to skip the sign-in.
   */
  private async discardSignIn(cookie: string | undefined) {
    const token = sessionCookieOf(this.options).read(cookie);
    const session = token ? await this.sessions.validate(token) : null;
    if (session) {
      await this.sessions.revoke(session.id, { userId: session.userId });
    }
    return session?.userId;
  }

  /** A step-up's verdict, as the browser's (ProviderSignIn): account-level, in no tenant's log. */
  private async audited(
    account: { userId: string; provider: string },
    action: string,
    details: Record<string, unknown>,
    ip: string | undefined,
  ) {
    const user = await this.users.findActive(account.userId);
    await this.work.run(() =>
      this.audit.record(user, {
        action,
        targetType: 'user',
        targetId: account.userId,
        details: {
          method: 'oidc',
          provider: account.provider,
          via: 'token',
          ...details,
        },
        ip,
      }),
    );
  }

  /** The URL that hands `login`'s app a code for this sign-in. */
  async handOff(
    login: NativeLogin,
    sign: Omit<NativeHandoff, 'codeChallenge' | 'authenticatedAt'> & {
      authenticatedAt?: Date | null;
    },
  ) {
    const { authenticatedAt, ...rest } = sign;
    const code = await this.handoffs.issueCode({
      ...rest,
      codeChallenge: login.codeChallenge,
      ...(authenticatedAt && { authenticatedAt: authenticatedAt.getTime() }),
    });
    return nativeRedirect(login.redirectUri, { code, state: login.state });
  }

  /**
   * Where a native login that failed sends the app: its URI with `?error=`
   * (by default `sign_in_failed`, or a ticket's `link_failed` /
   * `reauthentication_failed`).
   */
  failed(login: NativeLogin, error?: string) {
    return nativeRedirect(login.redirectUri, {
      error:
        error ??
        (!login.account
          ? 'sign_in_failed'
          : login.account.purpose === 'link'
            ? 'link_failed'
            : 'reauthentication_failed'),
      state: login.state,
    });
  }

  /**
   * A ticket for a signed-in app to link `provider` or step up through it:
   * token clients only (a browser
   * has `?link=true` and `?reauthenticate=true`), a token session with its
   * `sid`, and an allow-listed `redirectUri`. The URL its system browser
   * opens: the login route with the ticket, which starts the provider's
   * login there (its transaction cookie is the browser's).
   */
  async ticket(
    user: UserPrincipal,
    session: unknown,
    provider: string,
    body: {
      purpose: NativeAccountFlow['purpose'];
      redirectUri: string;
      codeChallenge: string;
      state?: string;
    },
  ) {
    const sid = tokenSessionOf(session);
    if (!sid) {
      throw new BadRequestException({
        code: 'token_session_required',
        message:
          'For an app signed in with tokens: a browser links and steps up with `?link=true` and `?reauthenticate=true`.',
      });
    }
    const login = this.nativeLogin(body)!;
    const ticket = await this.handoffs.issueTicket({
      ...login,
      account: {
        purpose: body.purpose,
        userId: user.id,
        sid,
        provider,
        startedAt: Date.now(),
        tenantId: user.tenantId ?? null,
      },
    });
    const url = new URL(
      `/v1/auth/oidc/${encodeURIComponent(provider)}/login`,
      this.http.appUrl,
    );
    url.searchParams.set('ticket', ticket);
    return { url: url.toString() };
  }

  /**
   * The login route opened with a ticket: spent, and the provider's login
   * started in this browser, remembered as the ticket's link or step-up.
   * Both ask the provider to authenticate the user again: a link ticket
   * sent to someone else must not connect their identity in one silent
   * click (their provider session), whoever then catches the redirect. 400
   * for a ticket unknown, used, expired or of another provider.
   */
  async startTicket(provider: string, ticket: string) {
    const login = await this.handoffs.takeTicket(ticket);
    if (!login || login.account.provider !== provider) {
      throw new BadRequestException({
        code: 'invalid_ticket',
        message: 'This ticket is unknown, used or expired: ask for another.',
      });
    }
    const redirect = await this.oidc.start(provider, {});
    const url = reauthenticationUrl(redirect.url);
    // From now: the provider's `auth_time` must not be older than the login.
    await this.remember(url.searchParams.get('state')!, {
      ...login,
      account: { ...login.account, startedAt: Date.now() },
    });
    return { ...redirect, url: url.toString() };
  }

  /**
   * The code of a ticket's callback, with its verifier, for the signed-in
   * app that asked for the ticket: the same user and token session, not
   * ended since, else 401 (the code is spent either way). A link answers its provider; a
   * step-up new tokens with `auth_time` now (the provider's, when it told),
   * in the same tenant and device, with two-factor as for the exchange
   * (without a code, 401 `mfa_required` and the code still works); the
   * family of the `refreshToken` sent, if any, is revoked.
   */
  async complete(
    user: UserPrincipal,
    session: unknown,
    input: {
      code: string;
      codeVerifier: string;
      refreshToken?: string;
      secondFactor: { code?: string; recoveryCode?: string };
    },
    ip?: string,
  ) {
    const taken = await this.handoffs.takeCode(input.code);
    const sid = tokenSessionOf(session);
    if (
      !taken?.handoff.account ||
      !verifiesChallenge(input.codeVerifier, taken.handoff.codeChallenge) ||
      taken.handoff.userId !== user.id ||
      !sid ||
      taken.handoff.account.sid !== sid ||
      // The access token outlives a sign-in ended since the ticket.
      (await this.jwtAuth.familyRevoked({ sub: user.id, sid }))
    ) {
      throw new UnauthorizedException(t('account.invalidCode'));
    }
    const { handoff } = taken;
    const { account } = handoff;
    if (account!.purpose === 'link') {
      // Only now, by the app that holds the verifier and the session.
      if (account!.identity) {
        await this.oidcAccounts.linkNative(user.id, account!.identity);
      }
      return { purpose: 'link' as const, provider: account!.provider };
    }
    const claims = tokenClaims(
      [],
      handoff.authenticatedAt ? new Date(handoff.authenticatedAt) : new Date(),
      account!.tenantId,
      {
        method: ssoOf(session) ?? handoff.method,
        device: deviceOfClaims(session),
      },
    );
    try {
      const tokens = await this.tokens.issue(user.id, {
        method: handoff.method,
        claims,
        secondFactor: input.secondFactor,
      });
      // Before the old family goes: what it registered stays with the new one.
      await this.events.emitAsync(AUTH_EVENTS.tokenSessionReplaced, {
        from: sid,
        to: claims.sid,
      } satisfies TokenSessionReplacedEvent);
      // The old family keeps its old time: it goes with the new one issued.
      if (input.refreshToken) {
        await this.tokens.revoke(input.refreshToken);
      }
      await this.audited(
        { userId: user.id, provider: account!.provider },
        'auth.reauthenticated',
        {},
        ip,
      );
      return { purpose: 'reauthenticate' as const, ...tokens };
    } catch (error) {
      if (error instanceof AuthenticationError) {
        if (!input.secondFactor.code && !input.secondFactor.recoveryCode) {
          // Only asked for: the code stays for the retry.
          if (error.code === 'mfa_required') {
            await this.handoffs.restoreCode(input.code, handoff, taken.ttlMs);
          }
        } else {
          // A wrong second factor, as the browser's step-up records it.
          await this.audited(
            { userId: user.id, provider: account!.provider },
            'auth.reauthentication-failed',
            { reason: 'code' },
            ip,
          );
        }
      }
      throw error;
    }
  }

  /**
   * The tokens for a handoff code and its PKCE verifier (RFC 7636): 401
   * for a code unknown, used, expired or of another verifier (it is spent
   * either way). With two-factor on, a code from the app too: without
   * one, 401 `mfa_required` and the code stays for the retry (its time
   * left); a wrong one spends it. The tenant: `tenantId` (a member, else
   * the token sign-in's 401), else the last chosen.
   */
  async exchange(
    input: {
      code: string;
      codeVerifier: string;
      tenantId?: string;
      secondFactor: { code?: string; recoveryCode?: string };
    },
    context: { ip: string; userAgent: string | undefined },
  ) {
    // A magic link's code is the package's (HandoffService); a provider's, ours.
    const packaged = await this.stores.getHandoff(
      createHash('sha256').update(input.code).digest('base64url'),
    );
    if (packaged) {
      return this.exchangePackaged(packaged, input, context);
    }
    const taken = await this.handoffs.takeCode(input.code);
    if (
      !taken ||
      // A link's or a step-up's code completes its session only, never signs in.
      taken.handoff.account ||
      !verifiesChallenge(input.codeVerifier, taken.handoff.codeChallenge)
    ) {
      throw new UnauthorizedException(t('account.invalidCode'));
    }
    const { handoff } = taken;
    try {
      return await this.issue(handoff, input, context, (tenant, device) =>
        this.tokens.issue(handoff.userId, {
          method: handoff.method,
          claims: tokenClaims(
            [],
            handoff.authenticatedAt
              ? new Date(handoff.authenticatedAt)
              : new Date(),
            tenant,
            { method: handoff.method, device },
          ),
          secondFactor: input.secondFactor,
        }),
      );
    } catch (error) {
      if (
        error instanceof AuthenticationError &&
        error.code === 'mfa_required' &&
        !input.secondFactor.code &&
        !input.secondFactor.recoveryCode
      ) {
        await this.handoffs.restoreCode(input.code, handoff, taken.ttlMs);
      }
      throw error;
    }
  }

  /**
   * A magic link's code, exchanged by the package (it checks expiry and
   * the verifier, spends the code once, and keeps it for a retry without a
   * second factor). Read first only for what the tokens carry: the tenant
   * needs the user, and the user proved the link when the code was made.
   */
  private async exchangePackaged(
    record: HandoffRecord,
    input: Parameters<NativeSignIn['exchange']>[0],
    context: { ip: string; userAgent: string | undefined },
  ) {
    const method = record.method ?? 'magic-link';
    // Another verifier: the package spends the code; no tenant is looked at for its holder.
    if (!verifiesChallenge(input.codeVerifier, record.codeChallenge)) {
      await this.packagedHandoffs.exchange(input.code, input.codeVerifier);
      throw new UnauthorizedException(t('account.invalidCode'));
    }
    const tokens = await this.issue(
      { userId: record.userId, method },
      input,
      context,
      (tenant, device) =>
        this.packagedHandoffs.exchange(input.code, input.codeVerifier, {
          claims: tokenClaims([], record.createdAt, tenant, {
            method,
            device,
          }),
          secondFactor: input.secondFactor,
        }),
    );
    if (!tokens) {
      throw new UnauthorizedException(t('account.invalidCode'));
    }
    return tokens;
  }

  /**
   * The exchange's sign-in: the user still active, the tenant (`tenantId`
   * or the last chosen, through the sign-in gates), the tokens `issue`
   * makes, and `auth.signed-in` once they exist.
   */
  private async issue<T>(
    handoff: { userId: string; method: string },
    input: { tenantId?: string },
    context: { ip: string; userAgent: string | undefined },
    issue: (
      tenant: string | null,
      device: ReturnType<typeof deviceLabel>,
    ) => Promise<T>,
  ) {
    const user = await this.users.findActive(handoff.userId);
    if (!user) {
      throw new UnauthorizedException(t('account.invalidCode'));
    }
    const tenant = await this.tenantOf(user, handoff, input.tenantId, context);
    const tokens = await issue(tenant, deviceLabel(context.userAgent));
    if (tokens) {
      await this.events.emitAsync(AUTH_EVENTS.signedIn, {
        user,
        method: handoff.method,
        ip: context.ip,
        userAgent: context.userAgent,
        via: 'token',
        tenantId: tenant,
      } satisfies SignedInEvent);
    }
    return tokens;
  }

  private async tenantOf(
    user: UserPrincipal,
    handoff: { method: string },
    tenantId: string | undefined,
    context: { ip: string; userAgent: string | undefined },
  ) {
    // A tenant that lets the method in (`@SignInGate()`: 403 `sso_required`).
    if (tenantId === undefined) {
      return this.gates.tenantFor(user, handoff.method, context.ip);
    }
    if (!(await this.users.isMember(user.id, tenantId))) {
      await this.events.emitAsync(AUTH_EVENTS.signInFailed, {
        email: user.email,
        user,
        method: handoff.method,
        ip: context.ip,
        userAgent: context.userAgent,
        via: 'token',
      } satisfies SignInFailedEvent);
      throw new UnauthorizedException(t('auth.invalidCredentials'));
    }
    await this.gates.assert(user, tenantId, handoff.method, context.ip);
    return tenantId;
  }
}

/** The `sid` of a token client's session (its access token's claims), if it is one. */
function tokenSessionOf(session: unknown) {
  if (authenticationOf(session)?.via !== 'token') {
    return undefined;
  }
  const sid = (session as { sid?: unknown }).sid;
  return typeof sid === 'string' && sid ? sid : undefined;
}
