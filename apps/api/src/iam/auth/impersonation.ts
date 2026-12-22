import { ForbiddenException } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import type { MfaState, SessionRecord } from '@nestjs/authentication';
import { t } from '@nestjs/i18n';
import type { AuthenticationMetadata } from './authentication-method.js';
import type { Principal, UserPrincipal } from './principal.js';

/**
 * Refuses an administrator acting as the person (403
 * `not_while_impersonating`) what is the person's own (their account, their
 * decisions) and what goes on in their name once the impersonation is over
 * (a schedule, a link). `text`: the key of a more precise message.
 */
export function notWhileImpersonating(
  user: Principal,
  text = 'auth.notWhileImpersonating',
) {
  if (user.kind === 'user' && user.impersonator) {
    throw new ForbiddenException({
      code: 'not_while_impersonating',
      message: t(text),
    });
  }
}

/**
 * What an impersonation session records about the administrator behind it.
 * Starting one is iam/impersonation's; SessionAuth checks a running one on
 * every request (IMPERSONATION, its end, both memberships, and who may act
 * as whom: ImpersonationEligibility).
 */
export interface Impersonation {
  id: string;
  email: string;
  /** Their own session's second factor, restored when they stop. */
  mfa: MfaState | null;
  /**
   * How and when they signed in, restored when they stop. Kept here, not in
   * the session's own keys: an impersonation is nobody's sign-in, and never
   * satisfies step-up (ReauthenticationService).
   */
  authentication?: AuthenticationMetadata;
  startedAt: string;
  endsAt: string;
  /** The tenant it was started in: it never acts in another (iam/impersonation/README.md). */
  tenantId: string;
}

/**
 * The tenant a session acts in (`metadata.tenantId`): set when it was
 * created (the user's last chosen tenant), changed only by re-issuing the
 * session; undefined or null: none.
 */
export const sessionTenant = (session: SessionRecord | undefined) => {
  const tenantId = session?.metadata?.tenantId;
  return typeof tenantId === 'string' ? tenantId : null;
};

/** The impersonation a session carries, if it is one. */
export const impersonationOf = (session: SessionRecord | undefined) =>
  session?.metadata?.impersonator as Impersonation | undefined;

/**
 * Who may act as whom, without auth importing the module that decides it
 * (iam/impersonation, which imports auth): that module marks one provider
 * `@ImpersonationRules()`, the rule its start checks. SessionAuth asks it
 * again on every request of a running impersonation, in its tenant, so a
 * change of either person's roles ends it. Without one, none runs.
 */
export interface ImpersonationEligibility {
  /** Whether `actor` may act as `target` in the current tenant, now. */
  mayImpersonate(actor: UserPrincipal, target: UserPrincipal): Promise<boolean>;
}

/** Marks the provider that implements ImpersonationEligibility (at most one). */
export const ImpersonationRules = DiscoveryService.createDecorator<void>();
