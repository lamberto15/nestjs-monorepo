# Attachments

Files on a record: uploads, downloads, versions, malware scanning, image copies and search inside files. Users' pictures are next to it in [avatars](avatars/README.md).

## What it does

- **Files on records.** Whoever may read the record reads them. Whoever may update it adds them.
- **The type comes from the bytes**, never from the client.
- **Downloads** are signed links that last 5 minutes.
- **Versions:** replace a file and keep the earlier ones.
- **Malware scanning, thumbnails and text search** are optional.
- **Large files** go straight to S3, or in resumable chunks.

An upload's life:

```mermaid
flowchart TD
    U[Upload] -->|scanner on| P["pending<br/>download: 409"]
    U -->|scanner off| C["clean<br/>download allowed"]
    P -->|scan finds it clean| C
    P -->|infected| X["File deleted,<br/>uploader notified"]
    C -->|image| R["renditions pending"]
    R --> Y[ready]
    R --> F["failed<br/>(kept as uploaded)"]
```

## Use it

Generate a feature with it:

```bash
pnpm feature:add invoices --addons attachments
```

Or add it to a feature module:

```ts
import { AttachmentsModule } from '../../modules/attachments/attachments.module.js';

imports: [AttachmentsModule.forRecord(INVOICE)],
```

`AttachmentsModule` itself (the `/v1/attachments/{id}` routes, queues, jobs and quota) is one however many records take files. It needs `QueuesModule`, `StorageModule`, `MetricsModule` and the image settings.

```bash
curl -X POST https://app.example.com/v1/invoices/$ID/attachments \
  -H "Authorization: Bearer $TOKEN" \
  -F file=@contract.pdf
```

From another module, with `AttachmentsService`:

- `attachStored(principal, { subject, recordId }, { key, name, size, contentType }, { locked, fields })` records a file the app wrote itself. Call `changed()` after the commit.
- `checkAudio(file)` returns an audio file's length in whole seconds, rounded up. It returns undefined for a file that is not audio, or has no readable length when no limit is set. The length is not stored.

## Routes

`<records>` is the record's collection path. A caller who may not read the record gets 404.

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/<records>/{id}/attachments` | may `update` the record | multipart field `file`, 201. 409, 413, 415, 422 |
| `GET /v1/<records>/{id}/attachments` | reads the record | newest first, cursor pages; `?contentType=`, `?name.contains=`, `?scanStatus=`, `?size.gte=`, `?createdAt.gte=` |
| `GET /v1/attachments/{id}` | reads the record | one file, with its `ETag` |
| `GET /v1/attachments/{id}/download` | reads the record | 302 to a signed link; `?inline=true` shows a PDF; `?rendition=thumb\|preview`. 409 `attachment_scan_pending`, 404 `attachment_rendition_not_found` |
| `DELETE /v1/attachments/{id}` | the uploader, or may `update` the record | 204, every version's file goes. 409 `attachment_locked`, `legal_hold` |
| `POST /v1/<records>/{id}/attachments/{attachmentId}/versions` | may `update` the record | 201, multipart `file`, optional `note` and `If-Match` |
| `GET /v1/attachments/{id}/versions` | reads the record | the current file first, then earlier ones |
| `GET /v1/attachments/{id}/versions/{version}/download` | reads the record | 302, always a download. 404 `attachment_version_not_found` |
| `POST /v1/attachments/{id}/versions/{version}/restore` | may `update` the record | 201, an earlier file becomes current as a new version. 400 `attachment_version_current` |
| `POST /v1/<records>/{id}/attachments/presign` | may `update` the record | 201 `{ uploadId, url, method, headers, expiresAt }`. 429 `attachment_uploads_pending`, 503 `presigned_uploads_unavailable` |
| `POST /v1/<records>/{id}/attachments/sessions` | may `update` the record | starts a resumable upload, 201 |
| `GET /v1/<records>/{id}/attachments/sessions/{uploadId}` | the one who started it | bytes received |
| `PUT /v1/<records>/{id}/attachments/sessions/{uploadId}` | the one who started it | a chunk as raw bytes, `?offset=`. 409 `attachment_upload_offset_mismatch` |
| `DELETE /v1/<records>/{id}/attachments/sessions/{uploadId}` | the one who started it | cancels it, 204 |
| `POST /v1/<records>/{id}/attachments/complete` | the one who announced it | `{ uploadId }`, 201 |

Upload routes also answer `attachment_upload_not_found` (404), `attachment_upload_expired` (410) and `attachment_upload_in_progress` (409).

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `ATTACHMENT_MAX_MB` | `25` | Largest file (413 past it). |
| `ATTACHMENT_ALLOWED_TYPES` | images, PDF, Office, text, CSV, zip | Allowed types, comma-separated (415 otherwise). |
| `MALWARE_SCANNER` | `off` | `off`, `clamav` or `memory` (a test double). |
| `CLAMAV_HOST` | none | Host of `clamd`. Required with `clamav`. |
| `CLAMAV_PORT` | `3310` | Port of `clamd`. |
| `CLAMAV_TIMEOUT_MS` | `60000` | Time for one scan. |
| `MALWARE_SCAN_ATTEMPTS` | `5` | Tries of a scan before the retry job takes over. |
| `IMAGE_PROCESSING` | `on` | Thumbnail, preview and metadata removal for images. |
| `ATTACHMENT_TEXT_SEARCH` | `off` | Global search also finds files by their text. |
| `ATTACHMENT_TEXT_MAX_MB` | `20` | Largest file whose text is extracted. |
| `ATTACHMENT_TEXT_TIMEOUT_MS` | `30000` | Time for one extraction. |
| `ATTACHMENT_MAX_AUDIO_SECONDS` | `0` | Longest audio file. `0`: no limit but a ceiling of 7 days. |

`STORAGE_DRIVER=s3` turns on presigned uploads. `GET /v1/features` then says `presignedUploads`.

## Uploads

- A file streams to the private disk ([storage](../storage/README.md)) under `tenants/<id>/attachments/`, after the right to the record is checked.
- 415 when the type is not allowed or not the one declared. WAV, MP3, Ogg and FLAC are recognized, but allowed only when you add them to the allowed types.
- 413 past `ATTACHMENT_MAX_MB`.
- 422 `attachment_audio_too_long`. With a length limit set, 422 `attachment_audio_unreadable` when the header has no length.
- 422 `quota_exceeded` from the `storageBytes` quota ([quotas](../quotas/README.md)). It counts files and versions, not thumbnails or unfinished uploads.
- The limits are in `GET /v1/lists/{subject}` (`attachmentLimits`).
- The row and its audit entry (`attachment.added`, `.removed`) commit together.

## Direct uploads

For S3 only. `presign` answers a PUT URL bound to a key the server chose, the size and the `Content-Type`, for 10 minutes. Then call `complete`.

- `complete` copies the object to a key of the server's own, because the URL stays usable until it expires.
- It checks size and type, then continues as a normal upload (quota, audit, scan, copies).
- 413, 415 and 400 `attachment_upload_mismatch` delete the object.
- 409 `attachment_upload_incomplete` keeps the upload, so try again.
- 410 an hour after the URL expired.
- At most 100 open uploads per uploader (429).
- **The bucket needs a CORS rule** for the web app's origin (`PUT`, `content-type`).

## Resumable uploads

A session works on every storage driver, with the same checks as `presign`.

- Send chunks of 8 MiB at most. `?offset=` must equal `received`.
- A chunk counts once stored. Send a failed one again at the same offset. A retried one does no harm.
- `complete` assembles the parts. Cancel deletes them. A session lasts 24 hours.
- Until completed, a file is not an attachment, not listed and not in the quota.

## Malware scanning

- `scanStatus` is `pending` until a queue job finds the file clean. Downloading it is 409 `attachment_scan_pending`.
- An infected file is deleted, audited `attachment.rejected`, and the uploader is notified.
- A failing scanner never means clean. The job retries, then a job every five minutes queues it again. That needs the worker's `DATABASE_MAINTENANCE_URL`.
- Turning scanning off releases what is pending (`attachments.released`).
- A pending file missing from the store is dropped, audited `attachment.rejected` with `reason: missing`. A replacement gives way to the file before it. No one is notified.

## Images

JPEG, PNG, WebP and GIF get a thumbnail and a preview ([images](../images/README.md)). An original with metadata is replaced by a copy without it. `renditionStatus` is `pending`, `ready` or `failed`. This waits for the scan. A copy past the quota or `ATTACHMENT_MAX_MB` ends `failed`.

## Versions

- `version` starts at 1. `revisionNote` and `versionedAt` are on the attachment.
- A replacement or restore goes through everything an upload does, and is audited (`attachment.replaced`, `.version-restored`).
- `If-Match` with the attachment's `ETag` answers 412 `precondition_failed` if it changed. Of two racing replacements, one wins.
- 409 `attachment_busy` while the file waits for its scan or copies, `attachment_locked` for an issued document, `attachment_versions_limit` at 100.
- An infected replacement is deleted and the previous version is current again.
- A version lives as long as its attachment. A legal hold keeps all of them.

## Search inside files

With `ATTACHMENT_TEXT_SEARCH=on`, the text of plain text, CSV, PDF and DOCX files is extracted on a worker, in a sandboxed thread (no environment, 256 MB of heap, and as much for what the file unpacks to). A file over a limit keeps no text and stays. The first 200,000 characters are kept. A job every five minutes catches up. `GET /v1/search` merges the hits (`?subject=Attachment` for files only). Hits cover only records you may read now, clean files, never an issued document. Metric: `attachment_texts_extracted`.

## Issued documents

`attachStored()` with `locked` makes a file nobody removes (409 `attachment_locked`). With `fields`, the record fields it shows:

- Whoever may not read every one of them gets 404 on the file, its download, versions and restore.
- It stays in the record's list, so pages and `total` stay right. Its name shows as the record's noun with the file's extension (`invoice.pdf`), and a filter or sort by name leaves it out.
- `fields` is in no response. The text is never extracted. A share link includes it only when its own fields cover them.

## Limits

- **A record that cannot be changed keeps its files.** Adding, replacing, restoring or removing answers what an update answers (409 `approval_pending` while an approval waits). Files the app writes are not held to this.
- **A record under a legal hold keeps its files** (409 `legal_hold`).
- **A record deleted for good takes its files.** One in the recycle bin keeps them, hidden.
- A nightly job (04:05 UTC) deletes uploads an hour past expiry (`attachments.uploads-swept`).
- Realtime `record.attachments.changed` (`added`, `removed`, `scanned`, `processed`) goes to the record's watchers who may read it.
- A person's data export (`attachments`) lists the files they uploaded, not the files. With their account the files stay, uploaded by nobody. On a record under a legal hold, that happens the night after release.

## Remove it

`pnpm module:remove attachments` is a dry run, and `--apply` does it. Remove `modules/documents`, `modules/comments`, `modules/people` and `modules/shares` first. The web app's avatar section also uses it, so change that by hand. It takes avatars with it ([removing a module](../../../../../docs/removing-a-module.md)).
