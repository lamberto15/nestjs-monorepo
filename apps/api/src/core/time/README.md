# Time zones

A time zone's date and time, and the moment back, daylight saving included. It uses `Intl` only, with no date library.

## What it does

- **Wall clock:** gives the date and time a moment shows in a zone.
- **Back to a moment:** turns a date and time in a zone into a timestamp.
- **Repeated times:** when clocks go back, you get the first occurrence.
- **Skipped times:** when clocks jump forward, you get the moment after the gap, like Temporal's "compatible".
- **Who uses it:** calendars, recurrence, reports, notification digests, and file imports and exports.

## Use it

```ts
import {
  isTimeZone,
  wallClock,
  zonedInstant,
  zonedMoment,
} from '../../core/time/zoned-time.js';

isTimeZone('Asia/Manila'); // true
wallClock(Date.now(), 'Europe/Lisbon'); // { date: 'YYYY-MM-DD', hour, minute, second, ms }
zonedMoment('2027-03-01', 9 * 60, 'Europe/Lisbon'); // 09:00 there, in epoch milliseconds
zonedInstant(Date.UTC(2027, 2, 1, 9), 'Europe/Lisbon'); // the same, from a wall-clock time read as UTC
```

## Limits

- The zones are the ones your Node.js runtime knows.
