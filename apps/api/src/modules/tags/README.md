# Tags

Labels on records, and filters by them. Administrators define the tags; whoever may change a record sets its tags.

## What it does

- **Per subject:** a tag belongs to one kind of record. Its name is unique there, whatever its case.
- **On the record:** `tags`, part of its `ETag`.
- **On the list:** `?tag=<id>` and `?tag.in=<id>,<id>`. The list description has `capabilities.tags`.
- **Own tables:** `tags` and `record_tags`. The record's table is not touched.
- **Cleanup:** links of records deleted for good are removed. A merge gives the survivor the duplicate's tags too.
- **Audit:** `tag.created|updated|deleted`; a record's set as `tags.changed` (from, to, added, removed), only when it changed.

## Use it

Generate a feature with it:

```bash
pnpm feature:add <name> --addons tags
```

Or add it by hand: the import in the feature module, and the response shape in its schemas ([writing an add-on](../records/README.md#writing-an-add-on)).

```ts
import { TagsModule } from '../../modules/tags/tags.module.js';
import { TAGS_RESPONSE } from '../../modules/tags/tags.schemas.js';

TagsModule.forRecord(INVOICE), // in the module's imports
recordSchemas(INVOICE, { response: TAGS_RESPONSE }); // in invoice.schemas.ts
```

The `/v1/tags` routes load with the first `forRecord()`.

```http
POST /v1/tags
{ "subject": "Invoice", "name": "Urgent", "color": "#ff0000" }

PUT /v1/invoices/{id}/tags
{ "tagIds": ["<tag id>"] }
```

## From other modules

`TagsModule` exports `TagsService` and `TagsRegistry`. `TagsService` has:

- `tagsOf(subject, recordIds)`;
- `setTags(principal, subject, recordId, tagIds)`, which replaces the set;
- `addTag(principal, subject, recordId, tagId)`, which keeps the others.

Neither write checks the record's permission: check it first.

Automations get an `addTag` action (`{ tagId }`, a tag of the subject), for records that take tags. It needs `update` on the record and keeps the tags it has. Tags declares it with `@AutomationAction`, so automations never import tags.

## Routes

| Route | Who | Does |
| ----- | --- | ---- |
| `GET /v1/tags` | Anyone signed in | Newest first, cursor pages; `?subject=`, `?name=` (any case), `?name.contains=`, `?sort=name`. Each has `usageCount` |
| `POST /v1/tags` | `Access.manageTags` | `{ subject, name, color?, description? }`. 409 `tag_taken`; 400 for a subject that takes no tags |
| `PATCH /v1/tags/{id}` | `Access.manageTags` | Rename, recolor (`#rrggbb`) or describe; `null` clears color and description. 404, 409 `tag_taken` |
| `DELETE /v1/tags/{id}` | `Access.manageTags` | Every record loses the tag. 404 |
| `PUT /v1/<records>/{id}/tags` | May update the record | Replaces its set, `[]` removes all; answers `{ items }`. 400 names each id (`tagIds.1`) that is not a tag of the subject; 404, 403 |

## Limits

- A record takes at most 50 tags: a `PUT` or `addTag` past that is a 400 `validation_failed`. A merge keeps both records' tags, so it may go past that.
- A name is at most 100 characters, a description 500.

## Remove it

`pnpm module:remove tags` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Nothing must go first. Its tables stay unless you pass `--drop-tables`.
