# Presence

Who is viewing or editing a record right now. It is advice, never a lock: the record's `ETag` still guards saves.

## What it does

- **Heartbeat:** a page reports every 15 s. An entry lasts 45 s, so a closed tab drops out by itself.
- **Who may see:** whoever may read the record. Anyone else gets 404.
- **Live updates:** arrivals, departures and mode changes send the [realtime](../realtime/README.md) event `record.presence` `{ subject, recordId }` to those on the record. Then fetch the list. Someone who only closes the tab drops off when their entry expires, with no event.
- **Privacy:** only the name and mode are kept, never what is typed.
- **Redis down:** presence stops, nothing else breaks.

## Use it

Record features have presence already. In the web app, add the indicator to your record page:

```tsx
<PresenceIndicator subject="Invoice" recordId={invoice.id} mode="viewing" />
```

It is exported from `apps/web/src/features/work/presence-indicator.tsx` and shows nothing when you are alone.

A subject that is not a record feature needs a provider marked `@AccessRecordFinder('Invoice')` ([access](../../iam/access/README.md)).

From another client:

```http
PUT /v1/presence/Invoice/{recordId}
{ "mode": "editing" }

200 { "items": [{ "key": "user:…", "name": "Ana", "mode": "editing", "self": true }] }
```

## Routes

`{subject}` is the permission subject, such as `Invoice`.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/presence/{subject}/{recordId}` | Whoever may read the record | Lists who is on it. 404 `not_found`. |
| `PUT /v1/presence/{subject}/{recordId}` | Whoever may read the record | Reports you as `viewing` or `editing` and returns the list. 404 `not_found`. |
| `DELETE /v1/presence/{subject}/{recordId}` | Whoever may read the record | Says you left (204). 404 `not_found`. |

## Limits

- The list holds at most 25 entries.
- `recordId` must be a UUID.
- A missing record, a subject with no finder and a record you may not read all answer the same 404.

## Remove it

`pnpm module:remove presence` (a dry run; `--apply` does it) also removes the web app's indicator. Nothing else needs to go first ([removing a module](../../../../../docs/removing-a-module.md)).
