# Notifications

Tells people and API clients that something happened. Each recipient reads it in the app, and may also get it by mail or web push. People can also watch records and hear when they change.

## What it does

- **Stores each notification** in the tenant it was sent in. Recipients list, read and remove their own, never another's.
- **Delivers after your transaction commits**, on a worker. If the transaction rolls back, nothing is sent.
- **Always in-app and realtime.** Mail and web push follow the type's defaults and the person's preferences.
- **Mail** goes at once, or in an hourly or daily digest. Only a proved address gets mail, mandatory types included.
- **Digests** run hourly at :05. A daily one is due at `NOTIFICATIONS_DIGEST_HOUR` in the person's time zone. It is one mail per person across their tenants, listing at most 100 notifications.
- **Web push** is off until `WEB_PUSH_SUBJECT` is set. Quiet hours hold a push until they end, unless the type is `urgent`.
- **Collapses repeats.** A newer notification with the same `key` replaces the older one and counts up.
- **Skips** a deactivated user, a person who left the tenant, and the system principal.
- **API clients** get a `notification.created` webhook ([webhooks](../webhooks/README.md)), when they subscribed to it.
- **Sends its own types**: account security alerts (`security.*`) and `security.break-glass-started` to a tenant's administrators.

Where one notification goes:

```mermaid
flowchart LR
    N["notify() in your<br/>transaction"] --> D["Worker reads<br/>preferences"]
    D --> A[In-app and realtime]
    D -->|immediate| M[Mail]
    D -->|hourly or daily| G[Digest mail]
    D -->|push on| P["Web push, after<br/>quiet hours"]
    D -->|API client| W[Webhook]
```

## Use it

Declare your types, and import them in the module that sends them:

```ts
import { defineNotifications } from '../../modules/notifications/notifications.types.js';
import { NotificationsModule } from '../../modules/notifications/notifications.module.js';

export const INVOICE_NOTIFICATIONS = defineNotifications([
  {
    type: 'invoice.sent',
    email: 'immediate', // the default: false | immediate | hourly | daily
    push: true, // web push, when WEB_PUSH_SUBJECT is set
    mandatory: false, // true: a channel on by default can't be switched off
    urgent: false, // true: push goes through quiet hours
    // fixed: ['email'], // channels not offered: the default always holds
    // collapse: true, // every notification of this type collapses into one
    data: z.object({ invoiceId: z.uuid(), number: z.string() }), // the texts' placeholders
  },
]);

// invoices.module.ts
imports: [NotificationsModule.forFeature(INVOICE_NOTIFICATIONS)]
```

Add the texts to the module's `i18n/en.json`:

```json
{ "notifications": { "invoice": { "sent": {
  "label": "Invoice sent",
  "title": "Invoice sent",
  "body": { "one": "Invoice {number} was sent.", "other": "{count} invoices were sent; the latest is {number}." }
} } } }
```

Send it inside the transaction of your change. `notify()` throws outside one.

```ts
import { NotificationsService } from '../../modules/notifications/notifications.service.js';

@Transactional()
async send(invoice: { id: string; ownerId: string; number: string }) {
  await this.notifications.notify({
    type: 'invoice.sent',
    to: invoice.ownerId, // 'user:<id>', 'client:<id>', a principal, or a list of at most 500
    data: { invoiceId: invoice.id, number: invoice.number },
    link: `/invoices/${invoice.id}`, // a path of the web app
    key: `invoice.sent:${invoice.id}`, // optional
  });
}
```

The app stops at start if a type is declared twice, has a malformed name, or has no `label`, `title` and `body` in the English catalog. `notify()` throws for an undeclared type, and for `data` that fails the schema.

A recipient changes their settings like this. The body replaces all their settings.

```http
PUT /v1/notifications/preferences
{ "invoice.sent": { "email": "daily", "push": false } }
```

The in-app AI assistant can read a person's notifications through the `list_notifications` tool.

## Watching records

Make a record watchable with the generator (`pnpm feature:add <name> --addons notifications`, [adding a feature](../../../../../docs/adding-a-feature.md)), or in the feature's imports:

```ts
imports: [NotificationsModule.forRecord(INVOICE)]
```

- `POST|DELETE /v1/<records>/{id}/watch`, and `?include=watching` on reads.
- Whoever may read the record may watch it. A record you may not read is a 404.
- The creator watches from the start.
- When someone else updates it, watchers get `record.changed` (daily mail by default). Repeated changes count up in one notification.
- A bulk run sends one `record.bulk-changed` per run and watcher, at its end, counting the records. Its link lists what the run changed (`?bulkRun=<id>`).
- A purge forgets the watchers. A merge moves the duplicate's watchers to the survivor.

For your own notices about a record, two exported services help:

- `RecordNotices.send(record, row, to, { type, data, key, link })` tells only those of `to` who may read the record now. Each gets the name they may read as `data.title`: its title, else its type and number (`invoice INV-7`).
- `SubscriptionsService`: `subscribe`, `notifyWatchers({ subject, recordId, row, type, data, except })` (only watchers who may still read `row`), `watchers`, `watching`, `forget(subject, ids)` and `erase(principal)`.

`PUT /v1/subscriptions/{subject}/{recordId}` watches any record whose module registers a finder with `@AccessRecordFinder`.

## Routes

"Yourself" means any signed-in user or API client, on their own data. An administrator acting as someone gets 403 `not_while_impersonating` on every change, and on reading preferences, quiet hours and devices.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/notifications` | yourself | Lists yours, newest first. Filter by `read`, `type`, `key` and dates; cursor pages. |
| `GET /v1/notifications/unread-count` | yourself | Counts unread ones. Stops at 1,000 (`unreadCapped`). |
| `POST /v1/notifications/read-all` | yourself | Marks all read, or those created before `before`. |
| `POST /v1/notifications/{id}/read` | yourself | Marks one read. 404 if not yours. |
| `DELETE /v1/notifications/{id}` | yourself | Removes one. 404 if not yours. |
| `GET /v1/notifications/types` | yourself | Lists the types and the channels you may set. |
| `GET /v1/notifications/preferences` | yourself | Shows your settings per type. |
| `PUT /v1/notifications/preferences` | yourself | Replaces them. A type or channel left out returns to its default. 400 `validation_failed` names `<type>.<channel>`. Audited. |
| `GET /v1/notifications/quiet-hours` | users | Shows your quiet hours. |
| `PUT /v1/notifications/quiet-hours` | users | Sets `start` and `end` (`HH:MM`); may pass midnight. 400 `validation_failed`. Audited. |
| `DELETE /v1/notifications/quiet-hours` | users | Removes them. Audited. |
| `POST /v1/notifications/test` | yourself | Sends you `notification.test`. 404 in production. |
| `GET /v1/notifications/unsubscribe/{token}` | public | Says what an unsubscribe link stops. Changes nothing. 400 for a bad link. |
| `POST /v1/notifications/unsubscribe/{token}` | public | Switches that mail off (RFC 8058 one-click). 400 for a bad link. Audited. |
| `GET /v1/devices/web-push` | yourself | Gives the public key a browser subscribes with, or null. |
| `PUT /v1/devices` | users | Registers or refreshes this browser. 400, 404 `feature_off`, 401 if the sign-in was revoked. Audited. |
| `GET /v1/devices` | users | Lists your registered browsers. |
| `DELETE /v1/devices/{id}` | users | Removes one. 404 if not yours. Audited. |
| `GET /v1/subscriptions` | yourself | Lists the records you watch. |
| `PUT /v1/subscriptions/{subject}/{recordId}` | may read the record | Watches it. 404 if missing or unreadable. |
| `DELETE /v1/subscriptions/{subject}/{recordId}` | yourself | Stops watching. 404 if you were not. |
| `POST /v1/<records>/{id}/watch` | may read the record | Watches it. 404 if missing or unreadable. |
| `DELETE /v1/<records>/{id}/watch` | yourself | Stops watching. 404 if you were not. |

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `NOTIFICATIONS_RETENTION_DAYS` | `90` | Deletes notifications read longer ago than this, nightly. |
| `NOTIFICATIONS_MAX_AGE_DAYS` | `365` | Deletes any notification older than this, read or not. |
| `NOTIFICATIONS_DIGEST_HOUR` | `8` | The hour (0-23, user's clock) of the daily digest. |
| `NOTIFICATIONS_TIMEZONE` | `UTC` | The time zone of users who chose none. |
| `MAIL_UNSUBSCRIBE_MAILTO` | none | A mailbox also named for unsubscribe requests, besides the link. |
| `WEB_PUSH_SUBJECT` | web push off | A `mailto:` or https contact. Turns web push on. |
| `WEB_PUSH_PUBLIC_KEY` | generated once and stored | The VAPID public key. Set both keys or neither. |
| `WEB_PUSH_PRIVATE_KEY` | generated once and stored | The VAPID private key. `WEB_PUSH_PRIVATE_KEY_FILE` also works. |
| `WEB_PUSH_DEVICE_RETENTION_DAYS` | `270` | Forgets browsers not seen for this long. Keep it well above 30. |

## Limits

- `notify()` takes at most 500 recipients. Chunk a broadcast through a queue job.
- A person keeps the 20 browsers seen last. Registering another forgets the rest.
- A push endpoint must be https, without credentials, and not a private, loopback or metadata address. A host that resolves to one is refused when sending.
- A push exchange is cut at 10 seconds and 16 KiB of answer. A push body is cut at 500 characters.
- A browser is forgotten when the push service says it is gone, or its sign-in ends. Signing out everywhere or resetting the password forgets all of them.
- With the tenant's `mail.delivery` off or essential only, no digest lists its notifications, and they are not sent later. Mandatory types count as essential mail.
- Unsubscribe links work for a year. Mandatory types carry none. `List-Unsubscribe` headers are added only when the app URL is https.
- Security alerts are not mailed from here; iam/account mails each one. An alert outside any tenant has only that mail.
- A record's watchers are notified inside the change's transaction. A bulk run's are told after it: a run whose process dies tells nobody, and the audit log has what it did.
- Personal data export and erasure include notifications, watched records, preferences and browsers.

## How it works

`notify()` stores the row and publishes `notification.stored` to the outbox. The delivery handler reads the recipient, preferences and language as they are then. Mail and push jobs have ids made from the notification, so a retry queues them once.

Realtime events: `notification`, `notification.read`, `notifications.read-all`, `notification.removed` and `notifications.unread-count`.

An operator can drop a flooded person's undelivered backlog in every tenant with `pnpm ops notifications:settle <email> [--before <date>]` ([ops commands](../../cli/README.md)). No push, mail or webhook goes out for it. Mandatory types stay. It is audited as `ops.notifications-settled`.

## Remove it

`pnpm module:remove notifications` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Remove acknowledgments, approvals, attachments, automations, comments and what depends on them first; the dry run prints the order. The web app uses notifications in several places, which you must change by hand.
