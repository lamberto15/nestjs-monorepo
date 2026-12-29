# Locks and scheduled jobs

Distributed locks kept in PostgreSQL, and cron jobs that run on one instance, on `@nestjs/locks` and `@nestjs/schedule`.

## What it does

- **Jobs:** every instance has the schedule, and only one runs each tick.
- **Where jobs fire:** only in processes that run workers (`APP_ROLE` `worker` or `all`) with `SCHEDULER` on.
- **Locks:** shared by all instances, with expiry on the database's clock and fencing tokens that only grow.
- **Renewals:** a held lock is renewed on a connection of its own, so a busy pool never costs its holder the lock. Renewals are in no trace: a job's lock is renewed long after the job's run is over.

## Use it

A scheduled job, on a provider of your module:

```ts
import { OnOneInstance, WithoutOverlapping } from '@nestjs/locks';
import { Cron } from '@nestjs/schedule';

@Cron('0 3 * * *', { name: 'invoices-overdue', timeZone: 'UTC' })
@OnOneInstance({ key: 'invoices:overdue' })
@WithoutOverlapping()
async markOverdue() {}
```

A lock of your own:

```ts
import { Locks } from '@nestjs/locks';

await this.locks.withLock(`invoices:${tenantId}`, () => this.close(), {
  wait: '10s',
});
```

`SharedLocksModule` is already in `app.module.ts`. Do not import it in your module.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `SCHEDULER` | `on` | Runs `@Cron`, `@Interval` and `@Timeout`. `off` for tests and instances that must not run jobs. |

## Limits

- An `api` process runs no scheduled jobs. `SchedulerRegistry` still exists there.
