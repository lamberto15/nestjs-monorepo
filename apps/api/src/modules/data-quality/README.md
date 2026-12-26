# Data quality

Finds what is wrong with records across a tenant: missing values, duplicates, references to deleted records and broken rules. A person fixes the record, or dismisses the finding as right as it is.

## What it does

- **It never changes a record.** A background scan only writes findings.
- **Four checks:**
  - `missing`: a recommended field is empty (null, or blank text). A suggestion.
  - `duplicate`: another live record has the same value, whatever its case. A suggestion.
  - `rule`: the record breaks a rule you wrote. You choose `error` or `suggestion` (the default).
  - `reference`: a `ref` field points at a record in the recycle bin. An error, always checked.
- **A finding lasts while it holds.** A scan or a recheck that no longer finds it deletes it.
- **A dismissed finding stays dismissed** while it holds. One that stops holding and comes back is new.
- **You see only what you may read.** See [Who sees what](#who-sees-what).
- **One scan at a time per tenant.** It runs on the `data-quality` queue, 500 records per job.
- **Old findings are deleted** every night at 04:55 UTC, dismissed ones too. See the setting below.
- The web app has a dashboard for the findings.

## Use it

Generate a feature with the add-on:

```bash
pnpm feature:add invoices --addons data-quality
```

It recommends the optional text fields and adds no `duplicates` rule. Add your own checks in the feature module:

```ts
import { DataQualityModule } from '../../modules/data-quality/data-quality.module.js';

// In the feature module's imports:
DataQualityModule.forRecord(INVOICE, {
  recommended: ['email', 'phone'],
  duplicates: ['name'],
  rules: [
    {
      name: 'paid-has-date',
      expect: "status != 'paid' or paidOn != null",
      severity: 'error',
      message: 'A paid invoice has a payment date.',
    },
  ],
});
```

- A rule is written in the [expression language](../expressions/README.md), over the record's fields as the API shows them.
- A rule makes a finding when it is `false`. An empty input makes it null, which `recommended` is for.
- A rule's name is unique, in lower case words joined by `-`.
- `duplicates` takes text fields. Declare each one `.matchable()` ([fields](../fields/README.md)) and run `pnpm --filter api db:generate`.
- A mistake (an unknown field, a rule that does not compile or is not a bool) stops the app at start.
- An app with no feature that calls `forRecord()` imports `DataQualityModule` once in `app.module.ts`.

Then start a scan and read the findings:

```bash
curl -X POST http://localhost:3000/v1/data-quality/scans -H "Authorization: Bearer $KEY"
curl 'http://localhost:3000/v1/data-quality/subjects/Invoice/findings?severity=error' -H "Authorization: Bearer $KEY"
```

## Who sees what

- No seed role holds `DataQuality.*`. An administrator gives them in a role.
- `DataQuality.read` is not enough: you see findings only on records you may read.
- A finding never names a field your permissions hide, or show on some records only. The same goes for a rule that reads one.
- A duplicate finding shows only if you may read one of the other records. `detail.duplicateOf` lists those you may read.
- The summary counts the same way.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/data-quality` | `DataQuality.read` | Open findings per subject, and the last scan (`status`, `total`, `scanned`). |
| `POST /v1/data-quality/scans` | `DataQuality.scan` | Scans every record again. 202; 409 `scan_running`. Audited `data-quality.scan-started`. |
| `GET /v1/data-quality/subjects/{subject}/findings` | `DataQuality.read` | A page of open findings, newest first. `dismissed=true`, `severity`, `check`. 404 `subject_not_found`. |
| `POST /v1/data-quality/findings/{id}/dismiss` | `DataQuality.resolve` | Right as it is. Audited `data-quality.finding-dismissed`. 404 `finding_not_found`. |
| `POST /v1/data-quality/findings/{id}/recheck` | `DataQuality.resolve` | Checks the record again now: `{ resolved, finding }`. 404 `finding_not_found`. |
| `GET /v1/<records>/{id}/data-quality` | `DataQuality.read` and read the record | One record's findings, with the same filters. |

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `DATA_QUALITY_FINDING_RETENTION_DAYS` | `180` | Findings not found again for this many days are deleted. |

## Limits

- A duplicate finding keeps at most 50 other records, first by id.
- Without `.matchable()`, every scan batch reads all the tenant's records for that rule.
- A scan with no batch left in the queue, a minute after it started, is taken as lost: a new one may start.
- A batch that fails its last attempt marks the scan `failed`.
- Records in the recycle bin are not checked.
- Money and JSON fields can't be recommended or matched as duplicates.
- A rule that can't be computed on a record (a division by zero) makes no finding.

## How it works

- A scan reads every live record of the tenant as the system. Who sees a finding is decided when it is read.
- Each batch queues the next, with a job id made from the scan, the subject and its start. A retried batch queues nothing twice.
- Findings of a record deleted for good go with it.
- The nightly deletion goes by `checkedAt`. A scan already deletes what no longer holds. So what is left that old is of a type no longer scanned, or of a scan nobody ran again.
- Tables: `data_quality_findings`, `data_quality_scans`.

## Remove it

`pnpm module:remove data-quality` is a dry run; `--apply` does it. Nothing has to go first. Its tables are kept unless you pass `--drop-tables`. See [removing a module](../../../../../docs/removing-a-module.md).
