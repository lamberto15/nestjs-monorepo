# modules/notifications

How a module tells people something happened, once: stored to read later,
pushed live, mailed at once or in a digest, pushed to a browser, as each
recipient prefers. Also watching records (subscriptions) and the routes under
`/notifications`, `/devices`, `/subscriptions`.

## Declare a type, send it

```ts
// notes.notifications.ts
export const NOTE_NOTIFICATIONS = defineNotifications([
  {
    type: 'note.published',
    email: 'immediate', // the default the recipient may change: false | immediate | hourly | daily
    push: true, // web push, when WEB_PUSH_SUBJECT is set
    mandatory: false, // true: a channel on by default can't be switched off
    urgent: false, // true: push goes through quiet hours
    // fixed: ['email'], // channels not offered: the default always holds (security alerts)
    data: z.object({ noteId: z.uuid(), title: z.string() }), // the texts' placeholders
  },
]);

// notes.module.ts: imports: [NotificationsModule.forFeature(NOTE_NOTIFICATIONS)]
// notes/i18n/en.json: { "notifications": { "note": { "published": {
//   "label": "Note published", "title": "Note published",
//   "body": { "one": "\"{title}\" is now published.", "other": "{count} notes were published; the latest is \"{title}\"." } } } } }

// notes.service.ts, in the transaction of the change:
@Transactional()
async publish(note: Note) {
  await this.notifications.notify({
    type: 'note.published', to: note.ownerId /* or 'user:<id>', or a list (at most 500) */,
    data: { noteId: note.id, title: note.title },
    link: `/notes/${note.id}`, // a path of the web app
    key: `note.published:${note.id}`, // optional: a newer one with the key replaces the older, counted up
  });
}
```

`notify()` stores the notification and publishes `notification.stored` in the
caller's transaction (it throws outside one); a worker delivers it in the
tenant it was sent in. A type no module declared, a malformed name or a type
without `notifications.<type>.{label,title,body}` in the English catalog stops
the app at start. `collapse: true` makes every notification of the type
collapse on the type. The system principal is never notified.

The module's own types: iam/account's security alerts (`security.*`:
mandatory, urgent, email not offered since iam/account mails each one) and
an operator's break-glass grant to the tenant's administrators
(`security.break-glass-started`). A notification to an API client goes to
its webhook as `notification.created` (modules/webhooks).

## Delivery (notifications.delivery.ts)

The recipient as they are now (nothing for a deactivated user or one who left
the tenant), their preferences, the texts in their language, then: **email**
(only to a proved address, a mandatory type included: until then the stored
notification is all there is; queued under the notification's id with
`onceJob()` (core/queues), so a retry sends once, even after the first job left the queue; `hourly`/`daily`
flag the row for `NotificationDigestJob`, hourly at :05, daily at
NOTIFICATIONS_DIGEST_HOUR in the user's zone; the job lists nothing of a tenant whose `mail.delivery` is off or essential only, those rows are settled unsent); **push** (one job per
registered browser on the `push` queue, held until the user's quiet hours end
unless `urgent`; sent only while the browser is still the recipient's, not
once someone else registered it; a browser the push service says is gone is
forgotten; a token client's browser is not pushed to once all its refresh
tokens have expired; and a browser is forgotten when its sign-in ends: signed out, revoked from
another device, a password change, found expired or pruned once expired, its
tenant deactivated; rotations and a token client's step-up keep it. Every browser of a person
who signs out everywhere or resets their password goes too). A person keeps the 20 browsers seen last: registering
another forgets the rest. A browser's endpoint is a URL its owner names, so it takes
safeFetch's rules (core/http; 10 seconds for the whole exchange, 16 KiB of answer): `PUT /devices` refuses one that is not https,
has credentials or is a private, loopback or metadata IP (400), and the
sending refuses, at connect time, a host that resolves to one (the job fails
without retries);
**realtime** after the commit (`notification`, `notification.read`,
`notifications.read-all`, `notification.removed`, `notifications.unread-count`).
Mail honours MAIL_DELIVERY; a mandatory type counts as essential mail. Every
notification mail carries RFC 8058 `List-Unsubscribe` headers (https only)
except mandatory types.

## Watching records

`SubscriptionsService`: `subscribe` (in the create's transaction),
`notifyWatchers({ subject, recordId, row, type, data, except })` (only the
watchers who may still read `row`; any number, told in groups of 500), `watchers`,
`watching`, `forget(subject, ids)` (a purge), `erase(principal)`. Routes:
`PUT /subscriptions/{subject}/{recordId}` (needs read permission on a record
found by the subject's `@AccessRecordFinder`), `GET /subscriptions`,
`DELETE /subscriptions/{subject}/{recordId}`.

A notification about a record goes through
`RecordNotices.send(record, row, to, { type, data, key, link })`: only to those
of `to` who may read the record now, any number of them, each with the name
they may read as `data.title`: its title (its first text field), else its type,
with its number when it has one (`invoice INV-7`).

A record is watchable with `NotificationsModule.forRecord(RECORD)` in the feature's imports: `POST|DELETE /<path>/{id}/watch` (whoever may read it; a record they may not read is a 404), `?include=watching`, the creator watching from the start, and the watchers told (`record.changed`, daily mail by default) when someone else updates it; a record's repeated changes collapse into one notification, counted up. A bulk run's changes are one `record.bulk-changed` per run and watcher, counted up, whose link opens the record list filtered to what the run changed (`?bulkRun=<id>`). A purge forgets the watchers; a merge moves the duplicate's to the survivor.

## Variables (notifications.config.ts)

NOTIFICATIONS_RETENTION_DAYS, NOTIFICATIONS_MAX_AGE_DAYS,
NOTIFICATIONS_DIGEST_HOUR, NOTIFICATIONS_TIMEZONE, MAIL_UNSUBSCRIBE_MAILTO,
WEB_PUSH_SUBJECT (turns web push on), WEB_PUSH_PUBLIC_KEY /
WEB_PUSH_PRIVATE_KEY (else made once and kept in `core/secrets`),
WEB_PUSH_DEVICE_RETENTION_DAYS. Outside production `POST /notifications/test`
sends the caller a `notification.test` notification.

Add-on: `pnpm feature:add --addons notifications` ([adding-a-feature](../../../../../docs/adding-a-feature.md), `notifications.addon.js`): watching a record, and its watchers told of changes.

`pnpm ops notifications:settle <email> [--before <date>]` (`notifications.commands.ts`, [src/cli](../../cli/README.md)) drops a flooded person's undelivered backlog in every tenant (no push, mail or webhook for it; mandatory types stay), audited `ops.notifications-settled`.

Remove: `pnpm module:remove notifications` ([removing-a-module](../../../../../docs/removing-a-module.md)).
