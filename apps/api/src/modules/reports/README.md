# Scheduled reports

Runs a list export daily, weekly or monthly and mails its recipients a link to the file. A report is a saved export: there are no analytical reports or dashboards.

## What it does

- **Runs as its owner.** The owner is a user or an API client. Their permissions are checked at each run.
- **Mails a signed link.** The `report-ready` mail carries it; a failed export sends `report-failed`. Each is sent once per run, in the owner's language.
- **Hides recipients from each other.** The owner's own address is the `To`; every other recipient is a `Bcc`.
- **Members only.** A recipient is an active member of the tenant with a confirmed address. This is checked on save and again at each mail, because the link needs no sign-in.
- **Runs on the hour.** A runner starts due reports every hour at :10, on one instance, as `system:report-runner`. An hour missed during downtime runs once.
- **Stops itself.** A report is deactivated when its owner is gone or may no longer export that data.
- **Skips a refused run.** When its filters or sort no longer pass, that run is skipped. When Redis or the database is away, it is tried again the next hour.
- **Audited:** `report.created`, `.updated`, `.deleted`, `.ran`, `.finished`, `.skipped` and `.deactivated`.
- **Personal data.** A person's reports are in their data export and are deleted with their account.
- **AI assistant.** The `list_reports` tool lists the caller's own reports.

## Use it

Any list that can be exported can be reported on. That is a record exported through `DataTransferModule.forRecord()`, or a list with `@ListExport()` ([data-transfer](../data-transfer/README.md)). `GET /v1/data` lists what a caller may export. There is nothing to add for reports.

```bash
pnpm feature:add invoices --addons data-transfer
```

```http
POST /v1/reports
{
  "name": "Weekly drafts",
  "exporter": "invoices",
  "filters": { "status": "draft" },
  "schedule": { "every": "weekly", "weekday": 1, "hour": 8 },
  "timezone": "Asia/Manila",
  "recipients": ["ana@example.com"]
}
```

- **`schedule`** is `daily` (`hour`), `weekly` (`weekday`, 0 is Sunday) or `monthly` (`day`, 1 to 28). There is no cron syntax.
- **`timezone`** defaults to your own, then `TRANSFER_TIMEZONE`.
- **`recipients`** defaults to your own address. An API client must name them.
- **`format`** defaults to `csv`. `filters` and `sort` are checked as the export route checks them.

## Routes

Each caller sees only their own reports. Another's is a 404.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/reports` | Any signed-in caller | Lists yours. Filters: `active`, `exporter`, `name.contains`. Cursor pages, newest first. |
| `POST /v1/reports` | Any signed-in caller | Schedules one. 400 `validation_failed`, 403 `field_forbidden` or `not_while_impersonating`. |
| `GET /v1/reports/{id}` | Its owner | Reads it. |
| `PATCH /v1/reports/{id}` | Its owner | Changes what you send. A new schedule, zone or `active` recomputes the next run. Same errors as create. |
| `DELETE /v1/reports/{id}` | Its owner | Deletes it. Past files stay until they expire. |
| `POST /v1/reports/{id}/run` | Its owner | Runs it now (202); the schedule does not change. 400 `validation_failed`, 403 `field_forbidden`, 429 `too_many_transfers`. |

`not_while_impersonating`: an administrator acting as a user cannot create or change their reports, because a report would go on afterwards.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `REPORT_LINK_TTL_HOURS` | `24` | How long the mailed link works, from 1 to 168 hours. |

## Limits

- At most 20 active reports per owner, and 20 recipients per report.
- One run starts at most 500 due reports per tenant. The rest start at the next run.
- A run that its owner cancels mails nobody.
- A scheduled run does not count toward your open transfers. A manual run does.

## Remove it

`pnpm module:remove reports` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
The web app's `components/list-page.tsx` uses the reports pages. Delete that part, or mark it `// capability:reports begin` and `end`, first.
