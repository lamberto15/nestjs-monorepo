# Approvals

An action of a record, such as publishing or marking as paid, waits for approval before it runs. Administrators decide who approves, in how many stages and by when.

## What it does

- **An action runs at once or becomes a request.** While it waits, the record and its files cannot be changed or deleted.
- **Stages of approvers**, decided by any one, all, or a quorum of them.
- **Reminders, deadlines and escalation** on each stage.
- **Approve, reject or send back for changes.** The requester never approves their own request.
- **Delegation** while an approver is away.
- **People are told** by notification, realtime, the [inbox](../inbox/README.md), webhooks and the audit log.

The statuses of a request:

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> pending: next stage, or escalated
    pending --> approved: last stage approves
    pending --> rejected: rejected
    pending --> changes_requested: sent back
    changes_requested --> pending: resubmitted
    pending --> cancelled: withdrawn
    changes_requested --> cancelled: withdrawn
    pending --> expired: overdue
    changes_requested --> expired: too late
    pending --> failed: no approvers
    approved --> failed: not applied
```

## Use it

Generate a feature with it, naming the actions:

```bash
pnpm feature:add invoices --addons approvals --approvals publish,markPaid
```

By hand, declare what the action sets as `.readOnly()`:

```ts
// invoice.record.ts, among the fields
publishedAt: field.datetime().optional().readOnly(),
```

Declare the action and provide its effect:

```ts
// invoices.module.ts
import { ApprovalsModule } from '../../modules/approvals/approvals.module.js';

imports: [
  ApprovalsModule.forRecord(INVOICE, { publish: { label: 'Publish an invoice' } }),
],
providers: [PublishInvoice],
```

```ts
// invoice.approvals.ts
import { Injectable } from '@nestjs/common';
import {
  ApprovalEffect,
  type ApprovalApplied,
  type ApprovalEffectHandler,
} from '../../modules/approvals/approvals.registry.js';
import { Records } from '../../modules/records/records.service.js';

@ApprovalEffect({ subject: 'Invoice', action: 'publish' })
@Injectable()
export class PublishInvoice implements ApprovalEffectHandler {
  constructor(private readonly records: Records) {}

  async apply({ id, actor }: ApprovalApplied) {
    await this.records.of('Invoice').store.update(actor, id, { publishedAt: new Date() });
  }
}
```

Ask for it:

```http
POST /v1/invoices/{id}/publish
Content-Type: application/json

{ "comment": "Ready to go out" }
```

The answer is `200 { "status": "applied" }` or `202 { "status": "pending", "approvalId": "…" }`.

- **An effect sets only `.readOnly()` fields.** A request may set any other field, a custom field included, without approval. An effect that sets one fails with an error naming it. Run each action once in your tests.
- **An effect may run more than once.** Make it idempotent.
- **An action without exactly one effect stops the start.**

## Switching it on

- Approval is off until the flag `<camelPath>.<action>Approval` (`invoices.publishApproval`) is on for the tenant or a unit, in [settings](../settings/README.md). With `flag: false` no flag is needed: the policy alone decides.
- The action runs at once when the flag is off, the policy is disabled, or its `when` condition does not hold.

## Policies

`forRecord()` takes a `policy` as the code's default. Administrators store their own versions at runtime.

- **Stages** (1 to 10), each with approvers (`role`, `unitRole`, `permission`, `users`) and a mode (`any`, `all`, `quorum`).
- **Per stage:** `remindAfter`, `dueAfter`, then `onOverdue` `expire` or `escalate` (to `escalateTo`). Durations look like `30m`, `8h`, `2d`, `1w`.
- **`when`:** a condition on the request's payload, the record's `{ title }`.
- **`resubmitWithin`:** how long the requester has after changes were requested (default 30 days).
- **Default:** one stage, decided by anyone who may update the record.

A request keeps the copy of the policy it started with.

## Routes

The action route is under the record. The rest is under `/v1/approvals`.

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/<records>/{id}/<action>` | whoever may update the record | asks (`markPaid` is `/mark-paid`). 403 `forbidden`, `not_while_impersonating`, 404, 409 `approval_pending`, 422 `approval_no_approvers` |
| `GET /v1/approvals` | what you take part in; `Approval.read` sees all | `assignedToMe`, `requestedByMe`, `decidedByMe`, `status`, `subject`, `action`, `recordId`, `dueAt` |
| `GET /v1/approvals/{id}` | as above | stages, assignments, timeline and what you may do (`can`), with an `ETag` |
| `POST /v1/approvals/{id}/approve` | an approver or their delegate | approve; `comment` optional |
| `POST /v1/approvals/{id}/reject` | an approver or their delegate | `comment` required |
| `POST /v1/approvals/{id}/request-changes` | an approver or their delegate | `comment` required |
| `POST /v1/approvals/{id}/resubmit` | the requester | a new round from the first stage. 409 `approval_not_changes_requested`, 422 `approval_no_approvers` |
| `POST /v1/approvals/{id}/cancel` | the requester, or `Approval.cancel` | withdraws it |
| `POST /v1/approvals/{id}/abandon` | `Approval.abandon` | ends an approved request whose effect will never apply. 409 `approval_not_stuck` |
| `GET /v1/approvals/delegations` | users | delegations you gave and hold |
| `POST /v1/approvals/delegations` | users | `{ toUserId, startsAt, endsAt, subject? }` |
| `DELETE /v1/approvals/delegations/{id}` | users | ends one you gave |
| `GET /v1/approvals/policy-types` | `Approval.managePolicies` | the approver rules, modes and conditions, with their schemas |
| `GET /v1/approvals/policies` | `Approval.managePolicies` | every approvable action and its policy |
| `GET /v1/approvals/policies/{key}` | `Approval.managePolicies` | one (`Invoice.publish`) |
| `PUT /v1/approvals/policies/{key}` | `Approval.managePolicies` | stores a new version. 409 `approval_policy_changed` |
| `DELETE /v1/approvals/policies/{key}` | `Approval.managePolicies` | back to the code's default |

- Decisions, cancel, resubmit and abandon take `If-Match` with the request's `ETag` (412).
- A decision answers 403 `approval_not_assignee`, `approval_self_approval` or `not_while_impersonating`, and 409 `approval_already_decided` or `approval_closed`.
- Each item of the list carries `can` and `etag`, so you can decide from the list.
- `Approval.read`, `cancel` and `abandon` may each be limited to one subject. Taking part needs no permission.

## Settings

No environment variables. One runtime setting:

| Setting | Does |
| --- | --- |
| `approvals.maxDelegationDays` | The longest delegation, in days (default 90). |

## Limits

- **While a request waits, or is approved but not yet applied**, update and delete answer 409 `approval_pending`. So does adding, replacing or removing one of its files.
- **A record changed after the request** ends it as `failed` (`record_changed`) instead of applying it.
- **An effect that keeps failing** is tried 8 times over about twenty minutes, then the request ends as `failed` (`apply_failed`).
- **Deleting a record** cancels its requests sent back for changes. Purging it removes its requests.
- **A deactivated member's** assignments close and their delegations end.
- **An administrator acting as someone else** cannot request, decide or delegate.
- A request or decision `comment` is at most 2000 characters.

## What is kept

- The timeline (`approval_events`) has no retention of its own. It goes with its request, which goes when the record is deleted for good.
- A person's requests, decisions and delegations are in their data export (`approvals`). Deleting the account keeps requests and decisions without the name. On a record under a legal hold, that happens the night after release.

## Metrics

| Metric | Is |
| --- | --- |
| `approvals_overdue_seconds` | how far the most overdue pending stage is past its deadline |
| `approvals_unapplied_seconds` | how long the oldest approved request has waited for its effect |

A worker on one instance reads them every 15 seconds across all tenants. They never appear without `DATABASE_MAINTENANCE_URL`. A reading older than a minute is counted in `metric_read_failures` instead. Aggregate with `max()`.

## How it works

- One durable workflow per request (core/workflows) starts stages, reminds, escalates, expires and runs the effect.
- Decisions are taken under the request's row lock and reach the workflow as signals.
- When a tenant is erased, its workflows are deleted after the purge commits. A purge that rolls back keeps them.
- Domain events `approval.*` go through the outbox. Webhooks reach only the API client that made the request.

## Remove it

`pnpm module:remove approvals` is a dry run, and `--apply` does it. No other module uses it. Its tables stay ([removing a module](../../../../../docs/removing-a-module.md)).
