# Merge

Finds records that are likely the same, then merges one into the other. The survivor keeps its id and takes the values you choose from the duplicate.

## What it does

- **References move.** Records that referred to the duplicate point at the survivor, those in the recycle bin too.
- **The duplicate goes to the recycle bin.** Restore it if you need it back. There is no automatic unmerge.
- **All or nothing.** The merge runs in one transaction and is audited as `<item>.merged`.
- **Add-on data moves.** Tags, comments, attachments, documents, watchers and favorites go to the survivor.
- **Some things stay with the duplicate:** its approvals, acknowledgments, revisions and the values of switched-off custom fields. They are deleted when it is purged.
- **Its share links stop opening.** They open again if it is restored.
- **A preview** shows what the merge would do, and changes nothing.

## Use it

```bash
pnpm feature:add invoices --addons merge
```

The generator needs the recycle bin and a required string field. It adds one rule on that field, with its index, and the web form warns about duplicates.

By hand:

```ts
import { MergeModule } from '../../modules/merge/merge.module.js';

// In the feature module's imports:
MergeModule.forRecord(INVOICE, {
  duplicates: [['email'], ['firstName', 'lastName']],
});
```

- The record needs `softDelete`.
- A rule is a set of fields that must all match. Text ignores case and surrounding spaces; other values match exactly. No money or JSON.
- With no `duplicates`, the rule is the record's first string field.
- Declare the rules' string fields `.matchable()` ([fields](../fields/README.md)) and run `pnpm --filter api db:generate`, so lookups use an index.
- A hand-written record, or your own rule, needs that for each field. The web form's warning (`DuplicatesWarning`) must send the same fields.
- `GET /v1/lists/{subject}` reports `capabilities.merge`.

Find duplicates, then merge one:

```bash
curl -X POST http://localhost:3000/v1/invoices/duplicates \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{ "values": { "email": "ana@example.com" } }'

curl -X POST http://localhost:3000/v1/invoices/$SURVIVOR/merge \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{ \"duplicateId\": \"$DUPLICATE\", \"fields\": { \"title\": \"duplicate\" } }"
```

## Routes

`{id}` is the survivor.

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/<records>/duplicates` | Read | `{ values, excludeId? }`: the records those values would duplicate, before a create or PATCH. |
| `GET /v1/<records>/{id}/duplicates` | Read the record | Its likely duplicates. 404. |
| `POST /v1/<records>/{id}/merge/preview` | See [Who may merge](#who-may-merge) | `{ duplicateId, fields }`: what the merge would do. |
| `POST /v1/<records>/{id}/merge` | See [Who may merge](#who-may-merge) | Merges and answers the survivor. |

- Both lists are `{ items: [{ id, matched, record }] }`, newest first, at most 20.
- `fields` maps a field to `duplicate` to take its value. The rest keep the survivor's. A custom field is named `custom.<key>`.
- The preview's `fields` are those you may choose, each with both values and whether they differ. A custom field also has its `label`.
- A required custom field is not listed when the duplicate has no value for it.

## Who may merge

You see only records you may read, matched only by fields you may read. A merge takes all of these:

| You need to | Else |
| --- | --- |
| Update the survivor and delete the duplicate | 403 |
| Read each chosen field on both, and change it on the survivor | 403 `field_forbidden` |
| Change every record that refers to the duplicate, and its reference field on each | 403 `merge_references_forbidden` |

The merge is also refused:

- 409 `legal_hold`: the duplicate is under a legal hold.
- 409: a hook refuses a write (an approval pending), or a unique value another record holds.
- 400 `validation_failed`: a chosen custom value that its field's rules no longer take.
- 422 `merge_same_record` or `merge_self_reference`: the same record twice, or the survivor would refer to itself.

## How other add-ons take part

A record's add-on moves its rows in the merge's transaction, with the `merged({ from, to, by })` hook of `RecordHooks` ([records](../records/README.md)). An add-on whose values a person chooses between names them with the `mergeFields()` hook.

Another module listens to the domain event `<item>.merged`, `{ subject, id, duplicateId, by }`, where `id` is the survivor. It needs no import of this module:

```ts
import { defineEvent, OnDomainEvent } from '../../core/outbox/events.js';

@OnDomainEvent(defineEvent<{ subject: string; id: string; duplicateId: string }>('invoice.merged'), { consumer: 'reports-merge' })
async merged({ id, duplicateId }: { id: string; duplicateId: string }) {
  // update … set recordId = id where recordId = duplicateId
}
```

The event is published in the transaction and delivered after the commit. It has its own key, so it does not wait behind the record's other events.

## Limits

- The referring records' own hooks, audit entries and events don't run when their reference moves. The merge's audit entry lists them.
- A duplicates list has at most 20 records.
- A rule without an index makes every lookup read all the tenant's records.

## Remove it

`pnpm module:remove merge` is a dry run; `--apply` does it. Nothing has to go first. See [removing a module](../../../../../docs/removing-a-module.md).
