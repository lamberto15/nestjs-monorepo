/**
 * What legal holds tell the rest of the app (@nestjs/event-emitter,
 * `emitAsync()` and awaited), in the release's transaction and tenant.
 */
export const LEGAL_HOLD_EVENTS = {
  /**
   * A hold was released: what it kept from a deleted person's erasure can go
   * now, unless another hold still covers it (`notHeld()`). A listener's
   * error stops the release (`@OnEvent(name, { suppressErrors: false })`).
   */
  released: 'legal-hold.released',
} as const;

export interface LegalHoldReleasedEvent {
  subject: string;
  /** Null: the hold covered every record of the subject. */
  recordId: string | null;
}
