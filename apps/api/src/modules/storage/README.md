# Storage

Where the app keeps files, on [`@nestjs/storage`](https://docs.nestjs.com/application/file-storage.md). One private disk holds them, and clients reach a file only through a short-lived signed URL.

## What it does

- **One disk, `files`.** It is the default: inject `StorageDisk`. Nothing on it is public.
- **Three drivers.** A local folder, any S3-compatible store, or memory for tests.
- **Signed URLs.** With the local or memory disk the app serves them at `/files`. With S3 they point at the bucket.
- **Keys by owner.** A tenant's files are under `tenants/<tenant id>/`, an account's own under `accounts/<user id>/`.
- **Deletes after the commit.** A file released in a transaction is deleted once it commits, and kept if it rolls back.
- **Erasure.** A tenant's files go when the tenant is erased, and an account's files when the account is. Both happen after the commit.
- **Retention.** Files named by rows that a retention rule purges are released in the same transaction. Only keys under that tenant's prefix are deleted.
- **A diagnostic.** Operators can run a `storage` test ([ops](../ops/README.md)). It writes, reads and deletes a probe file.
- **Encrypted at rest on S3.** Objects are written with `AES256` server-side encryption.

## Use it

Build every key with the helpers. Take the tenant from the request or the job, never from the client.

```ts
import { StorageDisk } from '@nestjs/storage';
import { tenantFileKey } from '../../modules/storage/storage.keys.js';

const key = tenantFileKey(tenantId, `invoices/${id}.pdf`);
await this.disk.put(key, pdf, { contentType: 'application/pdf' });
const url = await this.disk.signedUrl(key, { expiresIn: '1h' });
```

`StorageModule` is global, so you do not import it to inject `StorageDisk`.

- `accountFileKey(userId, path)` is for a person's own files.
- `isTenantFileKey(tenantId, key)` checks a key read back from a job's payload.
- `textEncoding(bytes, cut)` (`storage.text.ts`) tells from the first bytes whether a file is text, in UTF-8 or else Windows-1252.

When you delete rows that name files, release the files in the same transaction. Import `StoredFilesModule` (`storage.release.js`) and call:

```ts
await this.txHost.withTransaction(async () => {
  await this.invoices.delete(id);
  await this.files.release([key]); // files: StoredFiles
});
```

- `release()` throws outside a transaction.
- It publishes `storage.files-released` through the outbox. The worker then deletes the files.
- Deleting a missing key is no error, and a failed delete is retried.

To add a disk (a public one behind a CDN, say), add it in `storage.disks.ts` and inject it with `@InjectDisk('name')`.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /files` | Anyone holding a signed URL | Serves the file. 404 with S3. |
| `PUT /files` | Anyone holding a signed upload URL | Takes the upload. 413 `Payload Too Large` when the URL signed no length. |

- The signature in the query string is the credential. It names one key, one method and an expiry. No session is needed.
- Issue a URL only after your route has checked access.
- A served file carries `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox` and `nosniff`.
- An upload URL must sign its length: `signedUpload({ contentLength })`. One signed without it takes no body.
- `PUT /files` is exempt from the CSRF check, so a page on another origin may send it.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `STORAGE_DRIVER` | `local` | Where files go: `local`, `s3` or `memory`. |
| `STORAGE_ROOT` | `.data/storage` | The folder of the local disk. |
| `STORAGE_SIGNING_KEYS` | made once and kept in the database | Signs app-served URLs: keys of 32 or more characters, comma-separated, newest first. |
| `S3_BUCKET` | none | The bucket. Required with `s3`. |
| `S3_REGION` | `AWS_REGION`, then `us-east-1` | The region; `auto` for Cloudflare R2. |
| `S3_ENDPOINT` | none | The endpoint of an S3-compatible store. |
| `S3_FORCE_PATH_STYLE` | `off` | `on` for Garage and most self-hosted stores. |
| `STORAGE_SHARED` | `off` | `on` when every process mounts the same `STORAGE_ROOT`. |

S3 credentials are the standard `AWS_*` variables or the instance role. `STORAGE_SIGNING_KEYS_FILE` can name a file that holds the keys.

## Limits

- **Split deployments.** In production with an `APP_ROLE` other than `all`, the local driver refuses to start unless `STORAGE_SHARED=on`. The worker must see the API's uploads.
- **Streams to S3 are limited.** A request's stream is held in memory part by part. So a process sends five at once, three of them for one tenant.
  - This covers API clients' uploads, chunks of resumable uploads and imports.
  - The next ones wait, unread. Past 100 waiting, or after 30 seconds, the answer is 503 `server_busy`.
  - A job's stream (an export) is not counted. Its queue has its own limit.
  - With S3, browsers send attachments straight to the bucket, which doesn't count. An import's file does.
- **S3 requests** time out after 60 seconds. Uploads go in 5 MB parts, one after another.
- **An unreachable store** answers 503 `storage_unavailable` with `Retry-After`. One that refuses the key or the bucket answers 500: correct the settings.

## Remove it

`pnpm module:remove storage` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove first the modules that store files: attachments, branding, data-transfer, documents, people and whatever uses those. The dry run prints the order.
