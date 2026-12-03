# modules/feed

A durable feed of a tenant's domain events, read after a cursor: a client
that was offline asks for what came after the last event it handled, and
misses none, even one whose change committed late.

## Which events

The webhooks catalog's, and only those: a module puts its events in the feed
by declaring them public with `WebhooksModule.forFeature()` or
`WebhooksModule.forRecord()` ([modules/webhooks](../webhooks/README.md)),
with the subject a reader must be allowed to read and the public `data` (and
optional `build(payload, meta)` when the public payload needs the canonical
outbox `id` or `occurredAt`). Set `feed: false` on a webhook event to keep it
out of the feed. There is no second declaration. An event addressed to one API
client (`to`) is that client's alone and stays out. `GET /v1/webhook-event-types`
lists the types.

`FeedModule` exports `FeedService`: another module can expose a slice of the
feed under its own route by calling `feed.read(principal, query, { types })`
(the cursor still moves across the full feed so pages never stall).

## Reading: `GET /v1/feed?cursor=&limit=`

Anyone signed in (`@Can.Anyone()`); each event is shown only to who may `read`
its subject with the event's `data` as the record (a record's deletion as the
record was before it), without the fields they may not read: the same check as
a webhook's (`readableAs()`, `access.redact()`).

- `{ items: [{ id, cursor, type, subject, occurredAt, data }], nextCursor, hasMore }`,
  oldest first. `nextCursor` is never null: pass it back as `cursor`. It moves
  past the events the caller may not read, so a page may hold fewer items than
  `limit` (or none) with `hasMore: true`: read again at once. `hasMore: false`:
  caught up, poll later.
- Without `cursor`: from the oldest event kept.
- `limit`: 50 by default, at most 100.
- 410 `feed_cursor_expired`: events after the cursor were swept (below). Reload
  what the client shows from the lists, then read without a cursor.
- 400 `feed_cursor_unknown`: a cursor past the end of this tenant's feed
  (another tenant's, or made up).

## The guarantee, and how

A reader at cursor N never later sees an event at a position ≤ N appear.

- **Positions are 1, 2, 3… per tenant, with no gap.** The feed's own
  consumer (`FeedRelay`, consumer `feed`) appends each event in the worker,
  in the event's tenant, in a transaction that takes the next position from
  the tenant's row of `feed_heads` (`insert … on conflict do update set
position = position + 1`) and inserts the event. The row stays locked
  until that transaction ends, so the next writer takes its position only
  after this one committed (or rolled back, giving the position back).
  Positions therefore become visible in order: whoever sees N sees every
  position below it.
- **A reader checks it.** The head is read before the events: the first event
  after cursor N must be N + 1, or, when none is left below the head, the
  events were swept: 410, never a silent skip. A page also stops at a hole.
- **Exactly once.** The outbox's inbox commits with the row
  (`ctx.processInTransaction`), and the row's id is the outbox message's.

Proved by `feed.e2e-spec.ts`: writers whose transactions start in one order and
take and hold positions in another, with a reader polling throughout that must
see a gap-free sequence it never has to go back on.

### Why the counter is locked in the feed's writer, not the change's

Locking a per-tenant row in the transaction of the change itself would number
events in the exact commit order of the changes, but would serialize every
write of a tenant that publishes a public event (every record write), from
the publish to the commit, with the deadlocks of a hot row. Here only the
feed's own appends wait on one another, in the worker, away from requests.
The cost: an event reaches the feed about a second after its commit (the
outbox relay), and the feed's order is the order events reached it. Events of
one key (one record) keep the order they were published in, as the outbox
delivers them; events of different keys may be a relay batch apart from their
commit order. A client catches up correctly either way: none is skipped, none
repeated.

## Retention

`FeedRetentionJob`, every night at 04:50 UTC on one instance, tenant by tenant:
the events published more than FEED_RETENTION_DAYS ago go. Only a prefix of
positions is deleted (up to the last old one), so no hole opens in what is
kept. A tenant's erasure takes its feed with it (the tables are the tenant's);
an erased person's records stay in their old events until the sweep: 14 days
with the default (iam/personal-data, "How long erased data lingers").

## Configuration

- `FEED_RETENTION_DAYS` (14): how long an offline client can catch up.

## Tables

`feed_events` (`id`, `position`, `type`, `data`, `occurred_at`; unique
`tenant_id, position`) and `feed_heads` (one row per tenant), both tenant
tables. A tenant moved to its own server (tenant-move) takes them with it.

## Not covered

- No push: a client polls. Realtime could tell it the feed moved.
- No "start from now": a new client reads from the oldest event kept, or
  takes `nextCursor` from an empty last page.

Remove: `pnpm module:remove feed` ([removing-a-module](../../../../../docs/removing-a-module.md)).
