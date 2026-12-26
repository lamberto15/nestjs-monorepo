# Automations

A tenant's own business rules, without code. When a record is created or changed and a condition holds, a few things happen to it.

## What it does

- **A rule** is a trigger (`created`, or `updated`), a condition and up to 5 actions.
- **`updated` may name a `field`:** the rule runs only when that field's value changed.
- **The condition** is an [expression](../expressions/README.md) on the record, or none (every record).
- **It runs as the user who activated it**, with their permissions as they are at each run.
- **Actions:** set a field, notify people, send a webhook, add a tag.
- **Try it first** with a simulation that changes nothing. Read what each run did in the run log.

One run of a rule:

```mermaid
flowchart TD
    T["Record created<br/>or updated"] --> C{Condition holds?}
    C -->|no| S[No run]
    C -->|yes| A{Actions allowed?}
    A -->|no| F["Failed run<br/>(5 in a row: rule off)"]
    A -->|yes| L{"Under 100<br/>an hour?"}
    L -->|no| W["Waits its turn,<br/>then checks again"]
    L -->|yes| R["All actions, in<br/>one transaction"]
```

## Use it

Generate a feature with it:

```bash
pnpm feature:add invoices --addons automations
```

Or add it to a feature module:

```ts
import { AutomationsModule } from '../../modules/automations/automations.module.js';

imports: [AutomationsModule.forRecord(INVOICE)],
```

This also adds the webhook `<item>.automation-matched`. A rule is created as a draft, then activated with the `version` you looked at:

```json
{
  "name": "Escalate",
  "subject": "Invoice",
  "trigger": "updated",
  "field": "status",
  "condition": "status == 'overdue' and total > 100",
  "actions": [
    { "type": "setField", "field": "priority", "value": "high" },
    { "type": "notify", "userIds": ["…"] }
  ]
}
```

## Actions

| `type` | Does |
| --- | --- |
| `setField` | `{ field, value }`: a plain field (text, number, yes/no, choice, date), written as the owner |
| `notify` | `{ userIds }` (at most 10): `automation.notified` to those who may read the record |
| `webhook` | `{}`: `<item>.automation-matched` to the subscribed API clients that may read the record |
| `addTag` | `{ tagId }`, declared by [tags](../tags/README.md): adds a tag, keeping the others |

**Declare your own** in any module. Automations finds it at startup.

```ts
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  type ActionContext,
  AutomationAction,
  type AutomationActionHandler,
  type PlannedAction,
} from '../../modules/automations/automation-actions.js';

const params = z.object({ note: z.string().max(200) });

@AutomationAction('logNote')
@Injectable()
export class LogNoteAction implements AutomationActionHandler<z.infer<typeof params>> {
  readonly params = params;

  async plan({ params }: ActionContext<{ note: string }>): Promise<PlannedAction> {
    // Check the permission as `principal` here.
    return {
      allowed: true,
      detail: params.note,
      apply: async () => {
        // Write here. It runs in the run's transaction; a simulation never calls it.
      },
    };
  }
}
```

- `supports()`, `check()` (when a rule is saved) and `describe()` (in `GET …/subjects`) are optional.
- A refusal is `{ allowed: false, reason, detail }`. Add `recordOnly: true` when the owner may do it on other records. That refusal never switches the rule off.

## Routes

Users only. `configure` is never allowed while impersonating. No seeded role has either permission.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/automation-rules` | `AutomationRule.read` | cursor pages; `?status=`, `?subject=`, `?name.contains=` |
| `GET /v1/automation-rules/subjects` | `AutomationRule.read` | what rules may be about: fields, condition variables, actions |
| `POST /v1/automation-rules` | `AutomationRule.configure` | a draft (201) |
| `GET /v1/automation-rules/{id}` | `AutomationRule.read` | one rule |
| `PATCH /v1/automation-rules/{id}` | `AutomationRule.configure` | changes it |
| `DELETE /v1/automation-rules/{id}` | `AutomationRule.configure` | deletes it and its runs |
| `POST /v1/automation-rules/simulate` | `AutomationRule.configure` | what a definition would do now |
| `POST /v1/automation-rules/{id}/activate` | `AutomationRule.configure` | `{ version }`: it runs as you. 409 `automation_active`, `automation_changed` |
| `POST /v1/automation-rules/{id}/disable` | `AutomationRule.configure` | stops it at once |
| `GET /v1/automation-rules/{id}/runs` | `AutomationRule.read` | the run log; `?status=`, `?recordId=` |

- A bad definition is a 400 `validation_failed` naming `condition` or `actions.<n>`.
- A condition that reads a field you may not see is a 403 `field_forbidden`.
- A change of trigger, field, condition or actions is a new `version`. An active rule becomes a draft again.
- Audited: `automation-rule.created`, `.updated`, `.deleted`, `.activated`, `.disabled`.

A simulation reads the most recently changed records you may read, or `recordIds`, at most `limit` (default 20, 50 at most). It says `truncated` when it hit the limit. It does not replay a `field` trigger (`triggerSimulated: false`). Nothing is written or sent.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `AUTOMATIONS_RUN_RETENTION_DAYS` | `90` | Older runs are deleted every night. |

## Limits

- **20 active rules per tenant** (400 on activate) and 5 actions per rule.
- **No loops.** Writes made by a rule's actions trigger no rule.
- **100 runs an hour per rule.** The next ones wait in order and then check the record as it is by then. The log shows them once they ran. A rule changed or switched off meanwhile does nothing with them, even if it is on again. After hours without a worker they still go 100 an hour.
- **A run is refused** (`run_limit`) instead of waiting past 2,000 runs in a day, waiting ones included. Also when one record took more than half of the hour. This ends a rule that feeds itself through another system.
- **A refused run** stays in the log (`status: failed`, such as `notify: no_recipient`). A passing error is retried.

**A rule is switched off** for one of these reasons:

| Reason | When |
| --- | --- |
| `manual` | a person switched it off |
| `failing` | 5 failed runs in a row |
| `owner_inactive` | the owner is no longer an active member |
| `subject_gone` | the record type is no longer registered |

The owner is told why (`automation.disabled`), unless they did it. Only failures of the rule or its owner count towards the 5. These do not count: a record the owner may not change, one that refuses the write as it is now (an approval is pending), a condition its values cannot answer, and `run_limit`.

## How it works

- `forRecord()` publishes `automation.due` in the write's transaction, for each active rule the change triggers.
- A worker runs it in the event's tenant. It keeps the log as `system:automations`, but actions run as the owner.
- All actions of one run share one transaction with the run's record.
- The nightly cleanup runs at 04:40 UTC on one instance.

## Remove it

`pnpm module:remove automations` is a dry run, and `--apply` does it. Remove `modules/tags` first, because it uses this one. Its tables stay ([removing a module](../../../../../docs/removing-a-module.md)).
