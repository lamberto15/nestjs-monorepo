# Calendars

Business calendars: the hours a tenant works each weekday in a time zone, the holidays and special dates, and deadlines counted in working time.

## What it does

- **Hours per weekday** are on the wall clock of an IANA time zone. A weekday with no hours is closed.
- **Exceptions** are dates that differ: a holiday (no hours) or special hours.
- **Deadlines** add working minutes and follow daylight-saving changes.
- **`version`** starts at 1 and rises when hours, zone or exceptions change, not on a rename. Store it beside a deadline. Computed deadlines are never changed.
- **Everyone signed in reads calendars.** Writing needs `Access.manageCalendars`.
- **Audited:** `businessCalendar.created`, `.updated`, `.deleted`.

## Use it

A record can refer to a calendar. A write checks that the id exists (422), and `?include=` and `GET /v1/lists/BusinessCalendar/options` give its name.

```ts
import { businessCalendars } from '../../modules/calendars/calendars.tables.js';

calendarId: field.ref(() => businessCalendars),
```

Another module computes deadlines through `CalendarsService`:

```ts
// imports: [CalendarsModule]
const calendar = await this.calendars.row(calendarId);
const due = this.calendars.addWorkingMinutes(calendar, new Date(), 480);
```

```http
POST /v1/calendars/{id}/deadline
{ "from": "2026-10-23T14:00:00Z", "minutes": 480 }
```

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/calendars` | anyone signed in | all calendars, by name |
| `GET /v1/calendars/{id}` | anyone signed in | one |
| `POST /v1/calendars` | `Access.manageCalendars` | create (409 for a taken name) |
| `PATCH /v1/calendars/{id}` | `Access.manageCalendars` | change; hours and exceptions are replaced whole (409 for a taken name) |
| `DELETE /v1/calendars/{id}` | `Access.manageCalendars` | delete (409 while a record or recurring schedule refers to it) |
| `POST /v1/calendars/{id}/deadline` | anyone signed in | the `due` time and `calendarVersion` |

Writes accept users and API clients holding the permission, never an impersonating session, and never an API client limited to a unit: a calendar is the whole tenant's. A deadline with `minutes: 0` is the first working moment at or after `from`. A calendar with no working time answers 400 `calendar_has_no_working_time`.

## Limits

- At most 50 calendars per tenant, so the list has no pages.
- At most 400 exceptions per calendar, and 10 spans on an exception date.
- A span ends by `24:00` and does not cross midnight. Spans of a day must not overlap. A date has one exception.
- A deadline adds at most 100,000 minutes, and searches at most ten years ahead.

## Remove it

`pnpm module:remove calendars` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove modules/recurrence and modules/reports first.
