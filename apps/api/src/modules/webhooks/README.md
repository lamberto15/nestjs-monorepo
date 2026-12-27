# Webhooks

Sends events to API clients as signed HTTP requests, and receives signed requests from a tenant's own systems. Built on `@nestjs/webhooks`.

## What it does

- **Outgoing:** an API client subscribes URLs to event types. Each event it may read is signed (Standard Webhooks), sent, and retried.
- **Administrators can manage** a client's endpoints and see its deliveries.
- **Incoming:** a tenant registers senders. Each gets a secret and a URL, and a module handles the event types it declares.
- **A delivery log** keeps each delivery's attempts and the last request sent, never a secret.
- **A new API key** is announced to the rotated client only, as `security.api-key-rotated`.

An outgoing delivery, from your event to the receiver:

```mermaid
sequenceDiagram
    participant M as Your module
    participant R as Outbox relay
    participant W as Delivery worker
    participant C as Receiver
    M->>R: publish in the transaction
    R->>W: a message per allowed client
    W->>C: signed POST
    alt 2xx
        C-->>W: succeeded
    else 410 or refused address
        W->>W: failed, no retry
    else other failure
        W->>C: retry, up to 50 attempts
        W->>W: then failed
    end
```

## Use it

**A record's events.** Use the generator, `pnpm feature:add <name> --addons webhooks` ([adding a feature](../../../../../docs/adding-a-feature.md)), or add:

```ts
imports: [WebhooksModule.forRecord(INVOICE)]
```

It offers `invoice.created`, `.updated`, `.deleted` and `.restored`. `data` is the record as the API shows it, without `can` and add-on fields. A client gets it only for a record it may read, redacted as for a read. A deletion is checked against the record as it was.

**A module's own event.** `data` is the public payload: keys it does not declare are never sent. A client gets the event only if it may `read` the `subject`, redacted the same way.

```ts
import { WebhooksModule } from '../../modules/webhooks/webhooks.module.js';

imports: [
  WebhooksModule.forFeature([
    {
      event: invoiceSent, // defineEvent<InvoiceSent>('invoice.sent')
      subject: 'Invoice',
      description: 'An invoice was sent.',
      data: z.object({ id: z.uuid(), title: z.string() }),
    },
  ]),
]
```

Publish the event in your transaction as usual (`events.publish(invoiceSent, …)`). The same declaration also puts it in the event feed ([feed](../feed/README.md)). Set `feed: false` for webhooks only.

A client then subscribes:

```http
POST /v1/webhook-endpoints
{ "url": "https://example.com/hooks", "eventTypes": ["invoice.sent"] }
```

`"*"` subscribes to all. The answer holds the `whsec_…` secret, shown once.

## Verifying a signature

Every request carries `webhook-id`, `webhook-timestamp` and `webhook-signature`. The signature header is a space-separated list of `v1,<base64>`. Each is an HMAC-SHA256 of `id.timestamp.body`, keyed with the secret's base64 part. Accept the request if any one matches.

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

// `raw`: the request body's bytes as received, before any JSON parsing.
function verify(secret: string, headers: Record<string, string>, raw: Buffer) {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const expected = createHmac('sha256', key)
    .update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.`)
    .update(raw)
    .digest();
  return headers['webhook-signature'].split(' ').some((entry) => {
    const given = Buffer.from(entry.replace(/^v1,/, ''), 'base64');
    return entry.startsWith('v1,') && given.length === expected.length && timingSafeEqual(given, expected);
  });
}
```

- A retry or replay has the same `webhook-id`. Use it to skip what you already handled.
- The timestamp is signed, so you can refuse old requests.
- After a secret rotation, both secrets sign for 24 hours.

## Which records' events a client receives

A record's events go to the client that owns the record. An administrator can widen this with the client's scope:

- `own` (default): only records the client owns.
- `tenant`: also records that users and other clients own.

Either way the client's role must be able to `read` the record, and unreadable fields are left out. A module event that is not a record's has no owner and follows the read permission alone.

## Managed by a user

The routes under `/v1/access/clients/{clientId}/` do what the client's own routes do, on its behalf. They need:

- a signed-in user (an API key is not accepted) with `Webhooks.manageEndpoints`, not impersonating;
- a client of the user's tenant (another's is a 404), and authority over it (403 `authority_required`): you hold everything its roles give;
- `API_CLIENTS` on.

Creating an endpoint, rotating a secret and changing the scope need a recent sign-in (403 `reauthentication_required`). Changes are audited as the user's. A client's own changes are not audited.

## Receiving webhooks

Register a sender at `/v1/webhook-senders`, then handle its events with a method on a provider:

```ts
import { OnIncomingWebhook, type IncomingEventContext } from '../../modules/webhooks/incoming-events.js';

@Injectable()
export class InvoicePaidReceiver {
  constructor(
    private readonly invoices: InvoicesService,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
  ) {}

  @OnIncomingWebhook({
    type: 'invoice.payment-received',
    description: 'Marks an invoice paid.',
    data: z.object({ invoiceId: z.uuid() }),
    example: { invoiceId: '0192…' },
    delivery: 'Deduplicated by the webhook-id; answered 200 once handled.',
  })
  paid({ webhook }: IncomingEventContext) {
    return this.txHost.withTransaction(async () =>
      webhook.processInTransaction(this.txHost.tx, () =>
        this.invoices.markPaid(webhook.payload.data),
      ),
    );
  }
}
```

**Write through `processInTransaction()`**, so the `webhook-id` commits with your writes and they happen once. Without it the handler can run twice for one id: after a failure halfway, a stopped process, or two instances at once. Put what a rollback cannot undo, such as mail, in an event published in that transaction ([background work](../../../../../docs/background-work.md)).

The sender signs as above with its secret and posts `{ type, data }`. The signature is checked on the raw body with a 5 minute timestamp window. A `webhook-id` already handled is answered without running the handler. No CSRF exclusion is needed. A secret set in the environment for one global sender is not offered.

## Routes

A client's own routes need its API key, and another client's endpoint or delivery is a 404. Each route under `/v1/access/clients/{clientId}` has the same effect as its own-key twin.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/webhook-event-types` | signed in | Lists types an endpoint can subscribe to. |
| `POST /v1/webhook-endpoints` | API client | Subscribes a URL. 400 `webhooks_refused`, 409 `webhook_endpoint_limit`. Takes `Idempotency-Key`. |
| `GET /v1/webhook-endpoints`, `GET /v1/webhook-endpoints/{id}` | API client | Lists or shows endpoints. |
| `PATCH /v1/webhook-endpoints/{id}` | API client | Changes `url`, `eventTypes`, `description`, `enabled`. |
| `DELETE /v1/webhook-endpoints/{id}` | API client | Unsubscribes. |
| `POST /v1/webhook-endpoints/{id}/rotate-secret` | API client | Returns a new secret. |
| `POST /v1/webhook-endpoints/{id}/test` | API client | Sends `webhook.test` to this endpoint only. |
| `GET /v1/webhook-deliveries`, `GET /v1/webhook-deliveries/{id}` | API client | The log, or one delivery with every attempt and the last request. |
| `POST /v1/webhook-deliveries/{id}/retry` | API client | Sends one again, same `webhook-id` and body. |
| `POST /v1/webhook-deliveries/retry` | API client | Retries failed ones, by `endpointId` and `since`. |
| `POST /v1/access/clients/{clientId}/webhook-endpoints` | `Webhooks.manageEndpoints` | Subscribes a URL. |
| `GET /v1/access/clients/{clientId}/webhook-endpoints`, `GET /v1/access/clients/{clientId}/webhook-endpoints/{id}` | `Webhooks.manageEndpoints` | Lists or shows. |
| `PATCH /v1/access/clients/{clientId}/webhook-endpoints/{id}`, `DELETE /v1/access/clients/{clientId}/webhook-endpoints/{id}` | `Webhooks.manageEndpoints` | Changes or unsubscribes. |
| `POST /v1/access/clients/{clientId}/webhook-endpoints/{id}/rotate-secret` | `Webhooks.manageEndpoints` | Returns a new secret. |
| `POST /v1/access/clients/{clientId}/webhook-endpoints/{id}/test` | `Webhooks.manageEndpoints` | Sends a test event. |
| `GET /v1/access/clients/{clientId}/webhook-deliveries`, `GET /v1/access/clients/{clientId}/webhook-deliveries/{id}` | `Webhooks.manageEndpoints` | The log. |
| `POST /v1/access/clients/{clientId}/webhook-deliveries/{id}/retry`, `POST /v1/access/clients/{clientId}/webhook-deliveries/retry` | `Webhooks.manageEndpoints` | Retries. |
| `GET /v1/access/clients/{clientId}/webhook-scope`, `PUT /v1/access/clients/{clientId}/webhook-scope` | `Webhooks.manageEndpoints` | Reads or sets `{ scope }`. |
| `GET /v1/webhook-senders`, `GET /v1/webhook-senders/{id}` | `Webhooks.manageSenders` | Lists or shows senders. |
| `POST /v1/webhook-senders` | `Webhooks.manageSenders`, recent sign-in | Registers one. Returns its secret once and its `path`. 409 `conflict`. Audited. |
| `PATCH /v1/webhook-senders/{id}` | `Webhooks.manageSenders` | Describes, disables or enables. Audited. |
| `POST /v1/webhook-senders/{id}/rotate-secret` | `Webhooks.manageSenders`, recent sign-in | New secret. The old one works for `graceSeconds` (default 1 day, at most 7, 0 stops it). Audited. |
| `DELETE /v1/webhook-senders/{id}` | `Webhooks.manageSenders` | Removes it. Audited. |
| `GET /v1/webhook-incoming-event-types` | `Webhooks.manageSenders` | Lists declared incoming types and their schemas. |
| `POST /v1/webhooks/tenants/{tenantId}/senders/{name}` | signed request | Receives an event. 400 `validation_failed`; 401 for a bad or stale signature, or an unknown or disabled sender. An unhandled type is answered `handled: false`. |

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `WEBHOOKS_ALLOW_LOOPBACK` | `off` | Allows `http` to 127.0.0.1 (not to the name `localhost`). Never in production. |
| `WEBHOOKS_WORKER` | `on` | This process sends deliveries. It also needs a worker `APP_ROLE`. |
| `WEBHOOKS_DELIVERY_RETENTION_DAYS` | `30` | Deletes finished deliveries older than this, nightly at 03:35 UTC. |

`DATA_ENCRYPTION_KEYS` is required: secrets are stored encrypted.

## Limits

- A client has 20 endpoints. The count is not locked, so simultaneous creates may pass it.
- A URL must be https and public. Private, loopback, link-local and metadata addresses are refused when saved and at every attempt. Redirects are not followed. A refused address fails without a retry.
- An attempt times out after 15 seconds. The log keeps the first 4 KB of each response.
- Up to 50 attempts, waits growing from 5 seconds to 1 hour. An endpoint failing for 5 days is disabled.
- One endpoint has at most sixteen deliveries in flight across all workers, sixty-four when its oldest has been due for a second, two after a failed attempt. A slow one holds up only itself, and its deliveries may arrive out of order. One that takes 100 ms to answer got 72 a second from one worker in the load test of 2026-12-27.
- A sender's `webhook-id` is at most 200 characters. A sender's name is lower-case letters, digits and hyphens, at most 63.

## How it works

- The package's store lives in the `nest_webhooks` schema. Its tenant is the API client.
- The last request of a delivery is recorded only with `DATABASE_MAINTENANCE_URL`; without it a warning is logged and the webhook still goes.
- A deleted client's endpoints are deleted by the worker after the delete commits. A deactivated client keeps them. An erased tenant's endpoints, deliveries and messages go too.
- A tenant moved to its own server takes its endpoints, ids and current signing secret, not the delivery log ([tenant-move](../tenant-move/README.md)).
- Rotating `DATA_ENCRYPTION_KEYS` re-seals the secrets; receivers notice nothing.
- Metric `webhook_delivery_lag_seconds`: how long the oldest never-tried delivery has waited. Aggregate with `max()`.
- The app is created with `rawBody: true`, which incoming signatures need.

## Remove it

`pnpm module:remove webhooks` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Approvals, automations, feed, notifications and what depends on them go first; the dry run prints the order. Change web files and tests that call webhook routes by hand.
