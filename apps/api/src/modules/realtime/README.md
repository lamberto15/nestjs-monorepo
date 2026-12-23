# modules/realtime

Live events to browsers and apps: socket.io, namespace `/realtime`, on every
instance (Redis adapter). `Realtime` pushes from any process, the worker
included (it publishes through `@socket.io/redis-emitter`).

## Connecting

- Browser: `io('/realtime', { withCredentials: true, transports: ['websocket'] })`
  (the session cookie). Token client: `auth: { token: '<access token>' }`.
  API client: `auth: { token: 'sk_…' }`. Anyone else: `connect_error`
  `unauthorized` (not retried), a user whose every request is refused for
  now included (403 `onboarding_required`, `mfa_enrollment_required`,
  `sso_required`): connect again once that is done. A failure of ours:
  `unavailable`. The cookie counts only from the app's own origin and
  CORS_ORIGINS, as for a request that writes.
- In maintenance (modules/mode) nobody is let in: the handshake's request is
  refused, which socket.io-client takes as a network error, so it goes on
  trying and is back once maintenance has ended.
- Rooms, joined before the client hears it is connected: the tenant's
  (`tenant:<id>`; a delegated principal only if its declaration says
  `tenantRoom: true`, iam/auth), the principal's in its tenant, the user's account room
  (`principal:user:<id>`, not for an impersonating administrator), and a
  private one for the session, the token family (`sid`) or the API key.
  `socket.emitWithAck('whoami')` answers who and which rooms.
- A socket ends when its credential does: session sign-out, family or key
  revocation, deactivated membership, user, client or tenant (events below),
  a browser session at its idle timeout or maximum age (the tenant's limits
  under the environment's, `SessionLifetime.endsAt()`), an impersonation at
  its end or the environment's limits, whichever comes first (at that time
  the session is read again, untouched, and judged as a request would be,
  `SessionAuth.revalidate()`: a rule that no longer holds ends it, a request
  that used it since moves the idle deadline; an impersonation is also
  judged so at once when roles, grants or units change anywhere,
  `access.abilities-changed`), stopping an impersonation
  (its session ends: `auth.session-ended`), an access token at its `exp`, an API key at its expiry,
  a delegated principal at its `session.exp` / `session.expiresAt` (and re-verified once joined so
  a revocation between handshake and join cannot linger), and a
  key that stops working at the next check (every 10 minutes). The server closes it
  (`io server disconnect`); connect again with a working credential. A
  handshake with the token of a revoked family is refused.
- When a tenant changes its sign-in rules (`auth.policy-changed`), or its
  roles, grants or units (`access.abilities-changed`: someone is put in a unit
  that requires two-factor), every instance judges its users' open sockets
  again, as at the handshake, four at a time: one a request would now be
  refused with ends, the others stay, under the new session limits. A unit
  membership dated ahead is asked at the session's next deadline.
- Handshakes are judged four at a time, the others in their turn, so a thousand
  browsers that come back at once leave database connections to the requests.
- A tenant switch issues a new session: reconnect after switching.

## Pushing

Declare the event next to the code that pushes it, import `RealtimeModule`,
inject `Realtime`:

```ts
// thumbnails.events.ts
export const thumbnailReady = defineRealtimeEvent(
  'thumbnail.ready',
  z.object({ fileKey: z.string() }), // ids and small facts, never content
);

// thumbnails.module.ts: imports: [RealtimeModule]
this.realtime.toPrincipal(owner, thumbnailReady, { fileKey });
this.realtime.toPrincipals(watchers, noteCommented, { noteId }); // a record's watchers
this.realtime.toTenant(announcement, { … });
```

The room is the current context's tenant (a request's, an event handler's);
outside any tenant `toPrincipal` goes to the user's account room. Push after
the change committed; a push never fails the request. Outside production a
payload off its schema throws where it is written.

**A domain event reaching sockets** has no registry and no channel: the module
that owns the event subscribes, in the worker, in the event's tenant, and
works out the audience it knows (watchers, the owner), checking who may read:

```ts
@OnDomainEvent(noteCommented, { consumer: 'note-realtime' })
async push({ noteId, watcherKeys }: NoteCommented) {
  this.realtime.toPrincipals(watcherKeys.map(parseKey), noteCommentedLive, { noteId });
}
```

## A module's rooms

When the audience is "whoever may read it" rather than people the module
can name (only principals with `Invoice.read` hear invoice events), the
module declares a kind of room with its check, and sockets ask to join:

```ts
// invoices.room.ts, in the module's providers (it imports RealtimeModule)
@Injectable()
@RealtimeRoom('invoice') // realtime-room.ts: lowercase, no colon
export class InvoiceRoom implements RealtimeRoomCheck {
  constructor(private readonly access: AccessService) {}
  // In the principal's tenant: a record looked up by `key` is that tenant's or none.
  mayJoin(principal: RequestPrincipal, key: string) {
    return this.access.can(principal, 'read', 'Invoice');
  }
}

// where it changes (a request, an event handler in the worker), in the tenant
this.realtime.toRoom('invoice', invoice.id, invoiceChanged, { id: invoice.id });
```

- **Client:** `socket.emitWithAck('join', { kind: 'invoice', key })` answers
  `{ joined }` (false for a check that says no, an unknown kind, a malformed
  request); `'leave'` the same way. The typed client's `realtime.join(room)`
  asks again after each reconnection (a new connection is in no module's
  room), and about every minute while it gets no answer (a refused message:
  "Messages", below).
- **The check** runs in the principal's tenant before the join, again right
  after it (an access change in between found the socket outside the room),
  when a time-bounded grant or unit membership (`validTo` / `expiresAt`)
  passes (`AccessService.nextAbilityChange()`), and, on every instance, whenever
  a tenant's roles, grants or units change
  (`access.abilities-changed` for that tenant): a socket that no longer
  passes leaves the room, and stays connected. A check that throws is a no.
- **The room** is `tenant:<the joiner's tenant>:room:<kind>:<key>`: a key
  named in another tenant is another room, and `toRoom()` pushes to the
  current context's tenant's only.

## Messages

Each message runs in a context of its own, in its principal's tenant, as a
request does (PrincipalGuard enters it): a handler's queries see that
tenant's rows and a `@Can()` policy reads its roles. The global guards
authenticate and authorise every message.

Before that it is counted (`realtime.limit.ts`): a caller may send as many
messages of one name a minute, over all its sockets, as requests to one route
(`RATE_LIMIT_PER_CALLER`, 600; an API client its own limit, as it was when it
connected). A message past it, or refused by a guard, does not run and gets no
acknowledgment: the client hears `exception` with `statusCode`, `errorCode`
and `message`, here 429 `rate_limited` with `retryAfter`, or 503
`rate_limit_unavailable` while Redis is unreachable. So whoever waits for an
answer sets a timeout (`socket.timeout(ms)`), as the typed client does. A page
that would join a room for each of hundreds of rows joins one for its list
instead.

## Events that end sockets

`@OnEvent` listeners (realtime.listeners.ts), emitted by the owner after
the change commits: `auth.session-ended` `{ sessionId }`,
`auth.token-session-ended` `{ sid }` (iam/auth), `access.member-deactivation-committed`
`{ userId, tenantId }` (iam/access), `access.client-revoked`
`{ clientId, tenantId }` and `access.keys-revoked` `{ keyIds }`
(iam/api-clients), `tenancy.tenant-deactivated` `{ tenantId }`
(iam/tenants). An account deactivated or erased has its sessions and
token families ended, so the first two close its sockets.
`access.abilities-changed` (iam/access, on every instance) is the
gateways' own: a re-check of this instance's impersonation sockets, of its
users' sockets in that tenant, and of the module rooms they are in. `auth.policy-changed`
`{ tenantId }` (iam/auth-policy, iam/sso; null: every tenant) reaches every
instance through `Realtime.recheck()`.

## Wiring

`setupRealtime(app)` (the adapter; an app without it serves no gateway):
`realtime.module.ts` adds it to core's `appSetups`, which main.ts runs before
`listen()`; an e2e test calls it itself. No environment variables.

Tests: `realtime.e2e-spec.ts` (connections, pushes, sockets that end, on two instances),
`realtime-rooms.e2e-spec.ts` (module rooms on two instances: a permission
revoked mid-subscription, the same key in two tenants, a `@Can()` message).

Remove: `pnpm module:remove realtime` ([removing-a-module](../../../../../docs/removing-a-module.md)). It refuses while the modules that push use it.
