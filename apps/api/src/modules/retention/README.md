# modules/retention

Personal data is not kept forever. A module that owns such data declares
how its records age; a tenant turns the rule on; a nightly job purges or
anonymises what is old, never what a legal hold (iam/holds) keeps.

## Declaring a rule

In the owning module's imports:

```ts
RetentionModule.forFeature({
  name: 'note', // the route key
  label: 'Notes',
  subject: 'Note', // the permission subject, what a hold names
  table: notes, // a tenant table
  ageColumn: notes.createdAt, // what dates a record
  action: 'purge', // or 'anonymise'
  defaultDays: 730,
  minDays: 30,
});
```

- `purge` deletes the rows, after `RecordPurges.forget()` has asked every
  provider marked `@RecordPurge({ subject? })` to remove what refers to
  them (comments, tags: tables without a foreign key to the record). A row
  that another one requires (a foreign key that is `restrict`, or not null
  without `cascade`) stays until that one is gone; the others go. A
  reference that may be empty is emptied for you only when it is a record's
  own (`field.ref()`, modules/records). In a table of your own, give the
  foreign key `cascade` or `restrict`, or empty it in a `@RecordPurge()`
  provider: PostgreSQL refuses the whole batch otherwise, every night.
- `anonymise` keeps the rows and overwrites what identifies a person:
  `anonymise: { set: { email: null }, pending: isNotNull(t.email) }`.
  `pending` is the condition of a row not yet anonymised, so each row is
  written once.
- `where` limits which rows are ever due (a closed record, say).
- `ageColumn` needs an index on `(tenant_id, <it>)`. A run takes the oldest
  500 at a time; without the index each batch reads the whole table, which on
  a large one is past the statement timeout. The app names such a rule in a
  warning when it starts. A record's `createdAt` and its `.sortable()` dates
  have theirs; in a table of your own, declare it. For a rule with a `where`,
  an index of only those rows is enough, and smaller:
  ``index(…).on(t.tenantId, t.closedAt).where(sql`${t.status} = 'closed'`)``.
  Its condition is the rule's, or a part of it: the warning compares the two
  as they are written.
- `unitColumn` (e.g. `notes.unitId`) lets a tenant override the rule per
  organizational unit: the unit itself, not its sub-units (a row of a
  sub-unit falls under the tenant's rule, or its own unit's override).
  `forRecord()` fills it in automatically when the record has
  `unit: true | 'fromRequest'`. Overridden units follow their own policy (or
  are spared when `enabled: false`); the tenant's default rule applies only
  to rows outside overridden units, and a preview of a unit without an
  override uses its days.
- `files: [notes.fileKey]` names the text columns holding the key of a
  stored file (modules/storage). A file goes once no row of the table names
  it any more, whether purged or anonymised by a `set` that empties the
  column; a key another row still names (a young or held one) stays. The
  batch emits `retention.files-released` (`RETENTION_EVENTS`, in-process, in
  its transaction); modules/storage releases the tenant's own keys through
  `StoredFiles`, deleted after the commit: a batch that rolls back keeps
  them, and its job is retried. Keys shared with another table's rows are
  not looked for: such a module removes them in a `@RecordPurge()` of its own.

A declared rule **does nothing** until a tenant turns it on. Rules are found
at startup (`RetentionRules`); a duplicate name, an anonymising rule without
`anonymise`, or a default below `minDays` fails the start.

### A record's rule

`RetentionModule.forRecord(RECORD, table, { defaultDays, minDays?, label?, ageColumn?, where? })` declares a purging rule named by the record's path, dated by `createdAt` unless `ageColumn` says otherwise. The records module's purge removes what the record's add-ons keep (their `purged` hook) and empties optional references; never a held record, nor one that another record requires (a `ref` field that isn't optional). Retention takes the declaration only structurally (`{ subject, path }`): records already import this module.

## Routes (`Access.manageRetention`)

- `GET /v1/retention/rules`: the rules with the tenant's choice and last run
  (`supportsUnits` tells whether per-unit overrides are available).
- `PUT /v1/retention/rules/{name}` `{ enabled, days? }`: days not below
  `minDays`; audited `retention.policy-changed` (from, to).
- `GET /v1/retention/rules/{name}/units`, `PUT /v1/retention/rules/{name}/units/{unitId}`
  `{ enabled, days? }`, `DELETE /v1/retention/rules/{name}/units/{unitId}`:
  per-unit overrides on rules declaring `unitColumn`; audited
  `retention.unit-policy-changed` and `retention.unit-policy-removed`.
- `GET /v1/retention/rules/{name}/preview?days=&unitId=`: a dry run. How many
  records a run would take now (`due`), how many a legal hold keeps (`held`)
  and how many another record requires (`referenced`). Changes nothing.

## The job

Never in a request. `RetentionScheduler` runs every night at 04:10 UTC on one
instance and, for every tenant (deactivated ones too) and each enabled rule,
queues a job on the `retention` queue. `RetentionProcessor` handles one batch
of 500 rows in the tenant's scope as `system:retention` and queues the next
while a batch comes back full:

- the batch's SQL leaves out held records (`notHeld()`) and those another
  row requires (read from the tables' foreign keys), and the rows are locked
  (`FOR UPDATE SKIP LOCKED`);
- each batch is one transaction with its audit entry, `retention.purged` or
  `retention.anonymised` (`rule`, `ids`, `retentionDays`), in the tenant's log;
- resumable: a handled row leaves the rule's condition, so a job that dies is
  retried and the next night finds what is left;
- the policy keeps `lastRunAt` and `lastCount`; when a hold or another
  record keeps due rows the first batch logs how many;
- a batch's job id is its tenant, rule, night (UTC day) and place in the run
  (`onceJob()`): the scheduler run again that night, or a batch retried after
  it queued its next, queues nothing new.

A hold placed while a batch's transaction runs applies from the next batch.

## Not covered

Audit entries, revisions and exports are not reached by rules yet, nor
stored files a rule's table does not name (`files`). The audit log, the
revisions and the usage history have their own
(`AUDIT_RETENTION_DAYS`, `REVISIONS_RETENTION_DAYS`, `USAGE_RETENTION_DAYS`). Recently
opened records and similar per-person history have fixed lifetimes of their
own.

## Tests

`retention.e2e-spec.ts`, `retention.rules.spec.ts`; fixture
`test/fixtures/retention/retention-items.ts`.

Add-on: `pnpm feature:add --addons retention` ([adding-a-feature](../../../../../docs/adding-a-feature.md), `retention.addon.js`): records purged after the days a tenant sets.

Remove: `pnpm module:remove retention` ([removing-a-module](../../../../../docs/removing-a-module.md)).
