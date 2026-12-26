# Bulk operations

Delete, restore or change many records of one type at once. Each item goes through the same checks as on its own routes.

## What it does

- **Each item is checked** as on its own route: policy, field access, add-on hooks, legal holds, audit entry and domain event.
- **One failure does not stop the others.** You get a result per item.
- **Small runs answer in the request.** Larger ones, and every filter, run in the background with progress and Cancel.

## Use it

Generate a feature with it:

```bash
pnpm feature:add invoices --addons bulk
```

### Turning it on

By hand, in the feature module's imports:

```ts
import { BulkModule } from '../../modules/bulk/bulk.module.js';

imports: [BulkModule.forRecord(INVOICE)],
```

The record's list description then says `capabilities.bulk`. It needs `QueuesModule` and Redis. `restore` is offered only with a recycle bin.

**Bulk goes past your feature's service.** A rule written there ("a record in use can't be deleted") does not apply to bulk. Move it to a hook first: `deleting` or `updating` of a `@RecordExtension()`, which both paths run ([records](../records/README.md), "Hooks"). For the same reason, a read-only field your service derives is not recomputed by an `update`.

```http
POST /v1/invoices/bulk
Content-Type: application/json
Idempotency-Key: 6f1c2a9e-bulk-1

{ "action": "delete", "filter": { "status": "draft" } }
```

## In the web app

The generated feature has a list with checkboxes. The ticked rows, or everything the filter matches, are deleted, or restored in the recycle bin. A run's dialog shows progress, with Cancel. "Downloads & jobs" lists the runs.

For your own page, or for `update` with an `input`, give the actions to `useBulkActions()` (`apps/web/src/features/bulk/use-bulk-actions.tsx`). Give its `render` to `ListPage` as `bulkActions`, and put its `dialogs` beside the list.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/<records>/bulk` | the action's permission, then each record | `{ action, ids \| filter, input? }`. 200 with results, or 202 `{ id, status: 'queued' }` |
| `GET /v1/bulk` | the principal who started the runs | your queued runs in this tenant, newest first; `?status=`, `?kind=`, cursor |
| `GET /v1/bulk/{id}` | the principal who started it | progress, times and result |
| `POST /v1/bulk/{id}/cancel` | the principal who started it | cancels it and answers with it |

The body of `POST …/bulk`:

- `action`: `delete`, `restore` or `update`.
- `ids`: 1 to 500 record ids. Or `filter`, not both.
- `filter`: the list route's filters, `custom.<key>` included, at least one. `limit`, `sort` and `deleted` are refused.
- `input`: the record's `PATCH` body, `custom` included, for `update` only. A key it does not take is refused by name, never dropped.

Idempotency works as on the record's create.

Errors: `validation_failed`, `bulk_too_many`, `forbidden` (no permission for the action at all), `field_forbidden` (a filter on a field hidden from you). A failed item carries its route's code (`legal_hold`, `record_referenced`, `field_forbidden`). An id that is missing or not yours is `skipped` (`not_found`).

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `BULK_SYNC_LIMIT` | `100` | Most ids answered in the request itself (1 to 500). |

## Limits

- At most 500 ids in one request. Use a `filter` for more.
- Results of 10 000 items are kept. Counts stay exact.
- Finished runs are kept for 7 days. Runs answered in the request are not listed.
- A filtered page of `GET /v1/bulk` may hold fewer items than `limit`, even none. Follow `nextCursor` until it is null.
- **Cancel:** a waiting run changes nothing. A running one stops before the next group of 100, and what is done stays done. A finished one stays as it is.
- A lost worker fails the run. Items already done stay done. A run is never retried.
- A database error rolls back its whole group and stops the run. Earlier groups stay done.

## Audit and events

- `bulk.started` (`targetId` is the run id), then each record's own entry, then `bulk.finished`, or `bulk.failed` with its reason. All carry `runId`. A cancelled run also has `bulk.cancelled`.
- Realtime: `bulk.progress`, `bulk.finished`, `bulk.failed`.
- A watcher of changed records hears once per run (`record.bulk-changed`). It links to the record list filtered by `?bulkRun=<id>`, which every record list takes.

## How it works

`BulkService` checks the action's permission, then parses the selection and input, again in the worker. It selects the records you may act on in SQL and calls the record store for each. Records are written in groups of 100 (10 when a restore counts against a quota): one transaction per group and a savepoint per record. A record that fails rolls back alone. Runs use the `bulk` queue, and the principal is checked again when the job starts.

## Remove it

`pnpm module:remove bulk` is a dry run, and `--apply` does it. No other module uses it ([removing a module](../../../../../docs/removing-a-module.md)).
