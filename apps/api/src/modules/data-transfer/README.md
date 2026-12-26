# data-transfer

Exports of a record's list to CSV or Excel, and imports from CSV or Excel,
as background jobs on the `data-transfers` queue.

## Taking part

A record is exportable and importable when its feature module imports
`DataTransferModule.forRecord(DECLARATION)`. Its name in the routes is the
record's path (`test-items`). That brings `DataTransferModule` along (the
routes under `/v1/data`, the queue and its processor; `GET /v1/data` lists
what the caller may export and import). Needs QueuesModule,
StorageModule and SharedOutboxModule in the app.

### Rows that are no record's

A module whose list is not a record (a log it appends to, the lines of a report
over a period) marks a provider `@ListExport()` (list-exporters.ts) and imports
`DataTransferModule`:

```ts
const filters = z.object({ from: z.iso.date(), to: z.iso.date().optional() });

@ListExport()
@Injectable()
export class MovementsExport implements ListExporter<typeof filters> {
  readonly name = 'stock-movements'; // in the routes; unique, a record's path included
  readonly label = 'Stock movements';
  readonly subject = 'StockMovement'; // what one must be able to read
  readonly columns = [
    { key: 'at', type: 'datetime' as const },
    { key: 'quantity' },
  ];
  readonly filters = filters;
  constructor(private readonly movements: MovementsRepository) {}

  pages(principal: RequestPrincipal, query: z.output<typeof filters>) {
    return this.movements.pages(principal, query); // yields one batch of rows at a time
  }
}
```

It is then in `GET /v1/data` and exported, scheduled (modules/reports),
counted, cancelled and kept as a record's list is; it has no import. The right
to `read` its subject and its filters are checked when it is started or saved,
and again at each run. **`pages()` answers for the rows**: read only those the
principal may (`AccessService.sqlFilter(principal, subject, 'read')`), by a
keyset, not an offset. Filters arrive as texts (`z.coerce` for a number); one
the schema does not name is a 400, and so is a `sort` unless it names `sort`.

## Exports

`POST /v1/data/exports { name, format, filters, sort, timezone, includeChildren }` answers
202 with the transfer's id. It takes what the record's list route takes, and
the same 400s and 403 `field_forbidden`. The worker walks every page of the
list as the caller (`RecordStore.findPage()` and `RecordPresenter.many()`,
so permissions, field redaction and add-ons apply). It writes the file to the
private disk. `GET /v1/data/transfers/{id}` then gives a signed link that
works for 30 minutes (see Status: only while the transfer is kept and the
caller still may read the record).

The columns are:

- the id and every field. Money is written as `12.50 EUR`. Date-times are
  in the reader's zone, named in the header. A reference is written as its
  record's key (`recordKey()`): the first field of it unique on its own (a
  code, a number), or, for a record whose code is unique within its parent
  only (`unique({ within: 'productId' })`), a path of keys, the parent's
  first: `ACME/STD/OPEN` (the status OPEN of the product STD of the company ACME).
  Else, and when the caller may not read that record or one of its parents,
  or a part holds a `/`, as its id.
- what the add-ons show (`tags`, `number`);
- the tenant's custom fields, one column each, `custom.<key>` (multiple choices comma-separated);
- the owner by name (`@ActorNameSource()`, modules/people; its key without
  it), and each `user` field by name too, the unit by name for a record with units (a field referring to a
  unit too), and `createdAt`.

A CSV starts with a BOM, and its formula-like text is quoted. An Excel file
has a frozen header and date cells.

## Imports

`POST /v1/data/imports` is multipart, with these fields:

- `name` and `file`;
- `dryRun`: nothing is written, and `created` and `updated` say how many
  records the import would make or change. The caller's right to create each
  one is checked; with `matchOn`, each record is looked up and the right to
  change it checked; their child rows the same way. What only writing finds
  (an add-on's hook, a value already taken) is not known;
- `matchOn`: the id or a unique field. A row then updates the record that
  key finds among the caller's readable ones.
- `childMode`: with `matchOn`, `merge` (default; upserts matching embedded child rows and keeps unlisted ones) or `replace` (removes omitted child rows, diffing by child id or `unique({ within })` key when declared). Blank or unmapped child columns leave existing children untouched.
- `childDelimiter`: `,`, `;`, or `|`, to split multi-value cells into separate child rows when only one non-`id` column of that child table is mapped (ignored when two or more columns of that child table are mapped).
- `mapping`: JSON, file header to template column, or null to skip a column.

A reference's cell takes its record's key or its id: a key is looked up
once per import among the live records the caller may read, and one none of
them holds is that row's error (`No customer whose code is "X".`), as one
they may not read. A path (`ACME/STD/OPEN`) is looked up a part at a time,
each within the one before it; the code alone (`OPEN`) names no record that
has a parent. A `user` field's cell takes a member's email (any case),
their name when no other active member has it, or their key; anything else
is that row's error, so an export, which writes names, is imported back as
it is while names differ. A record with `unit: 'fromRequest'` takes a `unitId`
column too, a unit's id: where the new record goes (one found by `matchOn`
keeps its unit). Left empty, it goes where a create that names none does.

A file may have `custom.<key>` columns: they are put in the row's `custom` and checked by the record's own write (a bad value is that row's error); a dry run, which writes nothing, checks them the same way (the add-on's `importCheck()`).

The upload streams to the disk under the tenant's prefix. A CSV is read as
UTF-8, or as Windows-1252 (Excel's plain "CSV") when it is not valid UTF-8;
UTF-16 is refused, and any other one-byte code page is taken for
Windows-1252. Each row is the record's create body: it is validated by the
field schemas and the field permissions, then written through
`RecordStore.create()` or `update()`, so hooks, audit and events run. Rows
are written in groups of 200, each group in one transaction. A refused group
is retried row by row. Every refused row lands in an errors CSV (row, field,
message). Rows are counted from the first under the header, blank ones left
out. The upload is deleted when the import ends.

An import that breaks part-way (the database goes away, a row the code did
not expect) writes nothing more. The groups already saved stay, so it
finishes with their counts, and `stopped` says why and from which row of the
file to go on. When it had saved nothing, or cannot finish, it fails, and
`error` says how many rows are saved and refused, if any are saved, and which
were being saved at that moment.

A transfer whose worker was lost (killed, or a redeploy that didn't wait) is
run again by another one, within a minute. An import that had saved rows is
the exception, as is one retried at `/v1/ops/queues`: it fails and says where
to go on, so no row is written twice.

`GET /v1/data/imports/{name}/template` gives a file to fill. The Excel
template has a guide sheet, Text (`@`) formatting on text columns, and dropdowns. Saved mappings live under
`/v1/data/imports/{name}/mappings`, at most 50 per import.

## Embedded child tables

A single-level child record can opt into its parent's exports, imports, and templates via child-side registration:
`DataTransferModule.forRecord(CHILD, { embedIn: { field: '<parentRefField>', prefix: '<prefix>' } })` (with `pnpm feature:add`, `--addons data-transfer --embed-in <parentField>:<prefix>`).

- **Boot checks (`RecordTransfers.onModuleInit()`):** verifies `<parentRefField>` is a `field.ref()` whose target record also opted into `DataTransferModule`, rejects self-embedding and multi-level nesting, and ensures prefixes are unique and do not collide with parent fields or reserved names (`id`, `owner`, `ownerId`, `unit`, `unitId`, `createdAt`, `custom`).
- **Spreadsheet contract:** child columns sit alongside parent columns as `<prefix>.<field>` (with the parent FK omitted). Continuation rows use either blank parent cells right below the parent row or the same contiguous parent key (a continuation row whose non-blank parent fields, or a new record's unit, conflict with the first row fails its group; `seen` only rejects non-contiguous duplicate keys). Multiple embedded child tables pack vertically (`max(1, ...childCounts)` rows per parent, no Cartesian product); child rows are created only when at least one `<prefix>.*` cell is non-empty. Excel templates add a second blank-parent continuation example row when writable children exist.
- **Single-field shorthand:** when only one non-`id` column of an embedded child is used (e.g. `notes.body`), multiple source headers can map to that column (stored as an array of values in `readRecords()`), and `childDelimiter` can split delimited cells into multiple child rows.
- **Permissions, transactions & limits:** `GET /v1/data` lists `children` (`{ prefix, name }`) per export/import and filters `<prefix>.*` columns by child permissions (`create` on imports; `read` or `readThrough` on exports). Parent and all child writes commit atomically per parent group (~200 groups per batch with per-group fallback), putting a new `unit: 'fromRequest'` child in the unit `<prefix>.unitId` names, else its parent's (one the import finds keeps its own), reporting exact 1-based row numbers and `<prefix>.<field>` in `errors.csv`, capping child rows at `MAX_CHILDREN_PER_PARENT` (1,000), and discarding any incomplete parent group straddling `IMPORT_MAX_ROWS`. On exports (`includeChildren`, default `true`), `DataTransferRepository.recordsWhere()` batch-loads children per page and packs continuation rows cleanly for export -> edit -> re-import round-trips; import status reports `childrenImported`.

## A tenant's export (operators)

`POST /v1/tenants/{id}/export { format?: csv | xlsx }` (`@OperatorOnly()`, `Access.exportTenants`,
a recent sign-in, optional Idempotency-Key) queues an export of every record of
that tenant on the same queue and files: 202 with a transfer id, followed at
`GET /v1/data/transfers/{id}` in the operator's own tenant (30 minute link,
only while the operator still holds `Access.exportTenants`). One row per
record: `kind` (its table; `tenant`; `member` for the members' accounts), `id`, `data`
(JSON). The tables come from `tenantTables()` (core/tenancy), keyset-paged by primary
key or a unique index, each page read in that tenant's scope and filtered by its
`tenant_id`. Left out: the columns a table declares with `secretColumns()`
(core/database, next to the table: a credential's hash, a secret) and every encrypted
column and blind index. A test fails on a tenant column named like a secret
(`hash`, `token`, `secret`…) that is not declared, unless it is listed there as not one; stored files appear as their rows only. The worker checks the operator
again. Audited: `data.export-started` and `data.exported` in the operator's tenant, and
`tenant.export-requested` in both tenants. It is no export name: `POST /v1/data/exports`
answers 404 for it.

## How many a person may start

A person, or an API client, starts at most 10 exports and 10 imports a minute
(429 `rate_limited`), and has at most 5 of both waiting or running at once in a
tenant (`MAX_OPEN_TRANSFERS`, 429 `too_many_transfers`): the workers run two at
a time, for everyone. A cancelled one no longer counts. A report run by hand is
one of them. An account export has
the same two limits, counted on its own. Neither counted nor
refused: a scheduled report's runs (`startExport({ scheduled: true })`) and an
operator's export of a tenant.

## Import limits

`IMPORT_MAX_BYTES` and `IMPORT_MAX_ROWS` are the deployment's ceilings. The
tenant settings `dataTransfer.importMaxMiB` and `dataTransfer.importMaxRows`
may only lower them. The limits are resolved when the upload arrives and
kept with the job. An import that reaches the row limit, or more than 10,000
refused rows, stops reading there and finishes: what was written stays and is
counted, and `stopped` and the errors CSV's last line name the first row not
read and why. A file of more than 1,000 columns, counted to its last named
one, is refused, and so is one with a row of more than 16,384 cells, Excel's
own limit, empty ones included.

## Status

`GET /v1/data/transfers` and `/{id}` show only the caller's own
transfers, in this tenant. A finished transfer is kept for 7 days
(`TRANSFER_KEPT_MS`, transfer-retention.ts: the jobs, `expiresAt`, the links
and the files all go by it). When a
transfer ends, `transferFinished` (`data.transfer-finished`) is published
(data-transfer.events.ts). Scheduled reports subscribe to it. Whoever started
it hears `data.progress`, `data.export-ready`, `data.import-finished` or
`data.failed` over realtime. Audited: `data.export-started` or
`data.import-started`, then `data.exported`, `data.imported` or
`data.import-checked` (a dry run); saved mappings `importMapping.created|deleted`.
Started by an administrator acting as its person, a transfer and the records it
writes say so there, as a request does.

`POST /v1/data/transfers/{id}/cancel` cancels one of the caller's own, and
answers with the transfer. One that waits reads `cancelled` from then on and
never runs. One that runs is ended by its worker, which looks for the mark on
the job at each page of an export and every 200 records of an import: an export
leaves no file and reads `cancelled`, and so does an import that had saved
nothing. What an import had saved stays: it reads `completed`, and `stopped`
says from which row of the file to go on. One that has ended stays as it is.
Its person hears `data.failed`, and `transferFinished` says `cancelled`.
Audited: `data.export-cancelled`, `data.import-cancelled`.

The links (`url`, `errorsUrl`) are signed in one place, each time a
transfer is read, and only:

- while the caller still holds the right the transfer was started with,
  checked as the start and the worker check it: `Access.exportTenants` for a
  tenant's export (`TenantExport.allowed()`), reading the record for an
  export, importing it for an import's report;
- while it is kept: a link works for 30 minutes (`TRANSFER_LINK_TTL_MS`) and
  never past `expiresAt`.

Otherwise the transfer is still shown, its status and rows, with no link.

`TransferFilesSweep` (transfer-files.sweep.ts, every night at 04:35 UTC on
one instance) deletes the files under every tenant's `tenants/<id>/transfers/`
(exports, import reports, uploads an import never got to) written longer ago
than `TRANSFER_KEPT_MS`, the disk's own listing telling their age. It walks
the tenants, deactivated ones too. Needs SharedLocksModule in the app.

Another module's own columns: a provider marked `@TransferColumns()` (data-transfer.columns.ts) implements `exportColumns`, `importColumns` and `importReader` for the records it applies to. Custom fields do (`custom-fields.transfer.ts`); data-transfer imports none of them.

`TRANSFER_TIMEZONE` is the zone of dates when the caller has none.

## Account export

`AccountExportsModule` (account-exports.*) gives a person a copy of
everything held about them. `POST /v1/account/export { format }` answers 202
with an id; a worker on the `account-exports` queue walks every module's
`@PersonalData()` section (`PersonalDataService.export()`) and writes one row
per record (`kind`, `tenantId`, `id`, `data` as JSON) under
`accounts/<id>/exports/`. `GET /v1/account/exports` lists them and
`GET /v1/account/exports/{id}` gives the link (30 minutes, never past
`expiresAt`), kept 7 days: after that the export is shown with no `url`.
`POST /v1/account/exports/{id}/cancel` cancels one that waits or runs: it
reads `cancelled`, leaves no file and gives its place back (audited
`data.export-cancelled`, in no tenant).
Once the file is written, the worker adds a delayed `expire` job on the same
queue (`delay: TRANSFER_KEPT_MS`, id `<export id>-expiry`) that deletes that
file and nothing else, so the cleanup costs one job per export, never a
listing of the accounts' files. A worker down at the deadline deletes it when
it is back; the job is removed once done and kept with the failed ones
otherwise (retry at `/v1/ops/queues`). If it cannot be queued, the file is
deleted and the export fails: ask again. A new request is a new export with a
file and an expiry of its own. Users only, never while impersonating, within
the two limits above. Needs
QueuesModule, StorageModule, SharedLocksModule and PersonalDataModule.

Add-on: `pnpm feature:add --addons data-transfer` ([adding-a-feature](../../../../../docs/adding-a-feature.md), `data-transfer.addon.js`): exports to and imports from CSV or Excel.
