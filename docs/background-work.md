# Background work

Work that must not run inside a request: queued jobs, scheduled jobs, domain events, long processes and mail. Read this when your module needs one of them.

## Which piece to use

| To do this | Do this |
| --- | --- |
| Run work later | Register a queue, add with `withTenant()`, consume with a `TenantWorkerHost` |
| Run on a schedule | `@Cron()` + `@OnOneInstance({ key })` + `@WithoutOverlapping()`, and queue the work |
| Tell other modules | `defineEvent()`, `events.publish()` in the transaction, `@OnDomainEvent()` |
| Run a long process | A `TenantWorkflow` with `@Workflow()`, started with `WorkflowClient` |
| Send an email | A `Mailable` class, a template, `mailQueue.send()` |

Each piece is a module in `apps/api/src/core`. You use it with code in your own module's folder. There is no central file to register in.

## Processes

`APP_ROLE` chooses what a process runs ([core/queues](../apps/api/src/core/queues/README.md)):

| `APP_ROLE` | Runs |
| --- | --- |
| `all` (default) | Both of the below, for development and small deployments |
| `api` | HTTP only: no queue processors, scheduled jobs, outbox relay or workflow steps |
| `worker` (`node dist/worker`) | Processors, scheduled jobs, the outbox relay and workflow steps, no HTTP server |

Any process can add a job or publish an event. Only workers consume. `WORKER_QUEUES` and `WORKER_QUEUES_EXCLUDE` split queues between workers, so a heavy queue can have its own. See [deployment](deployment.md).

## Queues

Queues run on BullMQ and Redis. A job for one tenant carries its tenant: add it with `withTenant()`, and consume it with `TenantWorkerHost`, whose `handle()` runs in that tenant ([core/tenancy](../apps/api/src/core/tenancy/README.md)).

From `apps/api/src/modules/recurrence`:

```ts
// recurrence.module.ts
BullModule.registerQueue({
  name: RECORD_SCHEDULE_QUEUE,
  defaultJobOptions: DEFAULT_JOB_OPTIONS,
});

// recurrence.service.ts
const job = withTenant({});
const pass = Math.floor(now.getTime() / PASS_MS);
await this.queue.add(
  'run',
  job,
  onceJob(`record-schedules-${job.tenantId}-${pass}`), // the same pass queues once
);

// recurrence.processor.ts
@Processor(RECORD_SCHEDULE_QUEUE, { concurrency: 1 })
export class RecurrenceProcessor extends TenantWorkerHost<object, number> {
  handle() {
    return this.system.run(
      RECORD_SCHEDULE_JOB,
      (system) => this.recurrence.runTenant(system),
      { transaction: false },
    );
  }
}
```

- **Long jobs a person asked for** (export, import, bulk run): `JobIndex` lists them, and `cancelJob()` cancels one ([core/jobs](../apps/api/src/core/jobs/README.md)).
- **Redis down:** an add is refused with a 503 (`queue_unavailable`).
- **Concurrency:** `QUEUE_CONCURRENCY_<QUEUE>` sets one queue's.
- **Operators:** `/v1/ops/queues` (pause, resume, retry failed; [modules/ops](../apps/api/src/modules/ops/README.md)) and `pnpm ops queue:list`.

## Scheduled jobs and locks

Every instance has the schedule, and one runs each tick. Keep the method small: queue the work, one job per tenant. From `recurrence.scheduler.ts`:

```ts
@Cron('*/5 * * * *', { name: 'record-schedules', timeZone: 'UTC' })
@OnOneInstance({ key: 'record-schedules:queue' })
@WithoutOverlapping()
run() {
  return this.recurrence.queueDue();
}
```

`queueDue()` walks the tenants: `this.tenancy.forEachTenant(jobKey, () => …)` runs the callback once in each active tenant's scope ([tenancy](../apps/api/src/core/tenancy/README.md)).

- **`@WithoutOverlapping()`** keeps a slow run from being started again.
- **Where jobs fire:** only in a process that runs workers and has `SCHEDULER` on. A restricted [app mode](../apps/api/src/modules/mode/README.md) stops them.
- **Locks** live in PostgreSQL (the `locks` table), on the database's clock. For a lock of your own, use `Locks.withLock()` ([core/locks](../apps/api/src/core/locks/README.md)).

## The outbox and domain events

A domain event tells other modules that something happened, without importing them. Use one where a direct call would close a cycle between modules ([core/outbox](../apps/api/src/core/outbox/README.md)).

`iam/api-clients` publishes an event, and `modules/webhooks` subscribes:

```ts
// api-clients.events.ts: defined by the module that owns it
export const apiKeyRotated = defineEvent<{
  clientId: string;
  keyId: string;
  previousKeysEnd: string;
}>('security.api-key-rotated');

// api-clients.service.ts: published inside the transaction of the change
await this.domainEvents?.publish(
  apiKeyRotated,
  { clientId: id, keyId: apiKeyId(created), previousKeysEnd: until.toISOString() },
  { key: id },
);

// webhooks.security.ts: subscribed on a provider's method
@OnDomainEvent(apiKeyRotated, { consumer: 'webhooks-relay' })
relay(
  payload: NonNullable<(typeof apiKeyRotated)['payload']>,
  ctx: OutboxHandlerContext,
) {
  return this.publisher.publish(API_KEY_ROTATED, payload, ctx);
}
```

```mermaid
sequenceDiagram
  participant S as Your service
  participant P as PostgreSQL
  participant W as Worker
  participant H as Subscriber
  S->>P: Change + event
  W->>P: Take due events
  W->>H: Run in its tenant
  alt it worked
    W->>P: Done
  else it threw
    W->>P: Try again later
  end
```

- **Publish inside a transaction** (a `@Transactional()` method). Outside one it throws. The event is delivered if, and only if, the change commits.
- **Order:** events with the same `key` are delivered one at a time, in order.
- **No subscriber:** the event is not stored.
- **Delivery:** in a worker, in the publishing tenant, at once after the commit (within about a second without Redis), once per `consumer` name. Keep that name stable.
- **Writes in a handler:** use `ctx.processInTransaction(tx, work)`, so they happen once.
- **Failures:** a handler that throws is retried with backoff (10 seconds to minutes), then dead-lettered. `NonRetryableMessageError` dead-letters at once.
- **Operators:** list, retry and discard dead letters at `/v1/ops/dead-letters` or with `pnpm ops dead-letter:list`.
- **Alert on lag:** `lagMs` from `GET /v1/ops/outbox`, or the metric `outbox_lag_seconds`.
- **Cleanup:** a nightly job removes old dead letters and inbox records (`OUTBOX_DEAD_LETTER_RETENTION_DAYS`, `OUTBOX_INBOX_RETENTION_DAYS`).

[modules/realtime](../apps/api/src/modules/realtime/README.md) pushes to clients from an event the same way. Events a module makes public (`WebhooksModule.forFeature()` or `forRecord()`) also go into a feed. A client reads it after its last cursor to catch up: `GET /v1/feed` ([modules/feed](../apps/api/src/modules/feed/README.md)).

The outbox and workflow tables (`nest_outbox`, `nest_workflows`) come from the `background-stores` migration, run as the database owner. The app's role may not create tables.

## Workflows

A workflow is a long process with steps, timers and signals. Its state is in PostgreSQL, so it survives restarts ([core/workflows](../apps/api/src/core/workflows/README.md)).

From `apps/api/src/modules/approvals`, shortened:

```ts
// approval.workflow.ts: a provider of the module
@Workflow('approval')
export class ApprovalWorkflow extends TenantWorkflow<
  { requestId: string },
  { status: Ending | 'gone' }
> {
  async execute(ctx: WorkflowContext, { requestId }: { requestId: string }) {
    const plan = await ctx.step('plan', () =>
      this.asSystem(() => this.engine.plan(requestId)),
    );
    // ...stages, timers and signals
  }
}

// approvals.service.ts: started in the transaction that wrote the request
await this.workflows.start(
  ApprovalWorkflow,
  withTenant({ requestId: created.id }),
  { id: approvalWorkflowId(created.id), transaction: this.engine.tx },
);
```

- **Tenant:** `TenantWorkflow` runs each step in the tenant that started it.
- **Steps run at least once:** pass each step's `idempotencyKey` on to its side effects.
- **Encryption:** with `DATA_ENCRYPTION_KEYS` set, inputs, outputs, step results, signal payloads and error messages are encrypted.
- **Key rotation:** `keys:reencrypt` does not rewrite them. Keep an old key listed until the workflows started under it are finished and deleted (`keys:status` tells).
- **`WORKFLOWS_WORKER=off`** keeps a worker from running steps.
- **Operators:** see and retry workflows at `/v1/ops/workflows`.
- **Cleanup:** a nightly job removes finished instances (`WORKFLOWS_RETENTION_DAYS`).
- **Erased data:** [how long it lingers](../apps/api/src/iam/personal-data/README.md#how-long-erased-data-lingers) in workflows, queues and dead letters.

## Mail

The request renders the mail and a worker sends it: 10 attempts with exponential backoff, over hours ([core/mail](../apps/api/src/core/mail/README.md)).

A mail is a class that implements `Mailable`. From `apps/api/src/modules/shares`, shortened:

```ts
// shares.mail.ts
render({ code, minutes }: ShareCode, { locale }: MailRenderContext) {
  // `text()` translates a key of the module's i18n catalog
  return {
    subject: text('subject'),
    template: 'share-code', // templates/share-code.html
    context: { code, intro: text('intro'), expires: text('expires') },
  };
}

// shares.service.ts
await this.mailQueue.send(ShareCodeMail, {
  to: share.recipientEmail,
  data: { code, minutes: SHARE_CODE_MINUTES },
});
```

- **Templates** live in the module's `templates/` folder, inside the shared layout. Their names are global, so prefix them with the module.
- **Send once:** pass `{ jobId }` as the third argument of `send()` when the call may repeat.
- **`MAIL_TRANSPORT`:** `file` (default, `.eml` files in `MAIL_DIRECTORY`), `log`, `smtp` (`SMTP_URL`), `resend`, `postmark`, `sendgrid` (`MAIL_API_KEY`), `ses` (AWS credentials) or `memory` (tests).
- **`MAIL_DELIVERY`:** `all`, `essential` or `off`, the most that goes out. A withheld mail is logged and counted (`mail_withheld`), not queued.
- **`@EssentialMail()`** marks mail that still goes out in `essential` mode (sign-in links, security alerts).
- **Limits and bounces:** [modules/deliverability](../apps/api/src/modules/deliverability/README.md) adds a stricter mode, a tenant's daily budget, and addresses not to send to.
- **Branding:** with [modules/branding](../apps/api/src/modules/branding/README.md), templates read `{{ brand.name }}`, the tenant's colour and its logo.
- **Backlog:** `pnpm ops backlog:count --global` counts it. `pnpm ops backlog:discard mail --global` and `backlog:retry mail --global` discard or retry it.

## Next

[deployment](deployment.md): run the workers in production.
