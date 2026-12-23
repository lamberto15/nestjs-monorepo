# modules/bulk

Act on many records of one type at once: delete, restore or change. Each
item goes through the record's own store (`RecordStore`), as its routes do:
the policy check, the field-level check, the add-ons' hooks, legal holds, the
record's audit entry and domain event. An item that fails does not stop the
others.

## Turning it on

In the feature module's imports: `BulkModule.forRecord(ITEM)`. The record's
list description then says `capabilities.bulk`. Needs `QueuesModule` and
Redis. `restore` is offered only with a recycle bin.

Bulk goes past the feature's service. A rule written there ("a record in use
can't be deleted") holds on the record's own routes and not here: before you
turn bulk on, move it to a hook, which both run
(`deleting` or `updating` of a `@RecordExtension()`:
[modules/records](../records/README.md), "Hooks").

## Routes

- `POST /v1/<path>/bulk` `{ action, ids | filter, input? }`: `action` is
  `delete`, `restore` or `update`; `ids` are 1 to 500 record ids, `filter`
  the list route's own filters, `custom.<key>` too
  (`{ "status": "draft", "title.startsWith": "Old" }`, at least one; `limit`,
  `sort`, `deleted`… are refused); `input` is the record's PATCH body, its
  add-ons' keys too (`custom`; `update` only): a key it does not take is
  refused by its name, never dropped. Idempotent as the record's
  create is. Up to `BULK_SYNC_LIMIT` ids (100) answer `200 { done, failed,
skipped, results }`, one result per id in the order sent; more ids, and every
  filter, are a job: `202 { id, status: 'queued' }`.
- `GET /v1/bulk` (`?status=`, `?kind=`, cursor) and `GET /v1/bulk/{id}`: the
  runs you queued in this tenant, with progress (after every group of 100 items), times and
  result (10 000 item results kept; counts exact). Only the principal who
  started a run sees it; kept 7 days.
- `POST /v1/bulk/{id}/cancel` cancels a run of yours and answers with it. One
  that waits reads `cancelled` from then on and changes nothing. One that runs
  is ended by its worker before the next group of 100: what is done stays done,
  `result` counts it, and the run reads `cancelled`. One that has ended stays
  as it is.

Errors: `validation_failed`, `bulk_too_many`, `forbidden` (no permission for
the action at all), `field_forbidden` (a filter on a field hidden from you).
A failed item carries the code its own route would answer
(`legal_hold`, `record_referenced`, `field_forbidden`…); an id that is missing
or not yours is `skipped` (`not_found`).

## In the web app

`pnpm feature:add` with this add-on writes a list with checkboxes: the ticked
rows, or everything the filter matches, are deleted, or restored in the recycle
bin. A run's dialog shows its progress, with Cancel; "Downloads & jobs" lists
the runs. For a page of your own, and for a change (`update`, with its
`input`), give `useBulkActions()`
(`apps/web/src/features/bulk/use-bulk-actions.tsx`) the actions, its `render`
to `ListPage` as `bulkActions`, and put its `dialogs` beside the list.

## How it works

`BulkService` checks the action's permission, parses the selection and
input (again in the worker), selects the records the principal may act on in
SQL (`access.sqlFilter()`, keyset by id), and calls the store per record. The
records are written in groups of 100 (`BULK_GROUP`), one transaction per group
and a savepoint per record: one commit per group, and a record that fails
(a 4xx) rolls back alone and is reported with its reason while the group goes
on. Each record keeps its own audit entry and domain event, written in its
group's transaction. A database error rolls back its whole group and stops the
run; earlier groups stay done. Jobs run on the `bulk` queue (one attempt, never
retried blindly; a lost worker fails the run, items done stay done). The
principal is checked again when the job starts. Audit: `bulk.started` (the
run's one line in the log, `targetId` the run id), then each record's own
entry and `bulk.finished` (or `bulk.failed`, with its reason, when a
queued run fails for good), all carrying the run id (`runId`, from
`inAuditRun()`); a cancelled run has `bulk.cancelled` too, and ends with
`bulk.finished`. Realtime: `bulk.progress`, `bulk.finished`, `bulk.failed`.
A watcher of changed records hears once per run (`record.bulk-changed`),
linking to the record list filtered by `?bulkRun=<id>`, which every record
list takes.

Limit: for the same reason, a field the feature's service derives (a read-only
one) is not recomputed by an `update`.

Variable: `BULK_SYNC_LIMIT` (bulk.config.ts).

Add-on: `pnpm feature:add --addons bulk` ([adding-a-feature](../../../../../docs/adding-a-feature.md), `bulk.addon.js`): delete, restore or change many at once.

Remove: `pnpm module:remove bulk` ([removing-a-module](../../../../../docs/removing-a-module.md)).
