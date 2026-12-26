# Legal holds

Records kept whatever a delete, a retention rule or the recycle bin's purge would do. A hold names a subject (`Invoice`, or `User` for a person) and one record, or every record of the subject.

## What it does

- **A hold with no record** covers every record of the subject in the tenant, also the ones made later.
- **It stays active until released.** Released holds stay in the list as the record of who held what and why.
- **Placing and releasing are audited:** `legal-hold.placed`, `legal-hold.released`.

While a record is held:

- **Deleting it** is a 409 `legal_hold`.
- **Retention** (modules/retention) and the recycle bin's purge (modules/records) skip it.
- **Editing or removing its comments** is the same 409 (modules/comments). So is withdrawing a request to acknowledge it (modules/acknowledgments).
- **Erasing a deleted person** leaves what hangs on it: comments, acknowledgments, who changed it, uploaded files, asked for documents, shared it, and asked for or decided approvals. The night after release, the deletion job erases what no other hold keeps.
- **A person's account is not deleted** while a `User` hold on them is active.
- **The audit log keeps** entries about a held record, and what a held person did.

Deleting a whole tenant ignores holds.

## Use it

```http
POST /v1/legal-holds
{ "subject": "Invoice", "recordId": "<id>", "reason": "Dispute, case 2026-114" }
```

Record features get the delete and purge checks from the records engine. A module of its own does them itself:

```ts
// imports: [HoldsModule]
constructor(private readonly holds: LegalHoldsService) {}

// in the delete's transaction
await this.holds.assertNotHeld('Invoice', [id]); // 409 legal_hold
```

A job that deletes or rewrites for good filters in its SQL, so a held row is never selected:

```ts
import { notHeld } from '../../iam/holds/holds.tables.js';
// .where(and(expired, notHeld('Invoice', invoices.id)))
```

`heldAmong(subject, ids)` returns the held ids. A `@PersonalData()` section puts `notHeld()` in its SQL too ([personal-data](../personal-data/README.md)).

## Routes

All need `Access.manageLegalHolds`, for users only, never while impersonating.

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/legal-holds` | `Access.manageLegalHolds` | place a hold (400 `unknown_subject`) |
| `GET /v1/legal-holds` | `Access.manageLegalHolds` | list; `?active=true`, `?subject=`, `?recordId=` |
| `GET /v1/legal-holds/{id}` | `Access.manageLegalHolds` | one hold |
| `POST /v1/legal-holds/{id}/release` | `Access.manageLegalHolds` | release, with an optional `note` (409 `legal_hold_released`) |

The AI assistant cannot release a hold.

## Limits

- **A subject no module declares** in the permission catalog (`User` aside) is refused: a typo would hold nothing.
- `reason` is required, at most 1000 characters.
- **The record can still change.** Its revisions, when the feature keeps them, all stay.
- **Who a deleted person was is not kept.** Rows name them by id (`user:<id>`), and only approvals and issued PDFs by name too. The account is anonymised. To know who they were, hold the person as well.
- **Their name and address leave the audit log** on deletion; the entries stay under the id.
- **What is only theirs is erased:** that they watched, opened or favorited the record, their notifications and their use of the AI on it.
- **Their working share links** to the record are revoked at once.

## Remove it

`pnpm module:remove holds` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove iam/personal-data, modules/records, retention, comments, attachments and the other modules it names first, so in practice it stays.
