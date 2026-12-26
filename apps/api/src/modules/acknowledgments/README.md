# Acknowledgments

Asks people to confirm they read a version of a record, and records when they did. It is not a signature.

## What it does

- **Who asks:** whoever may change the record asks, reminds, withdraws and sees who answered.
- **Who answers:** only the person asked, who must still read the record. An administrator acting as them cannot (403 `not_while_impersonating`).
- **Versions:** a record starts at version 1 when someone is first asked about it.
  - Each later change of the record or of its files makes a new version.
  - A request for an older version can no longer be answered.
- **Repeats:** asking or acknowledging again changes nothing. A new `dueAt` replaces the old one for those who haven't answered.
- **Answers stay:** an answer can't be withdrawn. While the record is under a legal hold, no request can be.
- **Notifications:** `acknowledgment.requested` and `acknowledgment.reminder`, sent by email at once.
  - They name the record by its title only to who may read that field. `GET /v1/acknowledgments` does the same.
- **Audit:** `acknowledgment.requested|acknowledged|reminded|withdrawn`, on the record.
- **Data:** purging the record removes its rows.
  - A person's requests are in their data export (`acknowledgments`) and deleted with their account.
  - Those of a record under a legal hold are deleted the night after its release.

## Use it

Generate a feature with it:

```bash
pnpm feature:add <name> --addons acknowledgments
```

Or add it to a feature module's imports ([adding a feature](../../../../../docs/adding-a-feature.md)):

```ts
import { AcknowledgmentsModule } from '../../modules/acknowledgments/acknowledgments.module.js';

AcknowledgmentsModule.forRecord(INVOICE),
```

```http
POST /v1/invoices/{id}/acknowledgment-requests
{ "recipients": ["user:<id>"], "dueAt": "2027-01-31T00:00:00Z" }

POST /v1/invoices/{id}/acknowledge
{ "version": 1 }
```

Send the `version` the person read. `GET /v1/acknowledgments` and the notification give it. Left out, the current one is meant.

## Routes

| Route | Who | Does |
| ----- | --- | ---- |
| `GET /v1/acknowledgments` | Anyone signed in | Yours, `?status=pending` (default, current version only) or `acknowledged`, of records you may still read. Newest first, at most 100 |
| `POST /v1/<records>/{id}/acknowledgment-requests` | May update the record | Asks `recipients`, optional `dueAt`. 400 `acknowledgment_recipient_invalid` or `acknowledgment_due_in_past`, 409 `acknowledgment_limit` |
| `GET /v1/<records>/{id}/acknowledgments` | May update the record | Who answered, of the current version or `?version=` |
| `POST /v1/<records>/{id}/acknowledgments/remind` | May update the record | Reminds everyone waiting, or the named `recipients`. Answers `reminded` and `skipped` |
| `DELETE /v1/<records>/{id}/acknowledgments/{acknowledgmentId}` | May update the record | Withdraws an unanswered request. 409 `acknowledgment_answered` or `legal_hold` |
| `POST /v1/<records>/{id}/acknowledge` | The person asked | Records the answer. 409 `acknowledgment_outdated` (nothing recorded), 404 if nobody asked you |

## Limits

- Recipients are active members who may read the record.
- At most 100 per request and 500 per version.
- A deadline is in the future.
- A person is reminded at most once in 24 hours, and only while they may still read the record.

## Remove it

`pnpm module:remove acknowledgments` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Nothing must go first. Its tables stay unless you pass `--drop-tables`.
