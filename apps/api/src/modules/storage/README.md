# modules/storage

Files on [`@nestjs/storage`](https://docs.nestjs.com/application/file-storage.md):
one private disk, `files` (the default; inject `StorageDisk`). Nothing is public:
clients get short-lived signed URLs (`signedUrl()`, `signedUpload()`). On the
local disk the app serves them at `/files` (`FilesController`, GET and PUT,
with a locked-down Content-Security-Policy); on S3 they point at the bucket.
An upload URL the app serves must sign its length (`contentLength`): one
without takes no body (413).

- `storage.keys.ts`: `tenantFileKey(tenantId, path)`, `accountFileKey(userId, path)`
  and `isTenantFileKey()` build and check object keys. The tenant is an argument.
- **Files that pass through a process on their way to S3** (`LimitedS3Disk`):
  uploads of API clients, chunks of resumable uploads and imports are held in
  memory part by part, so the requests of a process send five at once, three of
  one tenant: a stream is as slow as its sender. The next wait their turn,
  unread; past 100 waiting, or 30 seconds, the answer is 503 `server_busy`.
  Browsers don't: with S3 they send attachments straight to the bucket. A job's
  exports have their queue's limit.
- `storage.text.ts`: `textEncoding(bytes, cut)` tells from its first bytes that a
  file is text, in UTF-8 or else Windows-1252. Imports and attachments use it.
- **Deleting after the commit** (`storage.release.ts`): a module that deletes
  rows naming files calls `StoredFiles.release(keys)` in that transaction
  (import `StoredFilesModule`). It publishes `storage.files-released` through the
  outbox, and the worker deletes the files once the transaction commits; a
  rollback keeps them. Deleting is idempotent and a failure is retried.
  Attachments (issued documents among them) and branding use it.
- **Erasure** (`storage.erasure.ts`): every file under `tenants/<id>/` goes
  with the tenant (`tenancy.tenant-erasing`, in TenantsService.purge()'s
  transaction: the operator's deletion and the sign-up sweep), and every
  file under `accounts/<id>/` (picture, data exports) with the account
  (the `account-files` section of iam/personal-data), both after the commit;
  and the files a retention rule's purged rows named (`files` of
  modules/retention's rule, `retention.files-released`): only keys under the
  tenant's prefix, released in the batch's transaction.
- `storage.diagnostic.ts` registers the operators' storage test (`@Diagnostic` of modules/ops).
- Add disks in `storage.disks.ts`; inject them with `@InjectDisk('name')`.

## Variables (`storage.config.ts`)

STORAGE_DRIVER (`local`, `s3`, `memory`), STORAGE_ROOT, STORAGE_SIGNING_KEYS,
S3_BUCKET, S3_REGION, S3_ENDPOINT, S3_FORCE_PATH_STYLE, STORAGE_SHARED.
S3 credentials are the standard AWS_* variables or the instance role.
With an `APP_ROLE` other than `all` (a split deployment) in production
(`NODE_ENV=production`) the local driver refuses to start unless `STORAGE_SHARED=on`: the API's uploads must be on a
disk the worker sees.

## Remove

`pnpm module:remove storage` ([removing-a-module](../../../../../docs/removing-a-module.md)).
