# iam/personal-data

What the app holds about a person, and their rights over it: a copy of
their data, their account's deletion, and what they agreed to.

## Routes

- `GET /v1/account`: a pending deletion and the consents in force.
- `POST /v1/account/deletion { password? }`: schedules the deletion after
  ACCOUNT_DELETION_GRACE_DAYS (14). Wants a recent sign-in and the
  password when the account has one; 5 tries per address and 10 per
  account in 15 minutes. 409 `last_administrator` for the only administrator
  the other members of an active tenant have, naming those tenants: someone
  else is made one first. Signs out every other session and token client, and
  mails a cancel link (`AccountDeletionMail`, essential). Asked again while
  pending: the same request.
- `DELETE /v1/account/deletion`: cancels it (404 when none, or once the
  job started on it).
- `POST /v1/account/deletion/cancel { token }` (public): the mail's link
  (WEB_URL/cancel-deletion?token=…). Every refusal is the same 400.
- `GET|POST /v1/account/consents`, `DELETE /v1/account/consents/{kind}`,
  `GET /v1/account/consent-kinds` (public). The kinds are declared in
  `consent-kinds.ts`, their texts in `i18n/en.json`.

Users only, never while impersonating. Audited: `account.deletion-requested`,
`account.deletion-refused`, `account.deletion-cancelled`, `account.deleted`,
`account.consented`, `account.consent-withdrawn` (in no tenant). The request
is also a domain event (`accountDeletionRequested`), for a module with
something of its own to sign out (the phones of modules/messaging).

## The deletion job

`AccountDeletionJob`, 03:50 UTC, one instance, as `system:account-deletion`.
A legal hold on the person (`User`, iam/holds) in any of their tenants
keeps the request open, and so does being the only administrator the other
members of an active one have: the person is then mailed once which tenants
need another (`AccountDeletionKeptMail`, essential). Otherwise it claims the
request under the account's row lock, runs every section's `erase` in each
tenant, then the account's own sections, anonymises the account
(`Deleted user`, a
`deleted-<id>@anonymized.invalid` address, no password, inactive) and
deletes its memberships (roles and units cascade), then ends its sessions
and token families. What a legal hold on a record kept of the person meanwhile
goes the night after its release: the job runs the sections' `erase` again in
that tenant.

`deleteNow(actor, userId)` carries out an operator's deletion at once
(a moved tenant's accounts left in no tenant, modules/tenant-move): a
request due now, audited, then the same steps. The module exports the job
for it.

## How long erased data lingers

The one place this is stated; the other pages link here. An erase (a
tenant's, `TenantsService.purge()`, iam/tenants; an account's, the job
above) deletes its rows in its transaction, and its files right after the
commit (modules/storage, through the outbox). What it can't reach in that
transaction ages out of the background stores, each by its own setting:

- **Queued jobs** (Redis) of the erased tenant or account find nothing,
  fail or finish, and are dropped with the queue's finished jobs: within 7
  days at most (core/queues `DEFAULT_JOB_OPTIONS`, `removeOnFail`; no queue
  keeps one longer).
- **Outbox dead letters** (events given up on) within
  OUTBOX_DEAD_LETTER_RETENTION_DAYS (core/outbox); an erased tenant's are
  deleted in its transaction.
- **Webhook deliveries** (modules/webhooks), with the payload each sent,
  within WEBHOOKS_DELIVERY_RETENTION_DAYS (30; lower it to keep payloads
  briefly); an erased tenant's endpoints, deliveries and messages are
  deleted after the commit.
- **Finished workflow instances**, with their journals, within
  WORKFLOWS_RETENTION_DAYS (core/workflows). An erased tenant's unfinished
  approval workflows are deleted after the commit (modules/approvals).
- **Event feed** entries about an erased account's records within
  FEED_RETENTION_DAYS (modules/feed); an erased tenant's go with it.
- **What hangs on a record under a legal hold** (iam/holds) stays as it was
  until the night after the hold's release.
- **The audit log** (iam/audit) keeps a deleted account's entries for
  AUDIT_RETENTION_DAYS (400; longer for those a tenant's legal hold covers):
  under its id, with the IP address, a sign-in's browser and the person's id
  at the tenant's sign-on provider. Its email address is replaced in every
  entry, except in a tenant it never belonged to: one that invited the
  address keeps it in its log as long. An erased tenant's entries go with it.

So, legal holds aside, all of this is gone within the longest of these: 400
days with the defaults (the audit log; 30 for webhook deliveries, 14 or less
for the others). Shorten or lengthen one of them and the window follows.

## Non-account subjects: `@ExternalPersonalData()`

For people who are not accounts of the app (a caller's phone number, a
customer's email), a module marks a provider `@ExternalPersonalData({ name,
kinds? })` implementing `ExternalPersonalDataSection`, and the app calls
`PersonalDataService.eraseSubject(actor, { kind, value })` in the tenant's
scope. In one transaction it runs every section for that kind, deletes the
outbox messages (pending, no relay holding them) and dead letters tagged
with the subject, audits `personal-data.subject-erased` and publishes it,
both with the subject's key, never its value.

The key is `PersonalDataService.subjectKey(kind, value)`: an HMAC under a
secret of this server (core/secrets), so it can't be reversed by trying
every phone number. A publisher tags an event with it
(`Events.publish(event, payload, { subject })`) to have it deleted with the
subject; the publisher and the erasure must normalise the value the same
way. Only tagged events are reached: webhook messages and feed entries age
out by their own settings above.

## Taking part: `@PersonalData()`

A module that holds something about a person marks one provider:

```ts
@PersonalData({ name: 'favorites', scopes: ['tenant'] })
@Injectable()
export class FavoritesPersonalData implements PersonalDataSection {
  rows({ key }: PersonalDataSubject) {
    /* the person's rows, or batches */
  }
  async erase({ key }: PersonalDataSubject) {
    /* delete or anonymise */
  }
}
```

`scopes`: `tenant` (called once per tenant the person belongs to, in that
tenant) and/or `account` (once, in no tenant: global tables). `erase` runs
in the job's transaction of that scope. For rows about a record it adds
`notHeld(table.subject, table.recordId)` (iam/holds) to what it changes, and it
may run again long after, when the account is anonymised: once a legal hold is
released. Here: `account` (profile,
memberships, sessions), `consents`, `audit` (entries relabelled
`Deleted user`, which also replaces their address in everyone's entries, in
the tenants they belong or belonged to),
and `roles` and `organizational-units` (export only: they
go with the memberships); iam/account adds `sign-in-methods`,
iam/invitations `invitations`, iam/sso `sso-identities` and
`directory-profile` (export only: what SCIM said of them goes with the
membership); modules/storage adds `account-files` (every file under
`accounts/<id>/`, deleted after the commit).

`PersonalDataService.export(userId, write)` walks every section, for the
module that writes the export file. Remove: `pnpm module:remove personal-data` ([removing-a-module](../../../../../docs/removing-a-module.md)).
