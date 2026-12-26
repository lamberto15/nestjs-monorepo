# Long job lists

Lists and cancels the long jobs, such as exports, imports and bulk runs, that a user or API client queued.

## What it does

- **Lists:** remembers who queued which job in a tenant, newest first, paged by cursor. BullMQ alone only lists a queue by state.
- **Account jobs:** a job queued in no tenant is listed under the person's account.
- **Statuses:** `queued`, `running`, `completed`, `failed` and `cancelled`, with a shared `?status=` filter.
- **Cancel:** marks the job, and its worker ends it at the next batch. A waiting job reads `cancelled` at once.
- **Expiry:** entries live 8 days, a day past the jobs they point to.

## Use it

Import `JobsModule` (`core/jobs/jobs.module.js`) and inject `JobIndex`.

```ts
// before queue.add(): an entry without a job is skipped, a job without an entry is never listed
await this.jobs.add(['invoice-runs'], tenantId, principal, jobId);

// in the list route: `read` returns null when the job is gone or is not this principal's
const page = await this.jobs.page(
  'invoice-runs',
  tenantId,
  principal,
  { limit, cursor },
  (id) => this.read(id),
);
```

To make a job cancellable:

```ts
import { cancelJob, isCancelled } from '../../core/jobs/job-cancel.js';

await cancelJob(job); // false when it ended or was cancelled already
await isCancelled(this.worker, job.id!); // ask at each batch, and end the job
```

`jobStatusOf()` and `jobStatusFilter` (`core/jobs/job-status.js`) give the statuses and the query schema.

## Limits

- An unknown or expired cursor is a 400 `validation_failed`.
- A filtered page may hold fewer than `limit` items, even none, while `nextCursor` is not null.
- It does not check that the person still acts in the tenant. The module that runs the job must.
- `read` must check the job's own tenant and principal.

## How it works

Each list is a Redis sorted set with the tenant and the principal in its key: `tenant:<tenantId>:jobs:<list>:<principal>`, or `account:jobs:…` with no tenant.
