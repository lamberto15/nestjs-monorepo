# Retention

Stops personal data being kept forever. A module declares how its records age, a tenant turns the rule on, and a nightly job purges or anonymises what is old.

## What it does

- **A declared rule does nothing** until a tenant turns it on.
- **Old records are purged or anonymised** every night, never in a request.
- **A legal hold** ([holds](../../iam/holds/README.md)) keeps its records.
- **A record another one requires** stays until that one is gone. The others go.
- **A tenant can preview** a run before turning a rule on.
- **A unit can override** the rule, on rules that support it. The web app's Data retention page adds, changes and removes overrides.
- **Every batch is audited** in the tenant's log: `retention.purged` or `retention.anonymised`, with the rule, ids and days.

## Use it

### A record's rule

For a record, use the generator: `pnpm feature:add <name> --addons retention` ([adding a feature](../../../../../docs/adding-a-feature.md)). Or add this to the feature's imports:

```ts
imports: [RetentionModule.forRecord(INVOICE, invoices, { defaultDays: 2555, minDays: 365 })]
```

This rule purges. It is named by the record's path and dated by `createdAt`. You may also set `label`, `ageColumn`, `where` and the other fields below, except `action`. For your own table, or to anonymise, declare the rule yourself.

## Declaring a rule

```ts
import { RetentionModule } from '../../modules/retention/retention.module.js';

imports: [
  RetentionModule.forFeature({
    name: 'note', // the route key
    label: 'Notes',
    subject: 'Note', // the permission subject, what a hold names
    table: notes, // a tenant table with an `id`
    ageColumn: notes.createdAt, // what dates a record
    action: 'purge', // or 'anonymise'
    defaultDays: 730,
    minDays: 30,
  }),
]
```

| Field | Means |
| --- | --- |
| `action: 'purge'` | Deletes the rows, after `@RecordPurge()` providers remove what refers to them. |
| `action: 'anonymise'` | Keeps the rows. Needs `anonymise: { set: { email: null }, pending: isNotNull(notes.email) }`. `pending` picks rows not yet anonymised. |
| `where` | Limits which rows are ever due (closed records, say). |
| `unitColumn` | Allows per-unit overrides. `forRecord()` sets it when the table has `unitId`. |
| `files` | Text columns holding the key of a stored file. |

The app fails to start on a duplicate name, an anonymising rule without `anonymise`, a `defaultDays` below `minDays`, or a `files` or `unitColumn` from another table.

**Index the age column.** `ageColumn` needs an index on `(tenant_id, <it>)`. A batch takes the oldest 500 rows. Without the index each batch reads the whole table, which on a large one passes the statement timeout.

- The app warns at start, naming the rule.
- A record's `createdAt` and its `.sortable()` dates are indexed already. In your own table, declare the index.
- With a `where`, a smaller partial index is enough: ``index(…).on(t.tenantId, t.closedAt).where(sql`${t.status} = 'closed'`)``. Write its condition as the rule's, or a part of it: the warning compares them as written.

**Foreign keys.** A row another one requires (`restrict`, or not null without `cascade`) stays. An optional reference is emptied for you only when it is a record's own `field.ref()`. In your own table, give the foreign key `cascade` or `restrict`, or empty it in a `@RecordPurge()` provider. Otherwise PostgreSQL refuses the whole batch, every night.

**Data kept elsewhere.** A provider marked `@RecordPurge()` (every subject) or `@RecordPurge({ subject: 'Note' })` implements `forget(subject, recordIds)`. It runs in the purge's transaction.

**Files.** A file goes once no row of the table names it, whether the row was purged or a `set` emptied the column. The batch emits `retention.files-released` (`RETENTION_EVENTS`), and [storage](../storage/README.md) deletes the tenant's own files after the commit. Keys shared with another table's rows are not looked for: remove those in a `@RecordPurge()` of your own.

**Per unit.** An override covers the unit itself, not its sub-units. Units with an override follow it, or are spared when `enabled: false`. The tenant's rule covers the rest. Turning it off doesn't stop a unit whose own override is enabled.

## Routes

Who: a user with `Access.manageRetention`. An unknown rule is a 404.

| Route | Does |
| --- | --- |
| `GET /v1/retention/rules` | Lists rules with the tenant's choice, last run and `supportsUnits`. |
| `PUT /v1/retention/rules/{name}` | `{ enabled, days? }`. 400 `validation_failed` below `minDays`. Audited `retention.policy-changed`. |
| `GET /v1/retention/rules/{name}/preview` | Counts `due`, `held` and `referenced` records, for `?days=` and `?unitId=`. Changes nothing. |
| `GET /v1/retention/rules/{name}/units` | Lists unit overrides. 400 `retention_units_unsupported`. |
| `PUT /v1/retention/rules/{name}/units/{unitId}` | Sets an override. 422 `unit_not_found`. Audited `retention.unit-policy-changed`. |
| `DELETE /v1/retention/rules/{name}/units/{unitId}` | Removes it. 404 if there is none. Audited `retention.unit-policy-removed`. |

## Limits

- Runs nightly at 04:10 UTC, for every tenant, deactivated ones too. A new choice takes effect then.
- `days` is at most 36,500.
- Audit entries, revisions and exports are not reached by rules, nor stored files that `files` does not name. Audit, revisions and usage history have their own settings (`AUDIT_RETENTION_DAYS`, `REVISIONS_RETENTION_DAYS`, `USAGE_RETENTION_DAYS`).
- Recently opened records have a fixed lifetime of their own.
- A hold placed while a batch runs applies from the next batch.

## How it works

The nightly scheduler queues one job per tenant and enabled rule on the `retention` queue. The worker purges 500 rows as `system:retention`, then queues the next batch while batches come back full. Each batch locks its rows and is one transaction with its audit entry. A job that dies is retried. Running the scheduler twice in a night queues nothing new.

## Remove it

`pnpm module:remove retention` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). [records](../records/README.md), [forms](../forms/README.md) and [storage](../storage/README.md) use it, so they go first. With all that depends on records, that is most modules; the dry run prints the order.
