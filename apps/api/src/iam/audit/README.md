# iam/audit

The audit log: who did what, in which tenant. `audit_log` is a tenant table
with rows of no tenant (`nullRows: 'outside'`): account-level entries
(sign-in, failed sign-in) are written outside every tenant, a tenant's in its
scope, and row-level security keeps each side to its own.

The app's database role adds entries and deletes old ones (Retention, below),
but can't rewrite one: UPDATE is withheld from it (`withholdColumns()`,
core/database) on every column but `actor_label` and `details`, where a
deleted account's address is replaced (iam/personal-data).

## In a module

```ts
constructor(private readonly audit: AuditService) {}
await this.audit.record(user, { action: 'note.deleted', targetType: 'note', targetId: id });
```

`record(principal, entry, db?)` in the current scope (pass the
transaction to write with the change); `recordAnonymous(label, entry)` for
an attempt before anyone is signed in; `recordAccount({ id, email }, entry)`
for the account itself acting through a mailed link (no session).

## How it is fed

Events from iam/auth (`auth.events.ts`), `@OnEvent` with
`suppressErrors: false`: `auth.signed-in` (account entry, and
`member.signed-in` in the tenant), `auth.sign-in-failed` (account entry,
and `member.sign-in-failed` in the account's first tenant, not waited
for),
`auth.client-ip-denied` (`client.ip-denied` in the client's tenant).

What `@nestjs/authentication` reports itself (`AuthenticationEvents`), as
account entries, not waited for: `auth.mfa-failed` (a wrong code),
`auth.mfa-locked` (too many: one entry per 15 minutes, however often it is
tried), `auth.mfa-recovery-code-used`, and `auth.refresh-token-reused` (one
per sign-in).

`AuditService.page(query, where)`: a page of the log; the routes are in iam/audit-log.

Discovery decorator: `@ActorNameSource()` on one provider gives display
names for actors (`withActorNames`); none means the stored labels.

## Retention

`AuditRetentionJob`: daily at 03:15 UTC on one instance, deletes entries
older than `AUDIT_RETENTION_DAYS` (400) in every tenant (deactivated ones
too) and outside them, in batches, and records `audit.pruned`. In a tenant,
the entries its active legal holds cover stay: those about a held record
(target type the subject or its camel case, `TestItem`, `user`; every record
of it for a hold without one), and for a held person (`User`) what they did
too. Entries of no tenant are in no tenant's hold. The holds come from the
provider marked `@AuditHoldSource()` (iam/holds); none, nothing is held.

## Tests

`audit.e2e-spec.ts`; the sign-in entries in iam/auth's e2e.
