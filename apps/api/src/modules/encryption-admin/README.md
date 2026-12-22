# modules/encryption-admin

Operating core/encryption's keys. core/encryption finds what is stored under
them and rewrites it; this module decides where and when, and shows where the
keys stand.

- **Rotation:** a new key goes last in DATA_ENCRYPTION_KEYS (and
  BLIND_INDEX_KEYS), and first in the next deploy, so no running instance
  meets a value it can't open: the steps are in
  [deployment](../../../../../docs/deployment.md#changing-the-encryption-keys).
  Rows move to the first key within the hour. Once
  `GET /v1/encryption/status` (or `pnpm ops keys:status`) says `upToDate`, the
  others may leave the environment, not before. A backup made earlier still
  needs them.
- **What it covers:** every encrypted column (the app's own secrets and secret
  settings are some) and what packages store under the data keys. Webhook
  endpoints' secrets move with the rest. Workflow payloads can't: a workflow
  started under the old key needs it until it is finished and deleted
  (WORKFLOWS_RETENTION_DAYS, 14, after its end), and `upToDate` waits for the
  last of them. One that never finishes, or is `compensation_failed`, waits
  for a person (`/v1/ops/workflows`).
- **A value that does not open** (its key is already gone, a row was copied by
  hand) is never changed, and `upToDate` stays false; the log names the row.
  Put its key back, last in the list; if it is lost, set the value again or
  delete it.
- **Schedule:** every hour at :20, on one instance, it queues one job per
  tenant (deactivated ones too) with rows to move, and one for what belongs to
  no tenant, on the `reencryption` queue; the worker runs each in its tenant.
  Idempotent: a row is written only where it still holds the value read.

## Routes (`/v1/encryption`, operators only, `Access.manageEncryption`)

- `GET /status`: the current key ids and, per encrypted column or package's
  store, the rows in every tenant still on an older key (`staleRows`, with
  what they wait for where a job can't move them: `waitsFor`) and those in the
  clear from before there were keys (`clearRows`: a job seals them, and they
  need no old key). It reads each tenant in turn: not for polling.
- `POST /reencryption`: queues the jobs now (`{ queued }`). Audited.

Key ids only, never a key.

## Another module

`EncryptionAdminModule` exports `EncryptionAdminService` (`status()`,
`schedule()`, `runNow()`). Its `pnpm ops` commands (`encryption-admin.commands.ts`,
[src/cli](../../cli/README.md)): `keys:generate`, `keys:status`, `keys:reencrypt`.
Needs EncryptionModule, QueuesModule and SharedLocksModule.

Remove: `pnpm module:remove encryption-admin` ([removing-a-module](../../../../../docs/removing-a-module.md)). The hourly re-encryption then no longer runs.
