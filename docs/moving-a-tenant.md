# Moving a tenant to its own server

Move one tenant from a shared server to a server of its own that runs the same app, usually with `TENANCY=single`. Ids, rows and row-level security stay. Use the commands, never a copy by hand.

What moves, what doesn't, and how the archive is protected: [modules/tenant-move](../apps/api/src/modules/tenant-move/README.md).

## Before you start

- **The same release** on both servers, migrated (`node dist/migrate`). The import refuses an archive of another schema.
- **A fresh target database:** migrated, with the app **not yet started** on it. A first start makes a tenant and an administrator. The CLI never does.
- **`TENANCY=single` on a fresh target.** With `multi`, the first start finds people already there, so it makes no operators' tenant.
- **On a multi-tenant target,** the tenant's id and slug, and its people's addresses, must not be there yet.
- **The target's own setup:** `DATA_ENCRYPTION_KEYS` and `BLIND_INDEX_KEYS` (new keys: `keys:generate`), its disk (local or S3) and its `.env`.
- **`DATABASE_MAINTENANCE_URL`** where the commands run, if a table of yours withholds a column from the app (`withholdColumns()`).
- **The tenant's quota plan** exists on the target ([below](#a-tenant-on-a-quota-plan)).
- **Nothing left running** on the source: queued jobs, outbox messages and workflows do not move.

### Drain first

Do this before the export. The export freezes the tenant, and then whatever still runs can't write.

1. **Approvals.** Have every open request decided or cancelled: `GET /v1/approvals?status=pending`, and also `changes_requested` and `approved` ones not yet applied. An approval's workflow stays on the source. On the target it never finishes and its record stays locked. If one moved anyway, cancel it there (`POST /v1/approvals/{id}/cancel`), or `abandon` an approved one.
2. **The outbox.** Count what waits:

   ```bash
   pnpm ops backlog:count --tenant <slug>
   ```

   It counts the outbox only. `--global` adds the mail queue, of every tenant. Runs of an automation rule past its hourly limit may wait for hours. To drop them:

   ```bash
   pnpm ops backlog:discard outbox --tenant <slug> --topic automation.due
   ```

3. **Exports, imports, other jobs and workflows.** No command counts them. Ask people to finish theirs, and let the worker run until it is quiet.

### A tenant on a quota plan

The import refuses a plan the target lacks, and only the API makes plans. On a running multi-tenant target, make it first: `PUT /v1/quotas/plans/{name}`.

A fresh target can't be asked before its first start. As an operator:

1. Before the export, on the source, note the plan's limits (`GET /v1/quotas/plans`) and the tenant's own (`GET /v1/tenants/{id}/quotas`).
2. Still before the export, take the tenant off the plan and keep its limits as its own: `PUT /v1/tenants/{id}/quotas` with `{"plan": null, "limits": {…}}`.
3. After the import and the first start, on the target: `PUT /v1/quotas/plans/{name}` with `{"limits": {…}}`.
4. Then `PUT /v1/tenants/{id}/quotas` with `{"plan": "<name>", "limits": {…}}`, with `null` for each limit that was the plan's.

A `default` plan does not move either. Make it on the target if you use one.

## The move

```mermaid
sequenceDiagram
  participant S as Source server
  participant O as You
  participant T as Target server
  O->>S: tenant:export
  Note over S: The tenant is frozen, read only
  S-->>O: Archive and key
  O->>T: tenant:import
  T-->>O: verified
  O->>T: Migrate, start
  O->>S: tenant:moved
  Note over S: The tenant is erased
```

Each command shows what it will do and asks first. `--yes` skips the question, for scripts. In the image, run `node dist/cli …` in place of `pnpm ops …`, with a terminal (`-it`).

1. **On the source, export.** `--out` names a new or empty directory.

   ```bash
   pnpm ops tenant:export acme --out /backups/acme-move
   ```

   - It first freezes the tenant. Every write in the tenant is refused (503 `tenant_read_only`), by every instance and worker.
   - People already signed in keep reading. New sign-ins are refused.
   - Its API clients' webhook endpoints can't be created, changed, deleted, rotated, tested or retried.
   - It writes the encrypted archive and prints its **key once** (`tmk1.…`). Keep the key apart from the archive.
   - It lists accounts that also belong to other tenants here. They are copied, and the two copies are independent from then on.
   - If it fails after freezing, the tenant stays frozen ([aborting](#aborting)).

2. **Copy the directory** to the new server.

3. **On the target, import, before the app's first start.** It asks for the key, or reads it from a file.

   ```bash
   node dist/cli tenant:import /backups/acme-move
   node dist/cli tenant:import /backups/acme-move --key-file key.txt
   ```

   - If something is in the way, it lists it and writes nothing.
   - It inserts every row in one transaction, then writes the files and reads each back against its checksum.
   - It checks every table's count and content. Encrypted columns are sealed with this server's keys.
   - It says `verified` at the end. After any failure, run it again: it inserts nothing twice and copies only missing files.

4. **Migrate once more,** then start the app.

   ```bash
   node dist/migrate
   ```

   This gives the past months of a record's journal their own tables ([core/database](../apps/api/src/core/database/README.md#tables-split-by-month)).

5. **Check sign-in.** People use the passwords, two-factor and passkeys they had ([unless the domain changes](#if-the-domain-changes)). Sessions did not move.

6. **Back on the source, only once the target said `verified`,** erase the tenant. Pick one:

   ```bash
   pnpm ops tenant:moved acme                    # the tenant goes; its accounts stay
   pnpm ops tenant:moved acme --erase-accounts   # and its accounts left in no tenant are deleted
   ```

   **This erases the tenant from the source for good:** its rows, and its files once the worker runs. It refuses a tenant that is not frozen, and the operators' tenant.

| Accounts after `tenant:moved` | Result |
| --- | --- |
| Without `--erase-accounts` | Accounts of this tenant only stay, in no tenant. The command lists them. `pnpm ops account:erase <email>` deletes one later |
| With `--erase-accounts` | Each is deleted as its own account deletion would be: its data and `accounts/<id>/` files, anonymised. A legal hold keeps one |
| In another tenant too | Never deleted |

## Limits

- **Signing in is refused while the tenant is frozen.** A sign-in writes an audit entry, and every write is refused. Some reads that record something answer 503 too.
- **A shared account can't arrive twice.** If an earlier move already copied it to the target, the import refuses a second tenant with that address rather than merge the copies.
- **Queued jobs, outbox messages, running workflows and Redis state do not move** ([drain first](#drain-first)).
- **Outgoing webhooks keep their endpoints, not their history.** Endpoints move with their ids and current signing secret, so receivers keep verifying. A secret in a rotation's overlap does not move. The delivery log stays on the source, so deliveries pending at the freeze are not sent from the target.

## If the domain changes

| What | Do |
| --- | --- |
| Passkeys | They work only if the target has the same `PASSKEY_RP_ID` (unset: the host of `WEB_URL`, else of `APP_URL`). Otherwise people sign in with a password or its reset, a sign-in link or SSO, and add a passkey again |
| SSO | Set each connection's new addresses, under `APP_URL`, at the identity provider before people need it |
| Google, Microsoft, GitHub sign-in | Register `<APP_URL>/v1/auth/oidc/<provider>/callback` |
| SCIM | Set the provider's base URL to `<APP_URL>/v1/scim`. The token moves |
| API clients, incoming webhook senders | Tell them the new host |
| Links already sent (mails, share and public form links) | They point at the old host and stop with `tenant:moved` |

## Aborting

Until `tenant:moved`, the source keeps everything, frozen. Make it writable again:

```bash
pnpm ops tenant:thaw acme
```

An archive written before is then out of date. Export again for a new attempt.

A failed import of rows leaves none on the target. A failure after the rows are in (files, or a module's data outside its tables) leaves them there, so run the import again. Files already written under `tenants/<id>/` stay until the next run overwrites them.
