import type { ClientPrincipal, UserPrincipal } from '../auth/principal.js';

/**
 * What access tells the rest of the app (@nestjs/event-emitter, emitted
 * with `emitAsync()` and awaited, inside the change's transaction): a
 * listener that must not fail silently declares
 * `@OnEvent(name, { suppressErrors: false })`, and its error rolls the
 * change back.
 */
export const ACCESS_EVENTS = {
  /**
   * A membership was deactivated: what waits on the member (approvals,
   * delegations) moves on, and their sessions in the tenant may end (the
   * membership check refuses them from the next request anyway).
   */
  memberDeactivated: 'access.member-deactivated',
  /**
   * The same deactivation once its transaction committed (`emit()`, the
   * payload of `memberDeactivated`): what must not act before the commit
   * listens here. modules/realtime ends the member's sockets in the tenant:
   * ended inside the transaction, a socket reconnecting before the commit
   * would pass its handshake on the membership as it still was, and stay.
   */
  memberDeactivationCommitted: 'access.member-deactivation-committed',
  /**
   * An administrator turned a membership back on: iam/sso reactivates the
   * account its SCIM deprovisioning deactivated (no active membership was
   * left), in the change's transaction.
   */
  memberReactivated: 'access.member-reactivated',
  /**
   * Cached abilities were dropped on this instance (AccessService.clear():
   * a change to roles, grants or unit memberships, here or on another
   * instance). Unlike the others: emitted with `emit()` on every instance,
   * after the change committed, with the tenant whose abilities went
   * (AbilitiesChangedEvent; which principal changed is not known).
   * modules/realtime re-checks its impersonation sockets, and its sockets of
   * that tenant with the module rooms they joined.
   */
  abilitiesChanged: 'access.abilities-changed',
} as const;

export interface AbilitiesChangedEvent {
  /** The tenant whose abilities were dropped, or null for every tenant's. */
  tenantId: string | null;
}

export interface MemberDeactivatedEvent {
  userId: string;
  tenantId: string;
  /** An administrator, or the IdP's API client (SCIM). */
  actor: UserPrincipal | ClientPrincipal;
}

export interface MemberReactivatedEvent {
  userId: string;
  tenantId: string;
  actor: UserPrincipal;
  ip?: string;
}
