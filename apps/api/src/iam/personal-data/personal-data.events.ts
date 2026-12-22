import { defineEvent } from '../../core/outbox/events.js';

/**
 * A person asked for their account's deletion: every other session and every
 * app of theirs is signed out. Published with the request, in no tenant.
 */
export const accountDeletionRequested = defineEvent<{
  userId: string;
  /** When (ISO 8601). */
  at: string;
}>('account.deletion-requested');
