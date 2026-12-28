# Data transfer

Exports lists to CSV or Excel files, and imports records from them, as background jobs. It also gives operators a copy of a tenant, and people a copy of their own data.

## What it does

- **Export:** what the list shows you, with your filters and sort, every page of it.
- **Import:** every row is checked like a create request. Valid rows are written; refused ones land in an errors file.
- **Background jobs.** The request answers 202. You follow the transfer by its id.
- **Your permissions apply,** field permissions included, when it starts and again on the worker.
- **Finished transfers are kept 7 days.** A download link works for 30 minutes.
- **A tenant's export** gives an operator every record of a tenant.
- **An account export** gives a person everything held about them.

## Exports

```bash
curl -X POST http://localhost:3000/v1/data/exports \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{ "name": "invoices", "format": "xlsx", "filters": { "status": "sent" }, "sort": "-createdAt" }'
```

The body takes `name`, `format` (`csv` or `xlsx`), `filters`, `sort`, `timezone` and `includeChildren`. `GET /v1/data` lists the names you may use. Filters and sort are refused as on the list route (400, 403 `field_forbidden`).

The columns are:

- The id and every field.
  - Money is written as `12.50 EUR`.
  - Date-times are in your time zone, named in the header.
- A reference, as its record's key: the first field unique on its own, such as a code.
  - A code unique only within a parent is written as a path, parent first: `ACME/STD/OPEN`.
  - Without a key, or if you may not read the record or a parent, or a part holds `/`, it is the id.
- What add-ons show (`tags`, `number`).
- The tenant's custom fields, one `custom.<key>` column each, multiple choices comma-separated.
- The owner and each `user` field by name ([people](../people/README.md)); the unit by name.
- `createdAt`.

A CSV starts with a byte-order mark. In both formats, text that looks like a formula gets a leading apostrophe. An Excel file has a frozen header and date cells.

## Imports

Get a file to fill from `GET /v1/data/imports/{name}/template`. The Excel one has a guide sheet, text formatting on text columns and dropdowns. Both have an example row: delete it, or it is imported.

```bash
curl -X POST http://localhost:3000/v1/data/imports \
  -H "Authorization: Bearer $KEY" \
  -F name=invoices -F dryRun=true -F file=@invoices.csv
```

The request is multipart:

| Field | Does |
| --- | --- |
| `name`, `file` | What to import, and the CSV or `.xlsx` file. Only the first sheet of a workbook is read. |
| `dryRun` | Writes nothing. `created` and `updated` say what would happen. |
| `matchOn` | The id or a unique field. A row then updates the readable record that key finds. |
| `mapping` | JSON: file header to template column, or `null` to skip it. |
| `childMode`, `childDelimiter` | For [embedded child tables](#embedded-child-tables). |

A dry run checks your right to create or change each record, child rows too. It can't know what only writing finds, such as a hook's refusal or a value already taken.

**What a cell takes:**

- A reference takes its record's key or id. A path (`ACME/STD/OPEN`) is looked up part by part.
  - A key no readable record holds is that row's error.
  - A code alone (`OPEN`) names no record that has a parent.
- Money takes the amount and its currency in one cell: `12.50 EUR`. An amount alone is that row's error.
- A `user` field takes a member's email (any case), their name if no other active member has it, or their key.
- `custom.<key>` columns are checked by the record's write. A dry run checks them the same way.
- A record with `unit: 'fromRequest'` takes `unitId`: where a new record goes. Empty means where a create naming none goes. A matched record keeps its unit.
- A date-time header may name its zone: `dueAt (Asia/Dubai)`. A mapping may set it too.

**How rows are written:**

- A CSV is read as UTF-8, else as Windows-1252 (Excel's plain "CSV"). UTF-16 is refused.
- Rows go through the record's create or update, so hooks, audit entries and events run.
- Rows are written in groups of 200, one transaction each. A refused group is retried row by row.
- Refused rows land in an errors CSV (row, field, message). Row 1 is the first under the header; blank rows are not counted.
- The uploaded file is deleted when the import ends.

An import from upload to report:

```mermaid
flowchart TD
    A[Upload a file] -->|refused| R[4xx answer]
    A -->|202| Q[queued]
    Q -->|cancelled| X[cancelled]
    Q --> W["Worker: check rights,<br/>write rows in groups"]
    W -->|"end of file or a limit"| D["completed: counts<br/>and errors file"]
    W -->|"broke or cancelled, rows saved"| D
    W -->|"broke, nothing saved"| F[failed]
    W -->|"cancelled, nothing saved"| X
```

**When an import breaks:**

- If some groups were saved, it finishes with their counts. `stopped` says why, and from which row to go on.
- If nothing was saved, or it can't finish, it fails. `error` says how many rows are saved and refused, and which were being saved.
- If its worker is lost (killed or redeployed), another runs it again within a minute.
- An import that had saved rows, or one retried at `/v1/ops/queues`, fails instead. It says where to go on, so no row is written twice.

**Saved mappings** keep a column mapping for the tenant. Whoever may run the import may list, save and delete them. `stale` lists targets you may no longer import.

## Status

- `GET /v1/data/transfers` shows only your own transfers in this tenant.
- A finished transfer is kept for 7 days, with its files.
- You hear `data.progress`, `data.export-ready`, `data.import-finished` or `data.failed` over realtime.

**Links** (`url`, `errorsUrl`) are signed each time you read the transfer. You get one only while it is kept and you still hold the right it was started with:

- `Access.exportTenants` for a tenant's export,
- reading the data for an export,
- importing it for an import's error report.

A link works for 30 minutes and never past `expiresAt`. Without the right, the transfer shows with no link.

**Cancel** with `POST /v1/data/transfers/{id}/cancel`:

- One that waits never runs and reads `cancelled`.
- A running export stops at its next page and leaves no file.
- A running import stops within 200 records. If it saved nothing, it reads `cancelled`.
- If it saved rows, they stay. It reads `completed`, and `stopped` says where to go on.
- One that has ended stays as it is.

**Audited:** `data.export-started` or `data.import-started`, then `data.exported`, `data.imported` or `data.import-checked` (dry run). Also `data.export-cancelled`, `data.import-cancelled`, `importMapping.created` and `importMapping.deleted`. An administrator acting as a person is named in them.

## A tenant's export (operators)

`POST /v1/tenants/{id}/export` with `{ "format": "csv" }` queues every record of that tenant.

- **Who:** an operator with `Access.exportTenants` and a recent sign-in. Never an agent, never while impersonating.
- **Follow it** at `GET /v1/data/transfers/{id}` in your own tenant. The link needs `Access.exportTenants` still.
- **One row per record:** `kind` (its table; `tenant`; `member` for member accounts), `id`, `data` (JSON).
- **Left out:** secrets (hashes, keys), encrypted columns and blind indexes, and columns withheld from the app (`withholdColumns()`). Stored files appear as their rows only.
- **Audited:** `data.export-started` and `data.exported` in your tenant, `tenant.export-requested` in both.
- It is not an export name: `POST /v1/data/exports` answers 404 for it.

## Account export

`POST /v1/account/export` with `{ "format": "csv" }` gives a person a copy of everything held about them.

- **One row per record:** `kind`, `tenantId`, `id`, `data` (JSON), from every module's `@PersonalData()` section.
- **Follow it** at `GET /v1/account/exports/{id}`. The link lasts 30 minutes at most.
- **Kept 7 days,** then the file is deleted and the export shows no `url`.
- **Users only,** never while impersonating. A new request makes a new file.
- **Cancel** with `POST /v1/account/exports/{id}/cancel`: no file is left. Audited `data.export-cancelled`.

It needs `QueuesModule`, `StorageModule`, `SharedLocksModule` and `PersonalDataModule`.

## Use it

```bash
pnpm feature:add invoices --addons data-transfer
```

By hand, one import makes a record exportable and importable, under its path (`invoices`):

```ts
import { DataTransferModule } from '../../modules/data-transfer/data-transfer.module.js';

// In the feature module's imports:
DataTransferModule.forRecord(INVOICE);
```

The app needs `QueuesModule`, `StorageModule` and `SharedOutboxModule`. `GET /v1/lists/{subject}` then reports `capabilities.transfer`.

- **Your own columns:** mark a provider `@TransferColumns()` (`data-transfer.columns.ts`) and implement what you need: `exportColumns`, `importColumns`, `importReader`, `importCheck`. [Custom fields](../custom-fields/README.md) does this.
- **React to a finished transfer:** subscribe to `transferFinished` (`data.transfer-finished`, `data-transfer.events.ts`) with `@OnDomainEvent()`. Scheduled reports do.

### Rows that are no record's

A list that is not a record (a log, the lines of a report) is exported by a provider marked `@ListExport()`, in a module that imports `DataTransferModule`:

```ts
import { ListExport, type ListExporter } from '../../modules/data-transfer/list-exporters.js';

const filters = z.object({ from: z.iso.date(), to: z.iso.date().optional() });

@ListExport()
@Injectable()
export class MovementsExport implements ListExporter<typeof filters> {
  readonly name = 'stock-movements'; // unique, record paths included
  readonly label = 'Stock movements';
  readonly subject = 'StockMovement'; // what one must be able to read
  readonly columns = [{ key: 'at', type: 'datetime' as const }, { key: 'quantity' }];
  readonly filters = filters;

  constructor(private readonly movements: MovementsRepository) {}

  pages(principal: RequestPrincipal, query: z.output<typeof filters>) {
    return this.movements.pages(principal, query); // yields one batch of rows at a time
  }
}
```

- It is listed, exported, scheduled ([reports](../reports/README.md)), counted, cancelled and kept like a record's export. It has no import.
- `read` on its subject and its filters are checked when it is started or saved, and again at each run.
- **`pages()` must answer only what the principal may read** (`AccessService.sqlFilter(principal, subject, 'read')`). Page by keyset, not by offset.
- Filters arrive as text, so use `z.coerce` for numbers. An unknown filter is a 400, and so is `sort` unless the schema names it.

## Embedded child tables

A child record can travel in its parent's exports, imports and templates. Both records use this module; the child says where it goes:

```bash
pnpm feature:add invoice-lines --addons data-transfer --embed-in invoiceId:lines
```

```ts
DataTransferModule.forRecord(INVOICE_LINE, {
  embedIn: { field: 'invoiceId', prefix: 'lines' },
});
```

The app does not start unless:

- `field` is a `field.ref()` to a record that also uses this module,
- it is not the record itself, and there is one level only,
- the prefix is unique, is no parent field, and is not `id`, `owner`, `ownerId`, `unit`, `unitId`, `createdAt` or `custom`.

**The file:**

- Child columns are `<prefix>.<field>`, next to the parent's, without the parent reference.
- More child rows go on lines right below. Leave the parent cells blank, or repeat the same parent key.
- A continuation row with other parent values, or another unit, fails its group. A key that comes back later is refused.
- Several child tables share the lines, one column set each.
- A child is created only when one of its `<prefix>.*` cells has a value.

**Importing:**

- `childMode` with `matchOn`: `merge` (default) updates matching children and keeps the rest. `replace` also removes children not listed. Blank or unmapped child columns remove nothing.
- Children match by id, or by a `unique({ within })` field.
- If you use only one column of a child table (`notes.body`), several file headers may map to it. `childDelimiter` (`,`, `;` or `|`) also splits one cell into several rows.
- A parent and its children are saved together or not at all. Errors name the row and `<prefix>.<field>`.
- A new child of a `unit: 'fromRequest'` record goes to `<prefix>.unitId`, else its parent's unit.
- A parent has at most 1,000 children. A group cut by the row limit is dropped whole.
- The result reports `childrenImported`.

**Permissions:** you need `create` on the child to import its columns, and `read` (or `readThrough`) to export them. `GET /v1/data` lists the `children` you may use. An export includes them unless `includeChildren` is `false`.

## Routes

"You" below means a signed-in user or API client.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/data` | You | What you may export and import, and your import limits. |
| `POST /v1/data/exports` | Read the data | Starts an export. 202; 400, 403 `field_forbidden`, 404, 429. |
| `POST /v1/data/imports` | May import it | Starts an import. 202; 400, 403, 404, 413 (over the size limit), 415 (another type), 429. |
| `GET /v1/data/imports/{name}/template` | May import it | A file to fill (`?format=`, `?timezone=`). 404. |
| `GET /v1/data/imports/{name}/mappings` | May import it | The saved mappings. 404. |
| `POST /v1/data/imports/{name}/mappings` | May import it | Saves one. 400, 404, 409 `import_mapping_taken`. |
| `DELETE /v1/data/imports/{name}/mappings/{id}` | May import it | Deletes one. 204; 404. |
| `GET /v1/data/transfers` | Your own | Newest first, by cursor (`?kind=`, `?status=`). |
| `GET /v1/data/transfers/{id}` | Your own | Progress, result and links. 404. |
| `POST /v1/data/transfers/{id}/cancel` | Your own | Cancels it. 404. |
| `POST /v1/tenants/{id}/export` | Operator, `Access.exportTenants` | A tenant's export. 202; 404, `reauthentication_required`. Optional `Idempotency-Key`. |
| `POST /v1/account/export` | Signed-in user | A copy of your data. 202; 403 `not_while_impersonating`, 429. |
| `GET /v1/account/exports` | Signed-in user | Your copies, newest first. |
| `GET /v1/account/exports/{id}` | Signed-in user | One copy and its link. 404. |
| `POST /v1/account/exports/{id}/cancel` | Signed-in user | Cancels it. 404. |

A filtered transfer list may hold fewer than `limit` items while `nextCursor` is set. Follow it until it is null.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `IMPORT_MAX_BYTES` | `52428800` | The largest import file, in bytes. |
| `IMPORT_MAX_ROWS` | `1000000` | The most data rows in one import. |
| `TRANSFER_TIMEZONE` | `UTC` | The time zone of dates when neither the request nor the user names one. |

A tenant's administrator may lower the two import limits. A value above the deployment's is refused (400 `setting_not_allowed`).

| Setting | Does |
| --- | --- |
| `dataTransfer.importMaxMiB` | The tenant's largest import file, in MiB. |
| `dataTransfer.importMaxRows` | The tenant's most rows per import. |

## Limits

- **Import limits.** They are fixed when the file is uploaded.
  - At the row limit, or past 10,000 errors (a row may have several), the import stops and finishes. What was written stays.
  - `stopped` and the errors CSV's last line name the first row not read, and why.
  - A file over 1,000 columns (to its last named one) is refused. So is a row of more than 16,384 cells.
- **How many a person may start.** For one user or API client:
  - 10 exports and 10 imports a minute (429 `rate_limited`).
  - 5 waiting or running at once in a tenant (429 `too_many_transfers`). A report run by hand counts.
  - Account exports have the same two limits, counted apart.
  - Scheduled reports and a tenant's export are not counted or refused.
- Each worker process runs two exports or imports at a time, for everyone.
- A saved mapping has at most 200 columns, and an import at most 50 mappings.
- A code page other than UTF-8 is read as Windows-1252.

## How it works

- Exports and imports run on the `data-transfers` queue, account exports on `account-exports`.
- An export reads through the record's store and presenter, so permissions, redaction and add-ons apply.
- A tenant's export reads every tenant table, scoped to that tenant. A test fails on a column named like a secret (`hash`, `token`, `secret`) that `secretColumns()` does not declare or list as none.
- A sweep deletes transfer files older than 7 days every night at 04:35 UTC, deactivated tenants too. It needs `SharedLocksModule`.
- An account export's file is deleted by a delayed job on its own queue. If that job can't be queued, the export fails and the file is deleted.

## Remove it

`pnpm module:remove data-transfer` is a dry run; `--apply` does it. Remove `forms`, `custom-fields` and `reports` first, in that order. Put web app code that calls its routes between `// capability:data-transfer begin` and `end` comments; the dry run names the files. See [removing a module](../../../../../docs/removing-a-module.md).
