# modules/merge

Find records that are likely the same, then merge one into the other: the
survivor keeps its id and takes the values you choose from the duplicate, the
records referring to the duplicate point at the survivor, and the duplicate
goes to the recycle bin (restore it to undo; there is no automatic unmerge).

## Turning it on

`MergeModule.forRecord(ITEM, { duplicates: [['email'], ['firstName', 'lastName']] })`
in the feature module's imports. The record needs `softDelete`. A rule is
the fields that must all match (text without case or surrounding spaces,
others exactly; no money or JSON). Left out: the record's first string field
alone. The list description says `capabilities.merge`.

Declare the string fields of the rules `.matchable()` (modules/fields) and run
`pnpm --filter api db:generate`: the lookup then seeks an index. A generated
feature has one rule, its title (the first required string field), with that
index, and its form sends the title to be warned (`DuplicatesWarning`). A
hand-written record, and rules of your own, need both for each of their
fields. One rule without an index is enough for every lookup to read all the
tenant's records.

## Routes

| Route                                                          | Does                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------- |
| `POST /v1/<path>/duplicates` `{ values, excludeId? }`          | the records those values would duplicate (before a create or PATCH) |
| `GET /v1/<path>/{id}/duplicates`                               | a record's likely duplicates                                        |
| `POST /v1/<path>/{id}/merge/preview` `{ duplicateId, fields }` | what the merge would do; changes nothing                            |
| `POST /v1/<path>/{id}/merge`                                   | the merge; answers the survivor                                     |

`{id}` is the survivor; `fields` maps a field to `duplicate` to take its value
(the rest keep the survivor's), a custom field by its list name, `custom.<key>`.
The preview's `fields` are those you may choose, each with both values and
whether they differ, a custom field with its `label` too (not a required one
the duplicate has no value for). Lists are
`{ items: [{ id, matched, record }] }`, newest first, at most 20.

## Checks

Only records you may read, matched only by fields you may read. Merging takes
updating the survivor and deleting the duplicate, choosing only fields you may
read on both and change on the survivor (403 `field_forbidden`), and changing
every record referring to the duplicate, in the bin too, and its reference
field on every one of them (403 `merge_references_forbidden`). The references
move by one update per relation: the referring records' own hooks, audit
entries and events don't run; the merge's audit entry lists them. A duplicate under a legal hold stays (409
`legal_hold`); a hook refusing the write (an approval pending, a custom value
its field's rules refuse by now) refuses the
merge; the survivor cannot end up referring to itself (422 `merge_self_reference`,
`merge_same_record`).

## What happens

In one transaction: the references (the record's `ref` fields, in the bin too)
are repointed; the duplicate is deleted and the survivor updated through the
record's store (their hooks, audit entries, events); each add-on's
`merged({ from, to, by })` hook moves what it keeps about the duplicate
(`store.merged()`); `<item>.merged` is audited with what moved.

**What stays with the duplicate:** its approvals, its acknowledgments, its
revisions and the values of its switched-off custom fields. The survivor never
gets them: they wait with the duplicate in the recycle bin, and are deleted
with it when it is purged. Its share links stop opening at the merge (they open
again if it is restored).

## How other add-ons take part

A record's add-on (tags, comments, attachments, documents, watchers,
favorites) moves its rows in the merge's transaction with the
`merged({ from, to, by })` hook of `RecordHooks` (modules/records). A module that is not one of the record's
add-ons listens to the domain event `<item>.merged`
`{ subject, id (survivor), duplicateId, by }`, published in the transaction
(`mergeEvents(record).merged`, core/outbox) and delivered after the commit,
with no import of this module:

```ts
@OnDomainEvent(defineEvent<{ subject: string; id: string; duplicateId: string }>('invoice.merged'), { consumer: 'reports-merge' })
async merged({ id, duplicateId }) { /* update … set recordId = id where recordId = duplicateId */ }
```

The event has its own key, so it is not queued behind the record's other events.

An add-on whose values a person chooses between (custom fields) names them with
the `mergeFields()` hook: the preview lists them after the record's own fields,
and the survivor's update sets those taken.

Add-on: `pnpm feature:add --addons merge` ([adding-a-feature](../../../../../docs/adding-a-feature.md), `merge.addon.js`): find duplicates and merge them (needs the recycle bin).

Remove: `pnpm module:remove merge` ([removing-a-module](../../../../../docs/removing-a-module.md)).
