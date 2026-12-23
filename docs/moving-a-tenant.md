# Moving a tenant to its own server

A customer that wants a server of its own (a "dedicated" deployment) runs
the same app there, usually with `TENANCY=single`. Row-level security and
every `tenant_id` stay, so its tenant moves as it is: same ids, same rows.
The move is three commands of the operator CLI, never a copy by hand. What
moves and how the archive is protected:
[modules/tenant-move](../apps/api/src/modules/tenant-move/README.md).

## Before

- The **same release** on both servers, migrated (`node dist/migrate`). The
  import refuses an archive of another schema.
- The **target** is a fresh database: migrated, with the app **not yet
  started** on it (a first start makes a tenant and an administrator; the CLI
  never does). On a multi-tenant target, the tenant's id and slug, and its
  people's addresses, must not be there yet.
- The target's own `DATA_ENCRYPTION_KEYS` and `BLIND_INDEX_KEYS` (new keys:
  `keys:generate`), its disk (local or S3) and its `.env`.
- **A quota plan** the tenant is on must exist on the target ([below](#a-tenant-on-a-quota-plan)).
- **Nothing left running** on the source ([below](#drain-first)): queued jobs,
  outbox messages and workflows do not move.

### Drain first

Do this before the export: it freezes the tenant, and what runs then can't
write.

- **Approvals.** Have every open request decided or cancelled
  (`GET /v1/approvals?status=pending`, also `changes_requested` and
  `approved` ones not yet applied). Its workflow stays on the source, so on
  the target it never finishes and its record stays locked. If one moved
  anyway, cancel it there (`POST /v1/approvals/{id}/cancel`), or `abandon`
  an approved one.
- **The outbox:** `pnpm ops backlog:count --tenant <slug>`. It counts the
  outbox only; `--global` adds the mail queue, of every tenant. Runs of an
  automation rule past its hourly limit may wait there for hours; to drop
  them: `backlog:discard outbox --tenant <slug> --topic automation.due`.
- **Exports, imports, other jobs and workflows:** no command counts them.
  Ask people to finish theirs and let the worker run until it is quiet.

### A tenant on a quota plan

The import refuses a plan the target lacks, and only the API makes plans. A
running multi-tenant target: make the plan there (`PUT /v1/quotas/plans/{name}`).
A fresh target can't be asked before its first start, so as an operator,
before the export:

1. On the source, note the plan's limits (`GET /v1/quotas/plans`) and the
   tenant's own (`GET /v1/tenants/{id}/quotas`).
2. Take it off the plan, its limits kept as its own:
   `PUT /v1/tenants/{id}/quotas {"plan": null, "limits": {…}}`.
3. After the import and the first start, on the target:
   `PUT /v1/quotas/plans/{name} {"limits": {…}}`, then
   `PUT /v1/tenants/{id}/quotas {"plan": "<name>", "limits": {…}}`, with
   `null` for each limit that was the plan's.

A `default` plan does not move either: make it on the target if you use one.

## The steps

On the source (in the image: `node dist/cli …`):

```bash
pnpm ops tenant:export acme --out /backups/acme-move
```

It freezes the tenant first (asked): from then on every write of it is
refused (503 `tenant_read_only`), by every instance and worker, while its
people keep reading; signing in to it is refused too, and so is any change
to its API clients' webhook endpoints (created, changed, deleted, a secret
rotated, a test or a retry sent), though the package keeps them in its own
store. It writes the
encrypted archive and prints its **key once** (`tmk1.…`), and lists the
accounts that also belong to other tenants here: they are copied, and the
two copies are independent from then on. Keep the key apart from the archive.

Copy the directory to the new server. There, before the app's first start:

```bash
node dist/cli tenant:import /backups/acme-move          # asks for the key
node dist/cli tenant:import /backups/acme-move --key-file key.txt
```

It refuses with a list when something is in the way (nothing is written
then), otherwise inserts every row in one transaction, writes the files,
reads each back against its checksum, and checks every table's count and
content (as PostgreSQL stored it, before the rows are committed). The
encrypted columns are sealed with this server's keys. It says `verified` at
the end; run it again after any failure: it inserts nothing twice and copies
only the files that are missing. Then run `node dist/migrate` once more, which
gives the past months of a record's journal their own tables
([core/database](../apps/api/src/core/database/README.md#tables-split-by-month)),
and start the app. People sign in with the passwords, two-factor and passkeys
they had ([unless the domain changes](#if-the-domain-changes)); their sessions
did not move.

Back on the source, once the target said verified:

```bash
pnpm ops tenant:moved acme                    # the tenant goes; its accounts stay
pnpm ops tenant:moved acme --erase-accounts   # and its accounts left in no tenant are deleted
```

It erases the tenant from the source through the tenants' deletion (its rows,
and its files once the worker runs). It lists the accounts that belonged to
this tenant only. Without `--erase-accounts` they stay, in no tenant;
`pnpm ops account:erase <email>` deletes one later. With it, each is deleted
as its own account deletion would (iam/personal-data: its data, its
`accounts/<id>/` files, anonymised; a legal hold keeps one). An account that
still belongs to another tenant is never deleted.

## Limits

- **Signing in is refused while the tenant is frozen.** A sign-in writes its
  audit entry in the tenant, and every write is refused. People already
  signed in keep reading; some reads that record something answer 503 too.
- **A second tenant whose account is already on the target is refused.** A
  shared account copied by an earlier move is there already with the same
  address; the import refuses rather than merge two copies.
- **Queued jobs, outbox messages, running workflows and Redis state do not
  move** ([drain first](#drain-first)).
- **Outgoing webhooks keep their endpoints, not their history.** Each API
  client's endpoints move with their ids and current signing secret (sealed
  again with the target's keys: receivers keep verifying); a secret in a
  rotation's overlap does not. The delivery log stays on the source: on the
  target it starts empty, so deliveries still pending when the tenant froze
  are not sent from the target.

## If the domain changes

- **Passkeys** are bound to `PASSKEY_RP_ID` (unset: the host of `WEB_URL`,
  else of `APP_URL`). They work only if the target has the same one. Else
  people sign in another way (password or its reset, sign-in link, SSO) and
  add a passkey again.
- **SSO:** each connection's addresses are under `APP_URL`: set the new ones
  at the identity provider before people need it. Google, Microsoft and
  GitHub sign-in: register `<APP_URL>/v1/auth/oidc/<provider>/callback`.
- **SCIM:** set the provider's base URL to `<APP_URL>/v1/scim`. The token
  moves.
- **API clients, incoming webhook senders and links already sent** (mails,
  share and public form links) point at the old host. Tell the senders; old
  links stop with `tenant:moved`.

## Aborting

Until `tenant:moved`, the source is untouched but frozen:
`pnpm ops tenant:thaw acme` makes it writable again. An archive written
before is then out of date: export again for a new attempt. A failed import
leaves no rows on the target; files it already wrote under
`tenants/<id>/` stay until the next run overwrites them.
