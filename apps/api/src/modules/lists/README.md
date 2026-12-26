# Lists

Describes each list at runtime, from the same declaration its list route validates with. A generic table builds its filter menus, sorts, column pickers and views from it.

## What it does

- **Which lists:** every record registered with `RecordsModule.forFeature()` (with its add-ons' filters), plus `User`, `Audit` and `SignIn`.
- **Field permissions:** a field you may read on no record is left out.
  - One you may read on some records only has no operators and is not sortable.
  - `search` is false when `q` reads such a field.
- **Add-ons:** `capabilities` maps each add-on's `capability` to its `available()`. Their `describe()` keys are merged at the top level.
- **Views:** `views` come from the record's declaration, checked at startup.
- **Related records:** `related` lists the records whose `ref` field points at this subject, that you may read and filter by that field.
  - A child read through this subject (`readThrough`) is listed for whoever may read this subject.
  - Its `path` is the parent's route (`accounts/{id}/notes`), and `through` carries its fields and columns.
- **Recycle bin:** `recycleBin` is true with `softDelete`, for whoever may `restore` the subject.

## Use it

`ListsModule` is in `app.module.ts`. A record needs nothing more than `forFeature()`.

```http
GET /v1/lists/Invoice
GET /v1/lists/Invoice/options?q=acme
```

Options are for a reference's picker, filter and cells:

- Each item is an id and a title, the same title `?include=` gives ([records, titles](../records/README.md#what-it-does)).
- `q` searches the titles, any case. `id=` names the ids a page holds (20 at most). Send one of them, not both.
- `limit` is 10 by default, 20 at most.
- Only live records you may read. A title is left empty when you may not read the title field everywhere.

Any other parameter is a filter of the record's own list, checked as its list route checks it. `?productId=<id>` offers one product's statuses, for a picker that depends on another field. In the web app:

```tsx
<field.RecordField subject="ProductStatus" filter={{ productId }} disabled={!productId} />
```

An empty filter value is no filter. `disabled` shows the field greyed out until the parent is chosen. Clearing it when its parent changes is the form's job.

## Routes

| Route | Who | Does |
| ----- | --- | ---- |
| `GET /v1/lists/{subject}` | Whoever may read the subject on some record. `User`: whoever may open the access API. `Audit`, `SignIn`: `Access.readAudit` | The list's fields, operators, sorts, search, limits and add-on keys. 404 for an unknown subject, before any permission check; 403 |
| `GET /v1/lists/{subject}/options` | Whoever may read the subject; rows by your read conditions | Ids and titles. 400 `validation_failed`, 403 (`field_forbidden` for a filter on a field you may not read), 404 for a subject that is no record |

## Limits

- `sort`, `cursor`, `page`, `count`, `fields` and `deleted` are refused on options (400).
- Options also answer for a table registered with `tableHolds(…, { anyoneReads: true })` ([fields](../fields/README.md)), to signed-in users and API clients. It takes `q`, `id` and `limit`.

## Remove it

`pnpm module:remove lists` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Remove `mcp`, `favorites` and `views` first. It also refuses while web app files call these routes: change those by hand.
