# Documents

A PDF of a record, filled from a template with the fields the requester may read. [Gotenberg](https://gotenberg.dev) renders it in the background.

## What it does

- **Off without `GOTENBERG_URL`.** `GET /v1/features` reports `documents`.
- **Asking is quick.** You get an id at once. A worker renders the PDF on the `documents` queue and stores it on the private disk ([storage](../storage/README.md)).
- **The requester hears the result** over realtime: `document.ready { id, subject, recordId, attachmentId }` or `document.failed { id, subject, recordId, error }`.
- **An issued PDF never changes.** It is also a locked attachment of the record. Nobody removes it (409 `attachment_locked`).
- **Repeats render nothing.** You get the issued document back (`status: completed`) if all of these are unchanged:
  - the record,
  - the brand, the template files and the names of people on the page,
  - the language, the time zone and the fields you may read.
- **A new name or template** shows in the next document. Issued ones stay as they are.
- **The page carries the tenant's brand:** name, colour and logo.
- **Language** comes from the request (`?lang=`, `X-Lang`, your saved language), right to left where needed. Times use your time zone, else UTC.
- **Merge and delete follow the record.** A merged record's documents move to the survivor. A record deleted for good takes them and their files.
  - A document still queued shows the survivor. It fails if its requester already waits for one of the survivor's.
- **Audited:** `document.requested`, `document.issued`, `document.failed`.
- **Personal data:** a person's documents are in their data export. When the account is deleted, they stay with their records, asked for by nobody. A legal hold delays that until its release.

## Use it

```bash
pnpm feature:add invoices --addons documents
```

It adds `templates/invoice.html` to the feature. By hand:

```ts
import { join } from 'node:path';
import { DocumentsModule } from '../../modules/documents/documents.module.js';

// In the feature module's imports:
DocumentsModule.forRecord(INVOICE, {
  template: 'invoice',
  dir: join(import.meta.dirname, 'templates'),
});
```

Without options, the module's `pdf-record` template lists the record's fields.

In development, start Gotenberg and set `GOTENBERG_URL=http://127.0.0.1:3100` in `apps/api/.env`:

```bash
docker compose -f compose.dev.yaml --profile documents up -d --wait
```

Then ask for a PDF, follow it, and download it:

```bash
curl -X POST http://localhost:3000/v1/invoices/$ID/pdf \
  -H "Authorization: Bearer $KEY" -H "Idempotency-Key: $(uuidgen)"
curl http://localhost:3000/v1/documents/$DOCUMENT -H "Authorization: Bearer $KEY"
curl -L http://localhost:3000/v1/documents/$DOCUMENT/download -H "Authorization: Bearer $KEY" -o invoice.pdf
```

## Templates

- `dir` holds `<template>.html`, and `<template>.<locale>.html` for a language of its own. The module's `pdf-layout` wraps it.
- The syntax is Handlebars. Every `{{ value }}` is escaped.
- Nothing remote loads: use inline CSS and `data:` images.
- The context has `title`, `record` (field to text), `rows` (label and value) and `labels`.
- Money, dates and yes or no are written in the document's language.
- A choice uses the feature's catalog (`i18n/<locale>.json`, key `invoices.enums.status.sent`), else its name in words.
- A person (`field.user()`) shows their name, or their key when they have none.
- A linked record shows its id, because not everyone who reads this record may read that one. To print its name, keep the name in a read-only field.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/<records>/{id}/pdf` | Read the record | Needs `Idempotency-Key`; takes `?lang=`. 202 `{ id, status }`. |
| `GET /v1/<records>/{id}/documents` | Read the record | Its documents, newest first, paged, with `issuedByName`. 404. |
| `GET /v1/documents/{id}` | Read the record and every field shown | State, and `error` with `errorCode`. 404. |
| `GET /v1/documents/{id}/download` | Read the record and every field shown | 302 to a link that lasts five minutes. `?inline=true` shows it in the browser. 404, also when not issued yet. |

`POST /v1/<records>/{id}/pdf` also answers:

- 400: no `Idempotency-Key`. 422: the key was used for another request.
- 404: no such record that you may read.
- 409 `document_pending`: your document of it in this language is still rendering.
- 429 `rate_limited`: more than 10 a minute from one user. API clients have their quotas.
- 503 `documents_unavailable`: `GOTENBERG_URL` is not set.

`GET /v1/lists/{subject}` reports `capabilities.pdf` and `documentTemplates`.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `GOTENBERG_URL` | none (documents are off) | Where Gotenberg is. |
| `GOTENBERG_TIMEOUT_MS` | `30000` | One render's limit; a slower one is tried again. |
| `DOCUMENTS_RENDER_ATTEMPTS` | `3` | Tries per document, the first included, at most 10. |

## Limits

- Temporary failures are retried, with backoff from 1 s. A page Gotenberg refuses, or a requester no longer active, fails at once.
- `errorCode` is `principalGone`, `recordGone`, `rejected` or `unavailable`.

## Running Gotenberg

Run it in its own container, reachable by the workers only. Never run Chromium inside the worker. Give a deployment the flags of `compose.dev.yaml`:

- `--chromium-allow-list=^file:///tmp/`, `--chromium-deny-private-ips`, `--chromium-deny-public-ips`
- `--chromium-disable-javascript`: the page loads nothing but itself and runs no script.
- `--api-disable-download-from`, `--webhook-disable`
- an `--api-timeout` longer than `GOTENBERG_TIMEOUT_MS`

Publish no port, and give it a network with no way out.

## How it works

A render claims the document with its own token and file key. So a job that runs twice issues one PDF.

## Remove it

`pnpm module:remove documents` is a dry run; `--apply` does it. It refuses while the web app calls the download route. Put that part between `// capability:documents begin` and `// capability:documents end`; the dry run names the files. See [removing a module](../../../../../docs/removing-a-module.md).
