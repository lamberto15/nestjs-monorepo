# Operations

The operators' view of the background work of every tenant together: queues and jobs, the outbox and its dead letters, workflows, and tests of the integrations.

## What it does

- **Operators only.** Every route needs membership of `OPERATOR_TENANT` (the one tenant with `TENANCY=single`) and an `Access` action.
- **No payloads.** A job's or message's data may be a person's, so none is shown. Failure reasons are masked as in the logs and cut.
- **Changes are audited** (`ops.*`): a route's in the operators' tenant, a command's as `system:ops` in no tenant (`backlog:*` with `--tenant`: in that tenant).
- **Queues are found by discovery.** Any queue a module registers with `BullModule.registerQueue()` appears.

## Use it

Call the routes, or the commands: `pnpm ops queue:*`, `dead-letter:*`, `diagnostics` and `backlog:*` ([CLI](../../cli/README.md)).

To add an integration to the diagnostics, mark a provider:

```ts
import { Diagnostic, type DiagnosticProbe } from '../../modules/ops/ops.diagnostics.js';

@Diagnostic({ name: 'payments' })
@Injectable()
export class PaymentsDiagnostic implements DiagnosticProbe {
  async check() {} // throw when it does not answer
}
```

- `onDemand: true` keeps the overview from running it, for a check that does something.
- `testable = false` when there is nothing safe to probe.
- Every `@ReadinessCheck()` (database, Redis) is listed too.
- Built in: `workers` and `mail` (SMTP connects and says QUIT; no mail is sent). [Storage](../storage/README.md) adds `storage`.
- No URL or credential is shown.

`OpsModule` also exports `OpsService`, `OpsBacklog` and `OpsDiagnostics` for another module.

## Routes

| Route | Action | Does |
| --- | --- | --- |
| `GET /v1/ops/queues` | `viewOps` | Counts by state, paused, workers. |
| `GET /v1/ops/queues/{name}/jobs` | `viewOps` | Jobs (`?state=&limit=`, failed by default). |
| `POST /v1/ops/queues/{name}/pause` | `pauseQueues` | Pauses a queue. |
| `POST /v1/ops/queues/{name}/resume` | `pauseQueues` | Resumes it. |
| `POST /v1/ops/queues/{name}/retry-failed` | `retryJobs` | Runs its failed jobs again. |
| `GET /v1/ops/outbox` | `viewOps` | Pending, dead letters, `lagMs` (alert on this). |
| `GET /v1/ops/dead-letters` | `viewOps` | Dead letters (`?topic=&limit=&offset=`). |
| `POST /v1/ops/dead-letters/retry` | `retryJobs` | `{ ids? }`; all when none. |
| `POST /v1/ops/dead-letters/discard` | `discardJobs` | `{ ids? }`. |
| `GET /v1/ops/workflows` | `viewOps` | Instances (`?status=&workflow=`). |
| `GET /v1/ops/workflows/{id}` | `viewOps` | One instance. |
| `POST /v1/ops/workflows/{id}/retry` | `retryJobs` | Retries a failed one from its journal. |
| `GET /v1/ops/diagnostics` | `viewOps` | The integrations, one line each. |
| `POST /v1/ops/diagnostics/{name}/test` | `testIntegrations` | Tests one, 10 a minute per user. |
| `GET /v1/ops/events` | `viewOps` | Live log of the engines (Server-Sent Events). |
| `POST /v1/ops/backlog/preview` | `viewOps` | Counts `{ tenantId or global, topic?, template?, before? }`. |
| `POST /v1/ops/backlog/discard` | `discardJobs` | `{ target: outbox or mail, scope, limit? }`. |
| `POST /v1/ops/backlog/retry` | `retryJobs` | Same body. |

## Limits

- **Backlog scope.** An outbox message names its tenant, so `tenantId` scopes it. A mail job does not, so mail is only `global` (400 `mail_not_tenant_scoped`).
- **Never discarded:** a message under a live lease, a running job, essential mail.
- **Discarding `notification.stored`** leaves the notification in the person's list, never delivered by push, mail or webhook. `pnpm ops notifications:settle` works per person and spares mandatory types.
- **Event stream.** It merges the workflow, webhook, outbox, idempotency, lock, mail and resilience engines of every instance, with no payload, header or workflow output. It ends after five minutes and before shutdown. The browser reconnects through sign-in and `viewOps`, so a revoked permission loses it within five minutes.

## Remove it

`pnpm module:remove ops` is a dry run; `--apply` does it, and its commands go with it ([removing a module](../../../../../docs/removing-a-module.md)).
Storage uses it, so remove storage and everything that uses storage first. The dry run prints the order.
