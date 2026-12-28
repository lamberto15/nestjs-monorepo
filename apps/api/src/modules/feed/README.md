# Event feed

A tenant's domain events, read after a cursor. A client that was offline asks for what came after the last event it handled, and misses none.

## What it does

- **Events:** the public events of the [webhooks](../webhooks/README.md) catalog, and only those.
- **Per reader:** you see an event only if you may `read` its subject, without the fields you may not read. A deletion is judged by the record as it was.
- **No gaps:** an event never appears behind a cursor you already hold, even if its change committed late.
- **Delay:** an event reaches the feed about a second after its commit.
- **Order:** events of one record keep their publish order. Events of different records may differ slightly from commit order.
- **Retention:** every night at 04:50 UTC, events older than `FEED_RETENTION_DAYS` are deleted, oldest first.

## Use it

Publish an event as public, once, and it is in the feed. A record feature does it with:

```ts
imports: [WebhooksModule.forRecord(INVOICE)];
```

Other events use `WebhooksModule.forFeature()` ([webhooks](../webhooks/README.md)). Set `feed: false` on an event to keep it out.

Read the feed, then pass `nextCursor` back:

```http
GET /v1/feed?cursor=41&limit=50

200 {
  "items": [{ "id": "…", "cursor": "42", "type": "invoice.created", "subject": "Invoice", "occurredAt": "…", "data": {} }],
  "nextCursor": "42",
  "hasMore": false
}
```

- Items come oldest first. Without `cursor`, you start at the oldest event kept.
- `nextCursor` is never null. It also moves past events you may not read.
- `hasMore: true`: read again at once, even if the page is short or empty. `false`: you are caught up, poll later.

Another module can serve a slice of the feed: import `FeedModule` and call `FeedService.read(principal, query, { types })`.

`GET /v1/webhook-event-types` lists the event types.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/feed` | Anyone signed in | Events after `cursor`. 400 `validation_failed` (malformed query), 400 `feed_cursor_unknown` (past the end of this tenant's feed), 410 `feed_cursor_expired`. |

On 410, reload what you show from the lists, then read without a cursor.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `FEED_RETENTION_DAYS` | `14` | How long an offline client can catch up, at least 1. |

## Limits

- `limit` is 50 by default and at most 100.
- There is no push. Clients poll.
- There is no "start from now". A new client reads from the oldest event kept.
- An event addressed to one API client (`to`) is not in the feed.
- An erased person's records stay in old events until retention removes them. Erasing a tenant removes its feed.

## How it works

- The tenant tables are `feed_events` and `feed_heads`. A tenant moved to its own server takes them along.
- The worker appends each event once, in the tenant, taking the next position from the tenant's `feed_heads` row.
- That row stays locked until the commit, so positions become visible in order. They are 1, 2, 3 with no gap.
- A tenant's feed therefore takes one transaction at a time. What arrives while a worker writes one goes together in its next, up to 100 events; if one of them fails, each is written alone and only that one is tried again.
- A reader checks that the first event after cursor N is N + 1. If it was deleted, the answer is 410, never a silent skip.
- Numbering in the change's own transaction was not done: it would serialize every record write of a tenant.

## Remove it

`pnpm module:remove feed` (a dry run; `--apply` does it). Nothing needs to go first, and its tables are kept unless you pass `--drop-tables` ([removing a module](../../../../../docs/removing-a-module.md)).
