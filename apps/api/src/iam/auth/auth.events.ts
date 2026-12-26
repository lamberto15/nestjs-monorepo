import type { ClientPrincipal, UserPrincipal } from './principal.js';

/**
 * What auth tells the rest of the app (@nestjs/event-emitter, emitted with
 * `emitAsync()` and awaited): the audit log records them (AuditModule),
 * others (realtime, security alerts) may listen too. Auth imports none of
 * its listeners. A listener that must not fail silently declares
 * `@OnEvent(name, { suppressErrors: false })`: its error then fails the
 * request that emitted the event, as a failed audit write should.
 */
export const AUTH_EVENTS = {
  /** A password sign-in succeeded (the session exists; a second factor may be pending). */
  signedIn: 'auth.signed-in',
  /** A sign-in was refused: wrong password, or no such account. */
  signInFailed: 'auth.sign-in-failed',
  /** A browser session ended (sign-out, revocation, rotation); `sid` when its sign-in ended with it. */
  sessionEnded: 'auth.session-ended',
  /** Expired sessions and token families were pruned: the sign-ins (`sid`) that ended with them, once per batch. */
  signInsEnded: 'auth.sign-ins-ended',
  /** A token family ended: its access tokens' `sid`. */
  tokenSessionEnded: 'auth.token-session-ended',
  /** A token client's step-up: the same sign-in goes on under a new `sid`. */
  tokenSessionReplaced: 'auth.token-session-replaced',
  /** An API client's key was used from outside its allowlist (once per address and hour). */
  clientIpDenied: 'auth.client-ip-denied',
  /**
   * A sign-in's password was verified. Carries its SHA-1 (passwordSha1()),
   * for the breach re-check (iam/account), never the plaintext: in process
   * only, never stored or logged.
   */
  passwordVerified: 'auth.password-verified',
  /**
   * A tenant changed who may act in it or for how long (two-factor or SSO
   * required, an exemption ended, its session limits). Unlike the others:
   * `emit()`, once the change committed. Requests ask the rules themselves;
   * modules/realtime asks them again of the sockets already open.
   */
  policyChanged: 'auth.policy-changed',
} as const;

export interface SignedInEvent {
  user: UserPrincipal;
  /** `password`, `magic-link`, `oidc:google`… */
  method: string;
  ip: string;
  userAgent?: string;
  /** A token client's sign-in; absent for a browser's. */
  via?: 'token';
  /** The tenant the session acts in, null for none. */
  tenantId: string | null;
}

export interface SignInFailedEvent {
  /** The address as typed: the label of the anonymous audit entry. */
  email: string;
  /** The account the address is, when there is one: its tenant's log gets an entry too. */
  user?: UserPrincipal;
  method: string;
  ip: string;
  userAgent?: string;
  /** A token client's sign-in; absent for a browser's. */
  via?: 'token';
}

export interface PasswordVerifiedEvent {
  user: UserPrincipal;
  /** The password's SHA-1 (passwordSha1()): what the breach check needs, not the password. */
  passwordSha1: string;
  /** The account's stored hash, after any rehash. */
  passwordHash: string;
  ip: string;
}

export interface SessionEndedEvent {
  sessionId: string;
  /**
   * The sign-in that ended with this session (its `metadata.sid`, which
   * rotations keep): absent while another session of it is left (a
   * rotation), or for a session from before it was recorded.
   */
  sid?: string;
}

export interface SignInsEndedEvent {
  /** Each sign-in's `sid`, once (a browser's or a token family's); none of them has anything left. */
  sids: string[];
}

export interface TokenSessionEndedEvent {
  /** The `sid` claim of the family's access tokens. */
  sid: string;
}

export interface TokenSessionReplacedEvent {
  /** The `sid` the client signed in under, and the one it has now. */
  from: string;
  to: string;
}

export interface PolicyChangedEvent {
  /** The tenant whose rules changed, or null for every tenant's. */
  tenantId: string | null;
}

export interface ClientIpDeniedEvent {
  client: ClientPrincipal;
  ip: string | undefined;
}
