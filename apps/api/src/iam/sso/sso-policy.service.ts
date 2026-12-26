import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { t } from '@nestjs/i18n';
import { MfaService } from '@nestjs/authentication';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { TransactionHost } from '@nestjs-cls/transactional';
import { afterCommit } from '../../core/database/after-commit.js';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AuditService } from '../audit/audit.service.js';
import {
  authenticationOf,
  type CredentialAuthentication,
} from '../auth/authentication-method.js';
import { PolicyCache } from '../auth/policy-cache.js';
import { AUTH_EVENTS, type PolicyChangedEvent } from '../auth/auth.events.js';
import type { RequestPrincipal, UserPrincipal } from '../auth/principal.js';
import {
  SignInGate,
  type SignInGateProvider,
  type SigningIn,
} from '../auth/sign-in-gate.js';
import { UsersRepository } from '../auth/users.repository.js';
import { emailDomain } from './email-domain.js';
import { SsoConnectionsRepository } from './sso-connections.repository.js';
import { SsoDomainsRepository } from './sso-domains.repository.js';
import { SsoPolicyRepository } from './sso-policy.repository.js';

/** The refusal's code (the problem's `code`). */
export const SSO_REQUIRED = 'sso_required';

/** The 403 of a tenant that requires SSO. */
export const ssoRequired = () =>
  new ForbiddenException({
    code: SSO_REQUIRED,
    message: t('sso.required'),
  });

/**
 * "SSO required" (README.md, "SSO required"): a tenant whose members
 * act in it only through one of its own connections, save the break-glass
 * members it exempts. Enforced three ways, all here:
 *
 * - **Sign-in.** A password or passkey sign-in (session or tokens) lands in
 *   a tenant that allows it: the last chosen if it does, else the next of
 *   the user's tenants; 403 `sso_required` when none does, or when the
 *   tenant asked for (tokens) doesn't. An exempted member's use is audited.
 * - **Every request** (SsoRequiredGuard) and realtime connection: a session
 *   or token in such a tenant not signed in through one of its connections
 *   is refused, so turning the policy on restricts sessions already open, a
 *   magic link or Google sign-in included, and a switch into the tenant too.
 * - **Lockout.** Turning it on needs an enabled connection, and an
 *   administrator who is exempted, or signed in through one with an address
 *   of a verified domain; while it is on, nothing goes that this needs.
 *
 * Custom: a tenant's rule about how its members authenticate; nothing in
 * @nestjs/authentication decides per tenant. iam/auth's password sign-in
 * and account's token, passkey and native sign-ins ask it as their
 * `@SignInGate()`.
 */
@Injectable()
@SignInGate()
export class SsoPolicyService implements SignInGateProvider {
  constructor(
    private readonly repository: SsoPolicyRepository,
    private readonly connections: SsoConnectionsRepository,
    private readonly domains: SsoDomainsRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly tenancy: Tenancy,
    private readonly audit: AuditService,
    private readonly users: UsersRepository,
    private readonly moduleRef: ModuleRef,
    private readonly events: EventEmitter2,
    private readonly cache: PolicyCache,
  ) {}

  // The tenant's administrators (current tenant)

  /** The policy and its exemptions. */
  async get() {
    const policy = await this.repository.findPolicy(this.tenancy.tenantId());
    return {
      requireSso: policy?.requireSso ?? false,
      updatedAt: policy?.updatedAt ?? null,
      exemptions: await this.exemptions(),
    };
  }

  /**
   * Turns "SSO required" on or off. On needs an enabled connection, and the
   * actor's own way back in (409 `sso_lockout`): see `lacking()`.
   */
  async setRequired(
    actor: UserPrincipal,
    session: unknown,
    requireSso: boolean,
    ip?: string,
  ) {
    return this.txHost.withTransaction(async () => {
      if (requireSso) {
        const lacking = await this.lacking(actor, session);
        if (lacking === 'connection') {
          throw new ConflictException({
            code: 'sso_connection_required',
            message: 'Turn a connection on before requiring SSO.',
          });
        }
        if (lacking) {
          throw new ConflictException({
            code: 'sso_lockout',
            message:
              'Sign in through one of the connections first, with an address of a verified domain, or exempt yourself: else you would lock yourself out.',
          });
        }
      }
      const before = await this.repository.findPolicy(this.tenancy.tenantId());
      const row = await this.repository.upsertPolicy(requireSso);
      await this.audit.record(actor, {
        action: 'sso.policy-updated',
        targetType: 'tenant',
        targetId: row.tenantId,
        details: {
          requireSso: { from: before?.requireSso ?? false, to: requireSso },
        },
        ip,
      });
      await this.changed();
      return {
        requireSso: row.requireSso,
        updatedAt: row.updatedAt,
        exemptions: await this.exemptions(),
      };
    });
  }

  /**
   * In the caller's transaction, after it took a connection, a verified
   * domain or the actor's exemption away: while SSO is required, turning it
   * on would still be allowed (409 `sso_lockout` otherwise). Who takes a
   * connection or a domain locked the enabled connections first
   * (`lockEnabled()`), so two at once can't both see one left.
   */
  async assertWayInRemains(actor: UserPrincipal, session: unknown) {
    const policy = await this.repository.findPolicy(this.tenancy.tenantId());
    if (policy?.requireSso && (await this.lacking(actor, session))) {
      throw new ConflictException({
        code: 'sso_lockout',
        message: t('sso.lockout'),
      });
    }
  }

  /**
   * What requiring SSO lacks: a connection that is on, or the actor's own
   * way back in. That is an exemption, or the connection they signed in
   * through and the verified domain of their address: the next sign-in asks
   * for both. Connections and domain stay so for this transaction.
   */
  private async lacking(actor: UserPrincipal, session: unknown) {
    const tenantId = this.tenancy.tenantId();
    if ((await this.connections.lockEnabled(tenantId)).length === 0) {
      return 'connection';
    }
    if (await this.isExempt(tenantId, actor.id)) {
      return undefined;
    }
    return (await this.wayIn(tenantId, actor.id, authenticationOf(session))) ===
      'sso' &&
      (await this.domains.lockVerified(
        tenantId,
        emailDomain(actor.email) ?? '',
      ))
      ? undefined
      : 'way-in';
  }

  /**
   * Exempts an active member (break-glass): their password and passkey
   * still sign in. They must have two-factor set up (409
   * `sso_exemption_needs_mfa`), so the way around the IdP is never a
   * password alone: turned off later, the exemption lets no new sign-in in
   * until it is on again (`isExempt()`). Without two-factor in the app (no
   * MfaService, or its store), nobody can be: it fails closed.
   */
  async exempt(
    actor: UserPrincipal,
    userId: string,
    reason: string,
    ip?: string,
  ) {
    const tenantId = this.tenancy.tenantId();
    const member = await this.repository.findActiveMember(tenantId, userId);
    if (!member) {
      throw new NotFoundException(`User ${userId} not found.`);
    }
    if (!(await this.mfaEnrolled(userId))) {
      throw new ConflictException({
        code: 'sso_exemption_needs_mfa',
        message:
          'Only a member with two-factor sign-in set up can be exempted: a password alone would get around the IdP.',
      });
    }
    await this.txHost.withTransaction(async () => {
      await this.repository.upsertExemption({
        userId,
        reason,
        createdBy: actor.id,
      });
      await this.audit.record(actor, {
        action: 'sso.exemption-granted',
        targetType: 'user',
        targetId: userId,
        details: { email: member.email, reason },
        ip,
      });
    });
  }

  /**
   * Ends an exemption. Not one's own while it is one's way back in (409
   * `sso_lockout`).
   */
  async removeExemption(
    actor: UserPrincipal,
    session: unknown,
    userId: string,
    ip?: string,
  ) {
    await this.txHost.withTransaction(async () => {
      const removed = await this.repository.deleteExemption(
        this.tenancy.tenantId(),
        userId,
      );
      if (!removed) {
        throw new NotFoundException(`User ${userId} is not exempted.`);
      }
      if (userId === actor.id) {
        await this.assertWayInRemains(actor, session);
      }
      await this.audit.record(actor, {
        action: 'sso.exemption-removed',
        targetType: 'user',
        targetId: userId,
        ip,
      });
      await this.changed();
    });
  }

  private async changed() {
    const event: PolicyChangedEvent = { tenantId: this.tenancy.tenantId() };
    await this.cache.invalidate(event.tenantId);
    await afterCommit(() => this.events.emit(AUTH_EVENTS.policyChanged, event));
  }

  /** Whether the user has a confirmed authenticator; false without two-factor in the app. */
  private async mfaEnrolled(userId: string) {
    try {
      return await this.moduleRef
        .get(MfaService, { strict: false })
        .isEnrolled(userId);
    } catch {
      return false;
    }
  }

  private async exemptions() {
    const rows = await this.repository.exemptions(this.tenancy.tenantId());
    const exemptions = [];
    for (const row of rows) {
      const mfaEnabled = await this.mfaEnrolled(row.userId);
      exemptions.push({ ...row, mfaEnabled });
    }
    return exemptions;
  }

  /** Whether the user has an exemption that counts: with two-factor on, or passed by this sign-in. */
  private async isExempt(tenantId: string, userId: string, passed = false) {
    return (
      !!(await this.repository.findExemption(tenantId, userId)) &&
      (passed || (await this.mfaEnrolled(userId)))
    );
  }

  // Enforcement (any tenant)

  /**
   * Whether "SSO required" lets this session (or these token claims) in.
   * Never held: API clients (a system, with its own key: SCIM's among them)
   * and impersonations (the administrator signed in, not the user).
   */
  async admits(principal: RequestPrincipal, session: unknown) {
    if (
      principal.kind !== 'user' ||
      principal.impersonator ||
      !principal.tenantId
    ) {
      return true;
    }
    const way = await this.allows(
      // Break-glass: the operator signed in to their own tenant, whose rule is theirs.
      principal.breakGlass?.operatorTenantId ?? principal.tenantId,
      principal.id,
      authenticationOf(session),
    );
    return way !== false;
  }

  /**
   * How the user may act in the tenant with this authentication: `free`
   * (SSO isn't required), `sso` (signed in through one of the tenant's
   * connections), `exempt` (break-glass), or false.
   */
  async allows(
    tenantId: string,
    userId: string,
    authentication: CredentialAuthentication | null,
  ): Promise<'free' | 'sso' | 'exempt' | false> {
    return this.tenancy.run(tenantId, async () => {
      // Every request asks (PolicyCache); the way in is read each time.
      const policy = await this.cache.get('sso', tenantId, () =>
        this.repository.findPolicy(tenantId),
      );
      if (!policy?.requireSso) {
        return 'free';
      }
      return this.wayIn(tenantId, userId, authentication);
    });
  }

  /**
   * The user's way into a tenant that requires SSO (in its scope): `sso`
   * (signed in through one of its enabled connections), `exempt`, or false.
   */
  private async wayIn(
    tenantId: string,
    userId: string,
    authentication: CredentialAuthentication | null,
  ): Promise<'sso' | 'exempt' | false> {
    // The session's provider is the connection's id; under the tenant's
    // row-level security, only its own connections are found, and one
    // turned off since no longer counts.
    const provider = authentication?.provider;
    if (authentication?.method === 'sso' && provider && UUID.test(provider)) {
      if (await this.connections.isEnabledIn(tenantId, provider)) {
        return 'sso';
      }
    }
    // One that passed two-factor stays in once it is off: a new phone takes
    // the old one's place only after it came off.
    return (await this.isExempt(tenantId, userId, authentication?.mfa))
      ? 'exempt'
      : false;
  }

  /**
   * The tenant a password or passkey sign-in lands in: the user's last
   * chosen when it allows the method, else the next that does (in the
   * order of `GET /v1/auth/tenants`); null for a user of no tenant. 403
   * `sso_required` when each of their tenants requires SSO of them.
   */
  async signInTenant(user: SigningIn, method: string, ip?: string) {
    const tenantIds = (await this.users.memberships(user.id)).map(
      (membership) => membership.id,
    );
    for (const tenantId of tenantIds) {
      const way = await this.allows(tenantId, user.id, null);
      if (way) {
        await this.recordExemptionUse(way, tenantId, user, method, ip);
        return tenantId;
      }
    }
    if (tenantIds.length > 0) {
      await this.refused(tenantIds[0]!, user, method, ip);
      throw ssoRequired();
    }
    return null;
  }

  /** The tenant a token sign-in asked for allows the method, or 403 `sso_required`. */
  async assertSignInTenant(
    user: SigningIn,
    tenantId: string,
    method: string,
    ip?: string,
  ) {
    const way = await this.allows(tenantId, user.id, null);
    if (!way) {
      await this.refused(tenantId, user, method, ip);
      throw ssoRequired();
    }
    await this.recordExemptionUse(way, tenantId, user, method, ip);
  }

  private async recordExemptionUse(
    way: 'free' | 'sso' | 'exempt',
    tenantId: string,
    user: SigningIn,
    method: string,
    ip?: string,
  ) {
    if (way !== 'exempt') {
      return;
    }
    await this.tenancy.run(tenantId, () =>
      this.audit.record(asActor(user), {
        action: 'sso.exemption-used',
        targetType: 'user',
        targetId: user.id,
        details: { method },
        ip,
      }),
    );
  }

  private async refused(
    tenantId: string,
    user: SigningIn,
    method: string,
    ip?: string,
  ) {
    await this.tenancy.run(tenantId, () =>
      this.audit.record(asActor(user), {
        action: 'auth.sign-in-failed',
        targetType: 'user',
        targetId: user.id,
        details: { method, reason: SSO_REQUIRED },
        ip,
      }),
    );
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The audit log's actor for someone signing in (no principal yet). */
const asActor = (user: SigningIn) =>
  ({ kind: 'user', id: user.id, email: user.email }) as UserPrincipal;
