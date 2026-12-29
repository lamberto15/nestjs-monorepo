# Encryption keys administration

Rotates the encryption keys of `core/encryption`: it moves stored values to the newest key and shows where the keys stand. Operators only.

## What it does

- **Hourly re-encryption.** At :20, on one instance, it queues one job per tenant with rows to move (deactivated tenants too), and one for what belongs to no tenant. The queue is `reencryption`.
- **Every encrypted column** and what packages store under the data keys, including webhook endpoints' secrets and secret settings.
- **Idempotent.** A row is written only where it still holds the value read.
- **A value that does not open** is never changed. `upToDate` stays false and the log names the row.
- **Key ids only,** never a key.

## Use it

To change a key, follow [changing the encryption keys](../../../../../docs/encryption-keys.md#changing-a-key). In short:

1. Add the new key **last** in `DATA_ENCRYPTION_KEYS` (and `BLIND_INDEX_KEYS`) and deploy.
2. Move it **first** in the next deploy, so no running instance meets a value it cannot open.
3. Wait until `GET /v1/encryption/status` (or `pnpm ops keys:status`) says `upToDate`. Rows move within the hour.
4. Only then remove the old keys. A backup made earlier still needs them.

`pnpm ops keys:generate`, `keys:status` and `keys:reencrypt` are the commands ([CLI](../../cli/README.md)). `keys:reencrypt` does the work at once, in its own process, audited as `encryption.reencrypted`. The module exports `EncryptionAdminService` (`status()`, `schedule()`, `runNow()`).

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/encryption/status` | Operators, `Access.manageEncryption` | Current key ids; per column or store, rows on an older key (`staleRows`, with `waitsFor`) and rows in the clear (`clearRows`). |
| `POST /v1/encryption/reencryption` | Operators, `Access.manageEncryption` | Queues the jobs now (`{ queued }`). Audited. |

`status` reads each tenant in turn, one statement for all its encrypted columns: a request runs as the app's role, which sees one tenant at a time. So it takes longer with more tenants. Do not poll it.

## Limits

- **Workflows cannot be moved.** One started under the old key needs it until it is finished and deleted (`WORKFLOWS_RETENTION_DAYS`, 14 days after its end). `upToDate` waits for the last one.
- A workflow that never finishes, or is `compensation_failed`, waits for a person (`/v1/ops/workflows`).
- **A value whose key is gone:** put the key back, last in the list. If it is lost, set the value again or delete it.
- Rows in the clear (from before there were keys) are sealed by a job and need no old key.

## Remove it

`pnpm module:remove encryption-admin` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
The hourly re-encryption then no longer runs.
