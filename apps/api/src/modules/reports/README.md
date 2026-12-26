# reports

Scheduled exports: a data-transfer export run for its owner, daily, weekly
or monthly at an hour of a time zone. Each run mails the recipients a signed
link to the file. The owner's own address is the `To`, and the others are
`Bcc`. There are no analytical reports or dashboards: a report is a saved
list export.

- `GET/POST /v1/reports`, `GET/PATCH/DELETE /v1/reports/{id}`, and
  `POST /v1/reports/{id}/run` (202). Each principal sees only their own;
  another's is a 404. None is made or changed while an administrator acts as
  the owner (403 `not_while_impersonating`): it would go on afterwards. An
  owner has at most 20 active reports, each with at most 20 recipients. A
  recipient is an active member of the tenant whose address is proved (400
  on `recipients` otherwise), checked again at each mail: the link needs no
  sign-in, so a report never goes to an outside mailbox.
- The `exporter` is a record exportable through
  `DataTransferModule.forRecord()`, or another list's `@ListExport()`
  ([data-transfer](../data-transfer/README.md)). Its filters and sort are checked as the
  export route checks them.
- `ReportsRunner` runs every hour at :10 on one instance, as
  `system:report-runner`, in only the tenants with a report due (one read
  across every tenant: the worker's DATABASE_MAINTENANCE_URL, then
  `Tenancy.forEachTenant()` over them). It looks up each owner again: a report is
  deactivated when its owner is gone, or may no longer export.
  - A run is claimed by moving `nextRunAt`, so it starts once.
  - A refused export skips that run.
- When the export ends (`transferFinished`), the recipients get the
  `report-ready` or `report-failed` mail, once per transfer, in the
  owner's language. The link works for `REPORT_LINK_TTL_HOURS` (default 24).
  A run its owner cancels mails nobody.
- Audited: `report.created`, `.updated`, `.deleted`, `.ran`,
  `.finished`, `.skipped` and `.deactivated`.
