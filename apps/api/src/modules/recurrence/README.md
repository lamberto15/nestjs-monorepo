# Recurrence

Creates records on a schedule. A user or API client saves a template and a rule, and the record is created for them at every occurrence.

## What it does

- **Each occurrence creates one record**, as the schedule's owner, however often it is retried.
- **The rule** is an RRULE subset, run at a time of day in a time zone. A business calendar ([calendars](../calendars/README.md)) can move it into working time.
- **Due schedules run every five minutes.** Missed occurrences are made up, oldest first, at most 10 per schedule in a pass.
- **A failing occurrence** is tried three times, one per pass, then skipped.
- **A schedule ends** when it completes, or when it can no longer run for its owner. `endReason` says why.
- **Each principal sees only their own** schedules.

## Use it

Make a record schedulable with the generator: `pnpm feature:add <name> --addons recurrence` ([adding a feature](../../../../../docs/adding-a-feature.md)). Or add it to the feature's imports:

```ts
imports: [RecurrenceModule.forRecord(INVOICE)]
```

The target is then the record's path (`invoices`), and the template is one create body, with what its add-ons take (`custom`, `namingSeriesId`). Each occurrence creates the record through its store, with the same hooks, audit and events as a request.

For anything else, declare a target yourself:

```ts
import { ScheduleTargetRegistration } from '../../modules/recurrence/recurrence.targets.js';

providers: [
  {
    provide: ScheduleTargetRegistration,
    inject: [NotesService],
    useFactory: (notes: NotesService) =>
      new ScheduleTargetRegistration({
        name: 'notes',
        subject: 'Note',
        schema: createNoteSchema,
        create: (principal, row) =>
          notes.create(principal, createNoteSchema.parse(row)),
      }),
  },
]
```

A target that needs no service goes in `RecurrenceModule.forFeature({ … })`, in the module's imports.

- The owner must be allowed `create` on `subject` (`action` or `allowed(principal)` change that).
- `create` runs in the occurrence's transaction. Throw to fail the attempt.
- An optional `check(principal, row)` throws when a schedule is saved, where `create` would refuse the row by now.

Then a client creates a schedule:

```http
POST /v1/record-schedules
{ "name": "Monthly rent", "target": "invoices", "template": { "title": "Rent" },
  "rrule": "FREQ=MONTHLY;BYMONTHDAY=1", "startDate": "2027-01-01", "time": "08:00" }
```

`timezone` defaults to the user's own, else UTC. `calendarId` is optional.

The rule takes `FREQ` (`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY`), `INTERVAL` (1 to 99), `BYDAY` (weekly), `BYMONTHDAY` (monthly, one day), and `COUNT` or `UNTIL` (`20261231`). Anything else is refused.

## Routes

Who: any signed-in user or API client, for their own schedules. Another's is a 404. Create, change, preview and resume can answer 400 `validation_failed`. Create, change and resume are refused while impersonating (403 `not_while_impersonating`).

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/record-schedules` | owner | Lists yours. Filter by `status`, `target`, `name`, `nextRunAt`, `createdAt`. |
| `POST /v1/record-schedules/preview` | signed in | Shows the next occurrences (up to 20). Saves nothing. |
| `POST /v1/record-schedules` | may create the target's records | Saves a schedule. 403 `field_forbidden` for a hidden field. Audited. |
| `GET /v1/record-schedules/{id}` | owner | Shows one. |
| `PATCH /v1/record-schedules/{id}` | owner | Changes what you send. 409 once ended. Audited. |
| `POST /v1/record-schedules/{id}/pause` | owner | Stops creating. 409 once ended. |
| `POST /v1/record-schedules/{id}/resume` | owner | Continues from the next occurrence after now. 409 once ended. |
| `POST /v1/record-schedules/{id}/end` | owner | Ends it for good. |
| `DELETE /v1/record-schedules/{id}` | owner | Deletes it. Audited. |

Records already made stay when a schedule ends or is deleted.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `RECURRENCE_RUN_RETENTION_DAYS` | `90` | Forgets handled occurrences older than this, nightly at 04:45 UTC. |

## Limits

- At most 20 active schedules per owner, and 1,000 occurrences per schedule.
- A template is at most 16 KiB. The same values are used every time.
- Nothing runs more often than daily.
- A month without the day (the 31st) has no occurrence.
- Paused periods are not made up.
- With a calendar, occurrences that land on the same working moment make one record.
- A change to the rule, start, time, zone or calendar recomputes the next run from now.
- `endReason` is `completed`, `ended` (by its owner), `owner_inactive`, `import_not_allowed` (the owner lost the permission or a template field, or the target is gone) or `template_invalid`.
- The runner audits `recordSchedule.ran`, `.skipped` and `.ended` as `system:record-schedules`.
- Schedules are part of the owner's personal data export, and are deleted with their account.

## Remove it

`pnpm module:remove recurrence` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). No other module needs to go first.
