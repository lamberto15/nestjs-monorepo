# Personal data

What the app holds about a person, and their rights over it: a copy of their data, their account's deletion, and what they agreed to.

## What it does

- **A person asks to delete their account.** It happens after a grace period, and they can cancel until then, signed in or from a mailed link.
- **Every module that holds something about them** takes part in the export and the erasure.
- **Consents** (terms, privacy, marketing) are recorded at a version, and every acceptance is kept.
- **External subjects** (a phone number, a customer's email) can be erased in a tenant.
- **Audited, in no tenant:** `account.deletion-requested`, `account.deletion-refused` (wrong password), `account.deletion-cancelled`, `account.deleted`, `account.consented`, `account.consent-withdrawn`. An external erasure is audited `personal-data.subject-erased` in its tenant.

## Use it

A module that holds something about a person marks one provider:

```ts
import {
  PersonalData,
  type PersonalDataSection,
  type PersonalDataSubject,
} from '../../iam/personal-data/personal-data.js';

@PersonalData({ name: 'invoices', scopes: ['tenant'] })
@Injectable()
export class InvoicesPersonalData implements PersonalDataSection {
  constructor(private readonly repository: InvoicesRepository) {}

  rows({ key }: PersonalDataSubject) {
    return this.repository.ofOwner(key); // the export
  }

  async erase({ key }: PersonalDataSubject) {
    await this.repository.anonymiseOwner(key); // delete or anonymise
  }
}
```

- **`scopes`:** `tenant` runs once per tenant the person belongs to, inside it. `account` runs once, in no tenant (global tables).
- **`erase`** runs in the job's transaction for that scope, and may run again long after. For rows about a record, add `notHeld(table.subject, table.recordId)` ([holds](../holds/README.md)).
- **Names must be unique**, or the app does not start.
- **Export:** `PersonalDataService.export(userId, write)` walks every section, for the module that writes the file. A change of sections needs no change there.
- **On a deletion request**, the domain event `account.deletion-requested` lets a module sign out what is its own.

Shipped sections include `account` (profile, memberships, sessions), `consents`, `audit`, and `roles` and `organizational-units` (export only: they go with the memberships). Others come from their modules.

## Non-account subjects: `@ExternalPersonalData()`

For people who are not accounts of the app:

```ts
@ExternalPersonalData({ name: 'calls', kinds: ['phone'] })
@Injectable()
export class CallsPersonalData implements ExternalPersonalDataSection {
  async erase({ key, value }: ExternalPersonalDataSubject) {
    // remove or anonymise; may return the row count
  }
}
```

Call `PersonalDataService.eraseSubject(actor, { kind: 'phone', value })` inside the tenant's scope (`imports: [PersonalDataModule]`). In one transaction it:

- runs every section for that kind (all sections with no `kinds`);
- deletes the pending outbox messages (ones no relay holds) and dead letters tagged with the subject;
- audits and publishes `personal-data.subject-erased`, with the subject's key, never its value.

The key is `subjectKey(kind, value)`, an HMAC under a secret of this server, so it cannot be reversed by trying every value. Tag events with it (`Events.publish(event, payload, { subject })`) to have them deleted. Publisher and erasure must normalise the value the same way. Only tagged events are reached: webhook messages and feed entries age out by their own settings below.

## Routes

The routes under `/v1/account` are for users only, never while impersonating (403 `not_while_impersonating`), except the two marked public.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/account` | the user | a pending deletion and the consents in force |
| `POST /v1/account/deletion` | the user, recent sign-in | schedule the deletion; `password` when the account has one |
| `DELETE /v1/account/deletion` | the user | cancel it (404 when none, or once the job started) |
| `POST /v1/account/deletion/cancel` | public | cancel with the mailed `token` |
| `GET /v1/account/consents` | the user | what you agreed to |
| `POST /v1/account/consents` | the user | accept a kind at its current version (400 otherwise) |
| `DELETE /v1/account/consents/{kind}` | the user | withdraw (404 not given; 409 `consent_required`) |
| `GET /v1/account/consent-kinds` | public | the kinds and their versions |

About the deletion request:

- **Limits:** 5 tries per address and 10 per account in 15 minutes.
- **A missing password is a 400, a wrong one a 403.**
- **409 `last_administrator`:** you are the only administrator an active tenant's other members have. The message names the tenants.
- **It signs out** every other session and token client, and mails a cancel link (essential mail).
- **Asking again** while pending returns the same request.
- **The mailed link** opens `/cancel-deletion?token=…` under `WEB_URL`. Every refusal of the token is the same 400.

The consent kinds are declared in `consent-kinds.ts`, their texts in `i18n/en.json`. A required kind cannot be withdrawn.

## The deletion job

`AccountDeletionJob` runs at 03:50 UTC, on one instance, as `system:account-deletion`.

- **It waits** when a legal hold on the person (`User`) exists in any of their tenants.
- **It waits** too when they are the only administrator of an active tenant's other members, and mails them once which tenants need another.
- **Otherwise** it claims the request (no more cancelling), runs every section's `erase` in each tenant, then the account's own.
- **Then it anonymises the account:** name `Deleted user`, address `deleted-<id>@anonymized.invalid`, no password, inactive. It deletes the memberships, with their roles and units, and ends sessions and token families.
- **Records they made stay.**
- **After a legal hold on a record is released,** it runs `erase` again in that tenant the next night.

`deleteNow(actor, userId)` does an operator's deletion at once (modules/tenant-move uses it). It returns `false` for a person under a legal hold or a tenant's only administrator. The request then stays, and the nightly job does it once nothing stands in the way.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `ACCOUNT_DELETION_GRACE_DAYS` | `14` | Days between the request and the deletion. 0 to 365. |

## How long erased data lingers

Other pages link here. An erase (a tenant's, `TenantsService.purge()`; an account's, the job above) deletes rows in its transaction and files right after the commit. The rest ages out of background stores:

| Store | Gone within |
| --- | --- |
| Queued jobs (Redis) of the erased tenant or account: they find nothing, fail or finish | 7 days at most |
| Outbox dead letters; an erased tenant's are deleted in its transaction | `OUTBOX_DEAD_LETTER_RETENTION_DAYS` |
| Webhook deliveries with their payloads; an erased tenant's endpoints, deliveries and messages go after the commit | `WEBHOOKS_DELIVERY_RETENTION_DAYS` (30) |
| Finished workflow instances and journals; an erased tenant's unfinished approval workflows go after the commit | `WORKFLOWS_RETENTION_DAYS` |
| Event feed entries about an erased account's records; a tenant's go with it | `FEED_RETENTION_DAYS` |
| What hangs on a record under a legal hold | the night after release |
| Audit entries of a deleted account | `AUDIT_RETENTION_DAYS` (400), longer under a hold |

- **The audit log keeps** a deleted account's entries under its id, with the IP address, a sign-in's browser and the person's id at the tenant's sign-on provider.
- **The email address is replaced** in every entry, except in a tenant the account never belonged to (one that invited the address). An erased tenant's entries go with it.
- **Legal holds aside,** all of it is gone within 400 days with the defaults: 400 for the audit log, 30 for webhook deliveries, 14 or less for the rest.

## Limits

- The export is a service call. This module has no route that returns a file.
- An administrator step-down during a running job is not seen.

## Remove it

`pnpm module:remove personal-data` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove iam/account, invitations, sso and the many modules it names first, so in practice it stays. Edit the web app files it names.
