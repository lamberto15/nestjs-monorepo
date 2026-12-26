# Views

Saved views: a list's filters, sort and columns, kept under a name. They work for every list that `GET /v1/lists/{subject}` describes.

## What it does

- **Every list:** each record's, the users', the audit log's and the sign-ins'. No record opts in.
- **Visibility:**
  - `private` (the default): yours alone.
  - `unit`: shared with a unit you belong to, or any unit with `Access.manageViews` (a manager outside that unit doesn't see it afterwards, unless it is theirs).
  - `tenant`: shared with everyone; needs `Access.manageViews`.
- **Who changes a view:** its owner. A shared view, also a view manager (`Access.manageViews`). Only the owner makes it private.
- **Checked twice:** a view is validated against the list as it is now, when saved and when applied.
  - A bad query or column is a 400 naming `query.<parameter>` or `columns`.
  - A filter, sort or search on a field you may not read is a 403 `field_forbidden`.
  - A column you may not see is left out.
- **Audit:** `view.created|updated|deleted`.
- **Personal data:** your views are in your data export. When your account is deleted, private views go; shared ones stay, owned by `anonymous`.

## Use it

`ViewsModule` is in `app.module.ts`.

```http
POST /v1/views
{ "subject": "Invoice", "name": "My drafts", "query": { "status": "draft", "sort": "-createdAt" } }
```

Then `GET /v1/views/{id}/apply` answers `params` (the query to send to the list route) and the `columns` you may see.

## Routes

Anyone signed in, on the views they see: their own, their units' and the tenant's, of the lists they may read. Any other view is a 404.

| Route | Who | Does |
| ----- | --- | ---- |
| `GET /v1/views` | Anyone signed in | The views you see, newest first; `?subject=`, `?visibility=`, `?name.contains=`, `?sort=name` |
| `POST /v1/views` | Anyone signed in | Saves a view. 400 `validation_failed`, 403, 409 `conflict` (name taken) |
| `GET /v1/views/{id}` | Whoever sees it | One view |
| `GET /v1/views/{id}/apply` | Whoever sees it | `params`, `columns` and `hiddenColumns`. 400 when the list changed, 403 `field_forbidden` |
| `PATCH /v1/views/{id}` | Owner or view manager | Changes what you send, never the list. 400, 403, 409 |
| `DELETE /v1/views/{id}` | Owner or view manager | Deletes it. 403 |

## Limits

- A name is unique per list and place, whatever its case.
- At most 100 views per owner (400). Two saves racing may pass it by one.
- At most 40 query parameters and 100 columns in a view.
- A view holds filters, sort and search only: no paging, `fields`, `deleted`, `lang` or `include`.

## Remove it

`pnpm module:remove views` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Remove `favorites` first. The web app's list page imports the views: edit it by hand. The `saved_views` table stays unless you pass `--drop-tables`.
