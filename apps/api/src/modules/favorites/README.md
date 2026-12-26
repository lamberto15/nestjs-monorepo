# Favorites

People pin the records, pages and saved views they open often. The web app lists them in the sidebar, in their order.

## What it does

- **Your own alone:** nobody else sees them, and nothing is audited.
- **Three kinds:** a record, a page of the app, or a saved view.
- **Permissions:** a record is pinned only if you can read it, else 404. Its feature must have opted in.
- **Views:** a saved view is pinned only if you see it (404 otherwise). `subject` is the list page it opens on.
- **The list hides** what you can no longer read or see, and deleted views.
- **Records:** `?include=favorite` gives your favorite's id for the record, or null. It is outside the `ETag`.
- **Cleanup:** favorites of records deleted for good are removed. A merge moves them to the surviving record.
- **Data:** yours are in your account data export (`favorites`) and deleted with your account.

## Use it

Generate a feature with it:

```bash
pnpm feature:add <name> --addons favorites
```

Or add it to a feature module's imports ([writing an add-on](../records/README.md#writing-an-add-on)). The record's table and bodies are not touched.

```ts
import { FavoritesModule } from '../../modules/favorites/favorites.module.js';

FavoritesModule.forRecord(INVOICE),
```

```http
POST /v1/favorites
{ "kind": "record", "subject": "Invoice", "target": "<id>", "label": "Q4 invoice" }
{ "kind": "page", "target": "/invoices", "label": "Invoices" }
{ "kind": "view", "subject": "/invoices", "target": "<view id>", "label": "My drafts" }
```

Each line is one body.

## Routes

| Route | Who | Does |
| ----- | --- | ---- |
| `GET /v1/favorites` | Anyone signed in | Yours, in your order |
| `POST /v1/favorites` | Anyone signed in | Pins one last. 404 if you may not see it, 409 `favorite_exists`, 400 past the maximum |
| `PUT /v1/favorites/order` | Anyone signed in | `{ ids }`: every favorite once, in the new order; else 400 |
| `DELETE /v1/favorites/{id}` | Anyone signed in | Unpins one of yours; else 404 |

## Limits

- At most 50 per person and tenant.
- A page is not checked: the app's menu gates pages.

## Remove it

`pnpm module:remove favorites` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Nothing must go first. The `favorites` table stays unless you pass `--drop-tables`.
