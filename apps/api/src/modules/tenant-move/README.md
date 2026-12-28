# Tenant move

Moves one tenant from a shared server to a server of its own that runs the same app. The target is usually `TENANCY=single`; row-level security and `tenant_id` stay.

## What it does

- **Commands only.** There are no routes. The operator's walk-through is [moving a tenant](../../../../../docs/moving-a-tenant.md).
- **Freeze, export, import, then erase** on the source.
- **One encrypted archive** carries rows, accounts and files.
- **Checked both ways.** Every table's count and content, and every file, are verified on import.
- **Audited:** `tenant.exported` and `tenant.imported`, both in no tenant.

## Use it

Run the commands ([CLI](../../cli/README.md)):

| Command | Where | Does |
| --- | --- | --- |
| `pnpm ops tenant:freeze <tenant>` | source | Makes the tenant read only. |
| `pnpm ops tenant:export <tenant> --out <dir>` | source | Writes the archive and prints its key once. |
| `pnpm ops tenant:import <archive> [--key-file <file>]` | target | Imports it. |
| `pnpm ops tenant:moved <tenant> [--erase-accounts]` | source | Erases the moved tenant. |
| `pnpm ops tenant:thaw <tenant>` | source | Undoes the freeze. |
| `pnpm ops account:erase <email>` | source | Erases an account that is in no tenant. |

A module with data outside its tables marks a provider `@TenantStore('<name>')` (`core/tenancy/tenant-stores.ts`). It gives the tenant's rows on export, writes them back on import (refusing a row that is not the tenant's) and gives them again for the check.

The first completed import publishes `tenant.imported` (`tenantImported`, `tenant-move.events.ts`: `{ tenantId, slug }`), for a module to set the arrived tenant up.

## What moves

| Moves | Detail |
| --- | --- |
| Tenant rows | Every `tenantTable()` and `globalTable()` row of the tenant, with its id: memberships, roles, API clients and key hashes, SSO connections, audit log, settings, quotas, your features' records. |
| Accounts | Every account a row points at, with its password hash and its `movesWithAccount()` rows (`iam/auth/account-rows.ts`): passkeys, authenticator and recovery codes, identities, password history, consents, phone, preferences, picture. |
| Outgoing webhook endpoints | Same ids and state, with the current signing secret, so receivers keep verifying. |
| Files | Everything under `tenants/<id>/`, and the files under `accounts/<id>/` that a copied row names (not old data exports). |

It does **not** move:

- Sessions, refresh tokens, sign-in links and device push tokens. People sign in again.
- Other tenants' memberships.
- Queued jobs, outbox messages, running workflows and Redis.
- The webhooks' delivery log, and a signing secret still in a rotation's overlap.

**Shared accounts** (also members elsewhere on the source) are copied. The two copies are then independent. The export and the import list them.

## The freeze

Freezing a tenant makes every transaction of it `READ ONLY`, for every request, job and worker.

- Writes answer 503 `tenant_read_only`. Reads go on.
- A sign-in writes an audit entry, so new sign-ins are refused. People signed in keep reading.
- The export needs a frozen tenant; the command freezes it first, after asking.

## The archive

A directory: `manifest.json`, `rows/<n>-<table>.ndjson` and `files/<n>`.

- Every file, the manifest too, is encrypted on its own with AES-256-GCM in 64 KiB chunks. A file that was altered, cut short or swapped fails to open.
- The archive key (`tmk1.…`) is printed once and never written to disk. The import asks for it or reads `--key-file`.
- Encrypted columns are opened with the source's keys and sealed again with the target's `DATA_ENCRYPTION_KEYS`. Blind indexes are computed with its `BLIND_INDEX_KEYS`.

## Limits

The import refuses, before writing:

- another schema, or a table or encrypted column the target lacks;
- a tenant with that id or slug, or with `TENANCY=single` any other tenant;
- an address that already has an account;
- a row that points at something missing (a quota plan);
- a value an older release copied still sealed with the source's keys.

## How it works

- **Import order:** rows in one transaction, parents first; then the modules' rows outside tables; then the files, each read back; then the counts. A difference in the rows writes nothing. A difference in the outside rows fails the import, though the table rows are in by then.
- **A table with a column withheld from the app** (`withholdColumns()` with `SELECT`, [core/database](../../core/database/README.md#tables)) is read as the maintenance role, filtered on the tenant. The command then needs `DATABASE_MAINTENANCE_URL`: every export, and an import that is run again.
  - A first import can't read the column back before it commits, so it compares that column as it was sent. Running the import again compares it as stored.
- **Running it again** inserts nothing. It checks the tenant against the archive and copies missing files. A tenant that changed since is refused.
- **`tenant:moved`** works only on a frozen tenant. It purges it with reason `moved` and returns the members left in no tenant. Accounts stay unless `--erase-accounts`; those are deleted as a person's own deletion is. An account in another tenant is never deleted.
- With `TENANCY=single`, the moved tenant becomes the one. The import creates no first tenant or administrator (`FIRST_START_SEED=off`), and the first app start makes none once a tenant exists.

## Remove it

`pnpm module:remove tenant-move` is a dry run; `--apply` does it, and its commands go with it ([removing a module](../../../../../docs/removing-a-module.md)).
