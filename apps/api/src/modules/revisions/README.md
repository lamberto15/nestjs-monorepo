# Revisions

The history of a record: one revision for each change, with what changed. You can read, compare and restore them.

## What it does

- **A revision is added** after each create (number 1, `changes: null`) and each update.
- **It keeps** the fields a request body may set (`snapshot`) and what changed, from and to (`changes`). Read-only fields are not kept.
- **A write that changes nothing** adds none.
- **A record that existed before** it kept revisions gets revision 1 from its earlier state (`changedBy: unknown`) on its next change.
- **Whoever may read the record** reads its revisions.
- **Hidden fields stay hidden.** They are left out of snapshots, changes and diffs. A revision that changed only such fields is not listed or counted, and its number leaves a gap.
- **A purged record** loses its revisions.

## Use it

Use the generator: `pnpm feature:add <name> --addons revisions` ([adding a feature](../../../../../docs/adding-a-feature.md)). Or add it to the feature's imports. Nothing else changes in the feature.

```ts
imports: [RevisionsModule.forRecord(INVOICE)]
```

```http
GET  /v1/invoices/{id}/revisions?changedBy=user:<id>
GET  /v1/invoices/{id}/revisions/1/diff/3
POST /v1/invoices/{id}/revisions/1/restore
```

## Restoring

A restore sets the fields back as a PATCH would. It runs the same value checks, the policy's `update`, field-level permissions and `If-Match`. It is audited as `<item>.updated` and adds a revision with `restoredFrom`. It answers the record with its ETag. When the record already has those values, nothing is written.

Field by field:

- A field the revision does not hold keeps its value. That covers fields added since, read-only fields (the record's hooks still set them), and add-on fields such as custom fields and tags.
- A field the record no longer has, or that you may not read, is left alone.
- A value the record no longer takes is a 400 `validation_failed` naming the field.
- A field you may not write is a 403 `field_forbidden`.

With either error, nothing is written.

## Routes

A record you may not read is a 404. So is a revision number it lacks, or one you may not see.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/<records>/{id}/revisions` | may read the record | Lists newest first. Filter by `changedBy`, `number`, `createdAt`; cursor pages. |
| `GET /v1/<records>/{id}/revisions/{number}` | may read the record | Shows one. |
| `GET /v1/<records>/{id}/revisions/{a}/diff/{b}` | may read the record | Shows what differs from `a` to `b`, in either order. |
| `POST /v1/<records>/{id}/revisions/{number}/restore` | may update the record | Restores it. 400, 403, 412 `precondition_failed`. |

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `REVISIONS_RETENTION_DAYS` | `365` | Deletes older revisions every night at 03:25 UTC. |

## Limits

- Retention always keeps each record's latest revision, and every revision of a record under a legal hold ([holds](../../iam/holds/README.md)).
- `changedByName` needs [people](../people/README.md); without it, it is null.
- When a person is erased, their revisions stay and `changedBy` becomes `anonymized`. A record under a legal hold keeps it until the hold is released. Revisions are not in the personal data export.

## How it works

Revisions are written in the change's transaction, by one record extension. They are rows of the tenant table `revisions`.

## Remove it

`pnpm module:remove revisions` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). No other module needs to go first. The web app's revisions panel goes with it.
