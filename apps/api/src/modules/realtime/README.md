# Realtime

Live events to browsers and apps over socket.io, namespace `/realtime`. You can push from any process, the worker included.

## What it does

- **Every instance:** a Redis adapter carries events between instances.
- **Push from anywhere:** to a user or API client, a tenant, or a room your module declares.
- **Authenticated sockets:** a socket is let in only with a working session, token or API key.
- **Sockets end with their credential.** Sign-out, revocation and expiry close them.
- **Feature flag:** `GET /v1/features` reports `realtime`.

How a push reaches a browser on another process:

```mermaid
flowchart LR
    P["API or worker<br/>pushes"] --> R[(Redis)]
    R --> A["API instance 1"]
    R --> B["API instance 2"]
    A --> S["Sockets in<br/>the room"]
    B --> T["Sockets in<br/>the room"]
```

## Use it

Declare the event next to the code that pushes it, import `RealtimeModule`, and inject `Realtime`:

```ts
import { z } from 'zod';
import { defineRealtimeEvent } from '../../modules/realtime/realtime.events.js';

export const invoiceReady = defineRealtimeEvent(
  'invoice.ready',
  z.object({ invoiceId: z.string() }), // ids and small facts, never content
);

this.realtime.toPrincipal(owner, invoiceReady, { invoiceId });
this.realtime.toPrincipals(watchers, invoiceReady, { invoiceId });
this.realtime.toTenant(invoiceReady, { invoiceId });
```

- The target is in the current tenant: a request's or an event handler's.
- Outside any tenant, `toPrincipal` goes to the user's account room. `toTenant` and `toRoom` need a tenant.
- Push after the change commits. A push is best effort and never fails a request.
- Outside production, a payload that does not match its schema throws.
- Declare events at module scope. They appear in the OpenAPI document and type the client.

To push a domain event, subscribe to it in the module that owns it, and check who may read it:

```ts
@OnDomainEvent(INVOICE_PAID, { consumer: 'invoice-realtime' })
async push({ invoiceId }: { invoiceId: string }) {
  const watchers = await this.watchers(invoiceId); // your query
  this.realtime.toPrincipals(watchers, invoiceReady, { invoiceId });
}
```

## Connecting

| Caller | Connect with |
| --- | --- |
| Browser (session cookie) | `io('/realtime', { withCredentials: true, transports: ['websocket'] })` |
| Token client | `auth: { token: '<access token>' }` |
| API client | `auth: { token: 'sk_…' }` |

- **Refused:** `connect_error` with `unauthorized`, which socket.io does not retry. A failure on the server's side is `unavailable`.
- **Blocked users:** a user refused on every request (403 `onboarding_required`, `mfa_enrollment_required` or `sso_required`) is also refused here. Connect again once that is done.
- **Origin:** the cookie counts only from the app's own origin and `CORS_ORIGINS`.
- **Maintenance:** nobody is let in. The client sees a network error, so it keeps trying and returns afterwards.
- **WebSocket only:** there is no long-polling.
- **Rooms joined at connect:** the tenant's, the caller's in that tenant, the user's account room, and a private one for the session, token family or API key.
- **Exceptions:** a delegated caller joins the tenant room only if it declares `tenantRoom: true`. An impersonating administrator joins no account room.
- **Who am I:** `socket.emitWithAck('whoami')` answers the caller and its rooms.
- **Tenant switch:** it issues a new session, so reconnect.

## When sockets end

The server closes the socket (`io server disconnect`). Connect again with a working credential.

- Session sign-out, token family or key revocation, or a deactivated membership, user, API client or tenant.
- A session at its idle timeout or maximum age, and an impersonation at its end.
- An access token or API key at expiry, and a delegated caller at its session's expiry.
- A key that stops working for another reason, at the next check (every 10 minutes).
- A handshake with a revoked token family is refused.

When a tenant changes its sign-in rules, roles, grants or units, open sockets are judged again. Only those a request would now refuse end.

- An impersonating administrator's socket is judged again when roles, grants or units change in any tenant.
- A unit membership dated ahead takes effect on a socket at its session's next deadline.

## A module's rooms

Use a room when the audience is "whoever may read it", not people you can name.

```ts
import { Injectable } from '@nestjs/common';
import { AccessService } from '../../iam/access/access.service.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import {
  RealtimeRoom,
  type RealtimeRoomCheck,
} from '../../modules/realtime/realtime-room.js';

@Injectable()
@RealtimeRoom('invoice')
export class InvoiceRoom implements RealtimeRoomCheck {
  constructor(private readonly access: AccessService) {}

  mayJoin(principal: RequestPrincipal, key: string) {
    return this.access.can(principal, 'read', 'Invoice');
  }
}

// where the record changes, in the tenant
this.realtime.toRoom('invoice', invoice.id, invoiceReady, {
  invoiceId: invoice.id,
});
```

- **Join:** `socket.emitWithAck('join', { kind: 'invoice', key })` answers `{ joined }`. `leave` works the same way.
- **Typed client:** `realtime.join({ kind, key })` joins again after each reconnection, and retries while it gets no answer.
- **Refused:** `joined` is false when the check says no or throws, the kind is unknown, or the request is malformed.
- **Names:** a kind is lowercase with no colon. A key has at most 200 characters.
- **Rechecks:** the check runs in the caller's tenant, before and right after the join, when a timed grant or unit membership changes, and when roles, grants or units change. A socket that fails leaves the room and stays connected.
- **Tenants:** the same key in two tenants is two rooms.

## Messages

- Each message runs in its own context in the caller's tenant, as a request does. Guards and `@Can()` policies apply.
- Each caller may send as many messages of one name per minute as requests to one route (`RATE_LIMIT_PER_CALLER`, or an API client's own limit).
- A message over the limit or refused by a guard gets no acknowledgment. The client hears `exception` with `statusCode`, `errorCode` and `message`.
- The limit answers 429 `rate_limited` with `retryAfter`, or 503 `rate_limit_unavailable` while Redis is unreachable.
- Set a timeout when you wait for an answer: `socket.timeout(ms)`.

## Limits

- Joining a room for each of hundreds of rows runs into the message limit. Join one room for the list instead.
- A missed event is not replayed. [feed](../feed/README.md) is for catching up.

## How it works

- `realtime.module.ts` adds `setupRealtime(app)` to the app setups `main.ts` runs before listening. An end-to-end test calls it itself.
- Handshakes are judged four at a time, so many reconnecting browsers do not take every database connection.
- These events end sockets, emitted by their owners after the commit: `auth.session-ended`, `auth.token-session-ended`, `access.member-deactivation-committed`, `access.client-revoked`, `access.keys-revoked` and `tenancy.tenant-deactivated`.
- `auth.policy-changed` and `access.abilities-changed` cause the rechecks.

## Remove it

`pnpm module:remove realtime` (a dry run; `--apply` does it) refuses while other modules push: ai, approvals, attachments, bulk, comments, data-transfer, documents, notifications and presence. Remove those first ([removing a module](../../../../../docs/removing-a-module.md)).
