# Outbox and domain events

Events that are delivered if, and only if, the change that caused them commits. Built on `@nestjs/outbox` and PostgreSQL.

## What it does

- **Publish:** the event is stored in the same transaction as your change, with its tenant: the current one, or `publish()`'s `tenantId` when the change is made from outside it.
- **Delivery:** a worker delivers it at once after the commit, in that tenant. Without Redis, within about a second.
- **Once per consumer:** an event delivered twice runs each consumer once.
- **Failures:** an event is tried 20 times, from about a second to at most 5 minutes apart, then dead-lettered. `NonRetryableMessageError` dead-letters at once.
- **Order:** events with the same `key` are delivered one at a time, in publish order.
- **Erasure:** events tagged with a `subject` are deleted when that subject is erased.
- **Retention:** every night at 04:20 UTC, old dead letters and old consumer records are deleted.
- **Metric:** workers report `outbox_lag_seconds`, the wait of the longest-waiting due event. Aggregate with `max()`.

One event, from publish to handler:

```mermaid
sequenceDiagram
    participant S as Your service
    participant O as Outbox table
    participant R as Relay
    participant H as Handler
    S->>O: publish in the transaction
    R->>O: claim once committed
    R->>H: deliver in the tenant
    alt succeeds
        H-->>R: done
    else fails
        R->>H: retry, 20 attempts in all
        R->>O: then dead-letter
    end
```

## Use it

Define an event in the module that owns it. There is no central list.

```ts
import { defineEvent } from '../../core/outbox/events.js';

export const INVOICE_PAID = defineEvent<{ invoiceId: string }>('invoice.paid');
```

Publish it inside the transaction of the change:

```ts
import { Transactional } from '@nestjs-cls/transactional';
import { Events } from '../../core/outbox/events.js';

@Transactional()
async pay(invoiceId: string) {
  // ...the change
  await this.events.publish(INVOICE_PAID, { invoiceId }, { key: invoiceId });
}
```

Subscribe from any module:

```ts
import { OnDomainEvent } from '../../core/outbox/events.js';

@OnDomainEvent(INVOICE_PAID, { consumer: 'invoice-receipt' })
async sendReceipt({ invoiceId }: { invoiceId: string }) {}
```

Keep the `consumer` name stable. To make database writes exactly once, use the handler's second argument: `ctx.processInTransaction(tx, work)`.

For erasure, publish with `{ subject }`: an opaque key from `PersonalDataService.subjectKey()`, never raw personal data.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `OUTBOX_RELAY` | `on` | Delivers events. `off` in tests and in a worker kept for heavy queues. |
| `OUTBOX_RELAY_BATCH_SIZE` | `100` | Events claimed per poll. |
| `OUTBOX_RELAY_CONCURRENCY` | `10` | Events delivered at once. |
| `OUTBOX_DEAD_LETTER_RETENTION_DAYS` | `14` | Dead letters older than this are deleted. Requeue them before. |
| `OUTBOX_INBOX_RETENTION_DAYS` | `30` | Records of which events each consumer processed. |

## Limits

- Publishing outside a transaction throws.
- An event nothing subscribes to is not stored, and `publish()` returns `undefined`.
- `OUTBOX_INBOX_RETENTION_DAYS` may not be shorter than the dead-letter retention. The start fails, because a requeued event would run again.

## How it works

- The tables are in the `nest_outbox` schema. The app's role may not create tables, so the `background-stores` migration creates them, run as the owner. The store only checks them at start.
- A commit calls the workers over Redis (`outbox-wake.ts`), at most once in 15 ms for all processes together. The first worker to take the call starts a batch beside the one it is at, four at most; the others stay at their work, since only one claim runs at a time. The package wakes the relay of its own process only, and events come from the API. A lost call costs a second: the relay still looks once a second.
- A process waits for its turn to claim with one database connection (`outbox.store.ts`), whatever number of batches it has open. With more, a long queue leaves too few connections to finish what is claimed: it comes back, and the queue grows while every worker is idle.
- After upgrading `@nestjs/outbox`, run `pnpm exec nest-outbox sql --from <n> --statement-breakpoints` into a `drizzle-kit generate --custom` migration.
- Unsubscribed events are skipped because the outbox would retry them and hold back later events of the same key.
