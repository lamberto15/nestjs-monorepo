# Audit

The record of who did what, in which tenant. Modules write entries here; [audit-log](../audit-log/README.md) serves them.

## What it does

- **Each entry holds** the actor (`user:<id>`, `client:<id>`, `system:<job>` or `anonymous`), a label, the action, target, details, IP address and time.
- **A tenant's entries stay in that tenant.** Account entries (sign-in, failed sign-in) belong to no tenant, and no tenant's administrator reads them. Row-level security keeps both sides apart.
- **Entries cannot be rewritten.** The app's database role adds and deletes, but may update only `actor_label` and `details`, where a deleted account's address is replaced.
- **An entry joins your transaction,** so it commits with the change or not at all.
- **Old entries are deleted** every night, except those under a legal hold.

What it records itself:

| Action | When |
| --- | --- |
| `auth.signed-in`, `auth.sign-in-failed` | every sign-in attempt, in no tenant |
| `member.signed-in`, `member.sign-in-failed` | the same, in the tenant it lands in (a failure: the account's first tenant), with the device (`Chrome on macOS`) and `via: token` for a token client |
| `client.ip-denied` | an API key used from a refused address |
| `auth.mfa-failed` | a wrong code |
| `auth.mfa-locked` | too many wrong codes; one entry per 15 minutes |
| `auth.mfa-recovery-code-used` | a recovery code used |
| `auth.refresh-token-reused` | a refresh token used twice; one per token family per 15 minutes |
| `audit.pruned` | entries deleted by retention |

A sign-in fails if its own entry cannot be written. The tenant's failed-sign-in entry, and the multi-factor and token entries, are written without delaying the answer; a failure there is only logged.

## Use it

```ts
// imports: [AuditModule]
constructor(private readonly audit: AuditService) {}

await this.audit.record(user, {
  action: 'invoice.sent',
  targetType: 'invoice',
  targetId: id,
});
```

| Call | For |
| --- | --- |
| `record(principal, entry, db?)` | a signed-in actor; pass `db` to name another transaction |
| `recordAnonymous(label, entry)` | an attempt before anyone is signed in |
| `recordAccount({ id, email }, entry)` | the account acting through a mailed link, with no session |

Record features already audit their changes, so do not record those again.

Mark one provider `@ActorNameSource()` to give actors display names (`actorName`). Without one, only the stored labels show.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `AUDIT_RETENTION_DAYS` | `400` | Entries older than this are deleted every night. At least 1. |

## Limits

- **Retention** runs daily at 03:15 UTC on one instance, in every tenant (deactivated ones too) and outside them. It records `audit.pruned`.
- **Legal holds** of a tenant keep the entries about a held record (target type the subject, or its camel case). A hold with no record keeps those of every record of the subject.
- **A held person** (`User`) also keeps what they did.
- **Entries of no tenant** are in no tenant's hold.

## How it works

Sign-in entries come from iam/auth's events and from `@nestjs/authentication`'s `AuthenticationEvents`. The holds come from the provider marked `@AuditHoldSource()` ([iam/holds](../holds/README.md)). With none, nothing is held.

## Remove it

Do not plan to. `pnpm module:remove audit` is refused because most modules record through it ([removing a module](../../../../../docs/removing-a-module.md)).
