/**
 * What retention tells the rest of the app inside the process
 * (@nestjs/event-emitter, `emitAsync()` and awaited), in a batch's
 * transaction and tenant. Defined here and imported by the listener's
 * module (modules/storage): retention knows no listener.
 */
export const RETENTION_EVENTS = {
  /**
   * A batch let go of stored files: the keys its rows named (`rule.files`)
   * that no row of the table names any more. A listener releases them in
   * the batch's transaction, so they go only if it commits; its error rolls
   * the batch back (`@OnEvent(name, { suppressErrors: false })`) and the job
   * is retried. Must be safe to run twice.
   */
  filesReleased: 'retention.files-released',
} as const;

export interface RetentionFilesReleasedEvent {
  /** The rule's name. */
  rule: string;
  keys: string[];
}
