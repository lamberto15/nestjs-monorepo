# Recent records

The records a person opened lately, newest first, for the web app's "recent" list.

## What it does

- **Bounded:** 20 per person and tenant. The oldest drops out.
- **Short-lived:** nothing older than 30 days is listed. A job deletes old entries every night at 03:40 UTC, on one instance.
- **Your own alone.**
- **Permissions:** a record is noted only if you can read it. The list leaves out what you can no longer read.
- **No field content:** only a pointer and the title the page showed are stored.
- **Noted by the web app:** it sends a `POST`. Reading a record does not note it, so a `GET` is never a write.
- **Records:** nothing is shown on the record. Entries of records deleted for good are removed.
- **Data:** yours are in your account data export (`recents`) and deleted with the account.

## Use it

Generate a feature with it:

```bash
pnpm feature:add <name> --addons recents
```

Or add it to a feature module's imports ([writing an add-on](../records/README.md#writing-an-add-on)):

```ts
import { RecentsModule } from '../../modules/recents/recents.module.js';

RecentsModule.forRecord(INVOICE),
```

```http
POST /v1/recents
{ "subject": "Invoice", "recordId": "<id>", "label": "Q4 invoice" }
```

## Routes

| Route | Who | Does |
| ----- | --- | ---- |
| `GET /v1/recents` | Anyone signed in | Yours, newest first |
| `POST /v1/recents` | Anyone signed in | Notes that you opened a record; again moves it up. 404 when you cannot read it or its feature has not opted in |
| `DELETE /v1/recents/{id}` | Anyone signed in | Removes one of yours; else 404 |
| `DELETE /v1/recents` | Anyone signed in | Clears your history in this tenant |

## Limits

- The 20 entries and 30 days are constants in `recents.schemas.ts`, not settings.
- `label` is 1 to 120 characters.

## Remove it

`pnpm module:remove recents` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Nothing must go first. Its table stays unless you pass `--drop-tables`.
