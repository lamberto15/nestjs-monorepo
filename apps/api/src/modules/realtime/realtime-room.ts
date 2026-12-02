import { DiscoveryService } from '@nestjs/core';
import type { RequestPrincipal } from '../../iam/auth/principal.js';

/**
 * Who may hear a module's room of one kind (README.md, "A module's
 * rooms"). Asked when a socket joins `key`, again right after it joined,
 * and whenever the abilities of its tenant change; a socket that no longer
 * passes leaves. It runs in the principal's tenant, so its queries see that
 * tenant's rows only: `access.can(principal, 'read', 'Invoice')`, or a
 * record found by `key` and checked. Throwing counts as no.
 */
export interface RealtimeRoomCheck {
  mayJoin(principal: RequestPrincipal, key: string): Promise<boolean>;
}

/** A room kind: lowercase, no colon (it ends the kind in a room's name). */
export const ROOM_KIND = /^[a-z][a-z0-9-]*$/;

/**
 * Marks the provider implementing `RealtimeRoomCheck` for a kind of room
 * the module manages (`@RealtimeRoom('invoice')`): the gateway finds it at
 * start, and `Realtime.toRoom('invoice', key, …)` pushes to its rooms.
 */
export const RealtimeRoom = DiscoveryService.createDecorator<string>();
