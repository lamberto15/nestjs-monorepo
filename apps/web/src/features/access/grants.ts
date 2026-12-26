import type { Grant } from '@/features/access/api';
import { fromLocalInput, toLocalInput } from '@/lib/days';

/**
 * Role grants as the forms edit them: the roles ticked, each with an end
 * (`datetime-local` text, '' for none). A grant whose end has passed counts
 * for nothing (apps/api/src/iam/access/README.md), so it isn't ticked:
 * sending its role again without an end would make it permanent. The ends
 * are on the clock of the user's time zone (`useTimeZone()`).
 */
export type GrantDraft = Record<string, string>;

export function isEnded(grant: Grant, now = Date.now()): boolean {
  return grant.expiresAt !== null && Date.parse(grant.expiresAt) <= now;
}

/** The live grants of a member as a draft. */
export function draftOf(
  grants: readonly Grant[],
  zone: string | undefined,
  now = Date.now(),
): GrantDraft {
  return Object.fromEntries(
    grants
      .filter((grant) => !isEnded(grant, now))
      .map((grant) => [
        grant.roleId,
        grant.expiresAt ? toLocalInput(grant.expiresAt, zone) : '',
      ]),
  );
}

/**
 * A draft as the API's `roleIds` and `roleExpiresAt`. The map is always
 * sent whole (the API replaces every end with it), so ends are explicit.
 */
export function grantsBody(
  draft: GrantDraft,
  zone: string | undefined,
): {
  roleIds: string[];
  roleExpiresAt: Record<string, string>;
} {
  const roleIds = Object.keys(draft);
  const roleExpiresAt: Record<string, string> = {};
  for (const [roleId, until] of Object.entries(draft)) {
    if (until) {
      roleExpiresAt[roleId] = fromLocalInput(until, zone);
    }
  }
  return { roleIds, roleExpiresAt };
}

/** Whether an end is set and already past (the API refuses those). */
export function endInPast(
  until: string,
  zone: string | undefined,
  now = Date.now(),
): boolean {
  return until !== '' && Date.parse(fromLocalInput(until, zone)) <= now;
}
