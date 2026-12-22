# modules/documents

A record's PDF: filled from a template with the fields the requester may
read, rendered by [Gotenberg](https://gotenberg.dev) on a worker (queue
`documents`), stored on the private disk (modules/storage). Off without
`GOTENBERG_URL`.

## In a record's module

```ts
imports: [DocumentsModule.forRecord(INVOICE, { template: 'invoice', dir })];
```

Without options the module's own `pdf-record` template lists the record's
fields. `dir` is a `templates/` folder holding `<template>.html` (and
`<template>.<locale>.html`); `pdf-layout` wraps it. Handlebars syntax
(@nestjs/mail's engine), every `{{ value }}` escaped; nothing remote (inline
CSS, `data:` images). The context has `title`, `record` (field to text),
`rows` and `labels`. The text is in the document's language: money, dates and
yes or no as it writes them, a choice as the feature's catalog says
(`i18n/<locale>.json`, under the web app's key: `invoices.enums.status.sent`),
else its name in words. A person (`field.user()`) is their name, or their key
when they have none. A linked record stays its id: everyone who may read the
record gets the same PDF, and not all of them may read the linked one. To
print its name, keep that name in a read-only field of the record.

## Routes

- `POST /v1/<path>/{id}/pdf` (`Idempotency-Key`, `?lang=`): 202 `{ id, status }`.
  Whoever may read the record; 10 a minute per user; 409 `document_pending`;
  503 `documents_unavailable`. When a document was issued from the record
  as it is now (`record_updated_at`) with the brand, the template and its
  people's names as they are now (`brand`: a hash of the name, colour, logo
  file and the template folders' files, `DocumentTemplates.hash()`, and of
  those names), in the same language, time zone and readable fields, that one
  is answered, `status: completed`: repeats render and store nothing. A
  corrected template, a new name or a deleted account shows in the next
  document; those issued stay as they are, a deleted person's name included.
- `GET /v1/<path>/{id}/documents`: the record's documents, newest first, paged.
- `GET /v1/documents/{id}`: state; `GET /v1/documents/{id}/download[?inline=true]`:
  302 to a five-minute signed link. Both need the right to read the record
  and every field the PDF shows (404 otherwise).
- `GET /v1/lists/{subject}`: `capabilities.pdf` and `documentTemplates`.

The issued PDF is also a locked attachment of the record (modules/attachments: `attachmentId` on the document, in the `document.ready` event and in the record's attachments; nobody removes it, 409 `attachment_locked`). The layout shows the tenant's brand (name, colour, logo: `BrandingService.forDocument()`), and the record's documents list gives `issuedByName` (modules/people). Realtime: `document.ready`, `document.failed`. Audited: `document.requested`,
`document.issued`, `document.failed`. A render claims the document with a
token and its own file key, so a job run twice issues one PDF. Transient
failures are retried (`DOCUMENTS_RENDER_ATTEMPTS`); a refused page or an
inactive requester fails at once. A record merged into another
gives it its documents, those not issued yet too: a queued
one shows the survivor. Only one whose requester already waits for the
survivor's stays, and fails. A record deleted for good takes its
documents with it, and their attachments, whose files go once the purge
commits (modules/storage's `StoredFiles`). A person's documents are in their data export (`documents`) and stay
with their records, asked for by nobody, when their account is deleted (on a
record under a legal hold, from the night after its release).
`GET /v1/features` reports `documents` (whether GOTENBERG_URL is set).

## Variables (`documents.config.ts`)

GOTENBERG_URL, GOTENBERG_TIMEOUT_MS (30000), DOCUMENTS_RENDER_ATTEMPTS (3).

## Gotenberg

Its own container, reachable by the workers only: never Chromium in the
worker. In development:

```bash
docker compose -f compose.dev.yaml --profile documents up -d --wait
# then GOTENBERG_URL=http://127.0.0.1:3100 in apps/api/.env
```

A deployment starts it the same way (`compose.dev.yaml` has the flags):
`--chromium-allow-list=^file:///tmp/`, `--chromium-deny-private-ips`,
`--chromium-deny-public-ips` and `--chromium-disable-javascript` (the page
loads nothing but itself and runs no script), `--api-disable-download-from`,
`--webhook-disable`, and an `--api-timeout` longer than
`GOTENBERG_TIMEOUT_MS`. No published port, and a network with no way out.

Add-on: `pnpm feature:add --addons documents` ([adding-a-feature](../../../../../docs/adding-a-feature.md), `documents.addon.js`): a record's PDF, from templates/<item>.html.

Remove: `pnpm module:remove documents` ([removing-a-module](../../../../../docs/removing-a-module.md)).
