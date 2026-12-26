# Queues and workers

Background jobs on BullMQ and Redis, and the choice of which process runs them.

## What it does

- **Queues:** a module registers its own queue. Any process can add jobs.
- **Job defaults:** 3 attempts with exponential backoff from 1 s. Completed jobs are kept 24 hours or the last 1000, failed ones 7 days or the last 5000.
- **Roles:** `APP_ROLE=api` serves HTTP only, `worker` (`node dist/worker`) runs processors and scheduled jobs, `all` does both.
- **Splitting workers:** `WORKER_QUEUES` and `WORKER_QUEUES_EXCLUDE` choose which queues a worker takes.
- **Redis down:** an add is refused with 503 `queue_unavailable` and `Retry-After`.
- **Metric:** workers report `queue_oldest_waiting_seconds{queue}`, how long each queue's oldest waiting job has waited. Aggregate with `max()`.

The Redis connection and its settings are in [core/redis](../redis/README.md).

## Use it

```ts
import { BullModule, InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';

// in your module
imports: [BullModule.registerQueue({ name: 'invoices' })];

// in a service
constructor(@InjectQueue('invoices') private readonly queue: Queue) {}
await this.queue.add('send', { invoiceId });

// the consumer, a provider of your module
@Processor('invoices')
export class InvoiceProcessor extends WorkerHost {
  async process(job: Job<{ invoiceId: string }>) {}
}
```

- **Your own job options:** spread `DEFAULT_JOB_OPTIONS` (`core/queues/queues.js`) first. They are replaced as a whole, not merged.
- **A retried caller** (such as an event handler): add with `onceJob(id)`. The id then dedupes for 24 hours, even after the job left the queue.
- **A bare `jobId`** dedupes only while the job is kept.
- **A request that gives up:** `abortable(signal, add)` stops waiting. The add may still land, so give it a job id.
- **Concurrency:** `QUEUE_CONCURRENCY_<QUEUE>` sets a queue's concurrency, for example `QUEUE_CONCURRENCY_DATA_TRANSFERS`.

## A module's process role

A module can give long-running work, such as a connector, a process of its own.

- **Declare it** with `@ProcessRole('connector')` (`core/queues/process-role.js`) on a provider of the module.
- **Start it** with `node dist/worker connector`. No HTTP, processors or cron jobs run there, and the outbox relay and workflows are off.
- **Your code** starts its work where the `queuesConfig` role is `'connector'`.
- **Probes:** it answers the worker's [health probes](../health/README.md), including checks limited to its role.
- **Database pools** are its own, so it never waits behind the worker's sweeps.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `APP_ROLE` | `all` | `all`, `api`, `worker` or a role a module declares. |
| `WORKER_QUEUES` | every queue | The only queues this worker takes, comma-separated. |
| `WORKER_QUEUES_EXCLUDE` | none | Queues this worker leaves to another. |

## Limits

- An unknown `APP_ROLE` stops the start.
- `node dist/main` serves `all` and `api` only. `node dist/worker` runs every other role. The wrong one stops the start.
- If Redis is gone at shutdown, workers close without waiting for running jobs. Those jobs run again on another worker.
