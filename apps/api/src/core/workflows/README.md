# Workflows

Long processes with steps, timers and signals that survive restarts, on `@nestjs/workflows` and PostgreSQL.

## What it does

- **Durable:** steps, timers and signals live in the database.
- **Where steps run:** in processes that run workers (`APP_ROLE` `worker` or `all`).
- **Tenants:** a tenant workflow runs every step in the tenant that started it, also after a sleep or restart.
- **Encryption:** with `DATA_ENCRYPTION_KEYS` set, inputs, outputs, step results, signal payloads and error messages are encrypted.
- **Retention:** every night at 04:25 UTC, old finished instances are deleted with their journals, unused signals and ended rate-limit windows.

## Use it

Declare a workflow as a provider of your module:

```ts
import { Workflow, type WorkflowContext } from '@nestjs/workflows';
import { TenantWorkflow } from '../../core/workflows/tenant-workflow.js';

@Workflow('invoice-reminder')
export class InvoiceReminder extends TenantWorkflow<{ invoiceId: string }> {
  constructor(private readonly reminders: Reminders) {
    super();
  }

  async execute(ctx: WorkflowContext, { invoiceId }: { invoiceId: string }) {
    await ctx.step('remind', ({ idempotencyKey }) =>
      this.reminders.send(invoiceId, idempotencyKey),
    );
  }
}
```

Start it with `WorkflowClient`, in the transaction that wrote its rows:

```ts
import { withTenant } from '../../core/tenancy/tenant-job.js';

await this.workflows.start(InvoiceReminder, withTenant({ invoiceId }), {
  id: `invoice-reminder:${invoiceId}`,
  transaction: this.txHost.tx,
});
```

- **No tenant:** implement `WorkflowRunner` instead of extending `TenantWorkflow`.
- **Side effects:** steps run at least once. Pass each step's `idempotencyKey` on, as above.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `WORKFLOWS_WORKER` | `on` | Runs steps in this process. `off` in tests and in a worker kept for heavy queues. |
| `WORKFLOW_CONCURRENCY` | `10` | Instances this process executes at once. |
| `WORKFLOWS_RETENTION_DAYS` | `14` | Finished instances (completed, failed, cancelled) older than this are deleted. |

## Limits

- Retry a failed instance before the retention deletes it.
- Unfinished and `compensation_failed` instances are never deleted by age.
- A signal's `id` deduplicates only until the signal is purged. Keep the retention longer than any sender's redelivery window and longest transaction.
- An instance that can never finish, because its rows were erased, must be deleted by its module: `delete(id, { force: true })`.
- `keys:reencrypt` does not rewrite workflow payloads. `keys:status` counts those under an old key. Keep that key listed until their workflows are finished and deleted.
- Without `DATA_ENCRYPTION_KEYS`, payloads are stored as plain JSON.

## How it works

The tables are in the `nest_workflows` schema, created by the `background-stores` migration (see [outbox](../outbox/README.md)). The store only checks it at start.
