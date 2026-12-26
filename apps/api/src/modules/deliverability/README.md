# Deliverability

Keeps the mail the app sends out of the spam folder. Mail providers report bounces and complaints, and the app stops mailing the addresses on its suppression list.

## What it does

- **Takes reports** from Amazon SES (through SNS), Postmark, Resend and SendGrid.
- **Keeps a suppression list** for the whole deployment, all tenants together. The mail worker asks it before every send.
- **Hard bounce, complaint and manual entries** stay until removed.
- **Soft bounces** suppress after `MAIL_SOFT_BOUNCE_THRESHOLD` in a row, then expire. A delivery resets the count.
- **Essential mail** (`@EssentialMail()`) still reaches a complaint or soft-bounce address. It never reaches a hard bounce or a manual entry.
- **An entry never gets looser.** A hard bounce replaces any other reason. A complaint replaces only a soft bounce.
- **Restricts mail per tenant** through the `mail.delivery` setting and the `mail.perDay` quota.

## Use it

Point your provider at `POST /v1/webhooks/mail/{ses|postmark|resend|sendgrid}` and set its variable below. Until then the route answers 403. Set up SES, SNS, SPF, DKIM and DMARC by following your provider's guide.

- **SES:** verified by SNS's RSA signature. The certificate is fetched only from an SNS host, and the topic must be listed. A subscription confirmation from an allowed topic is confirmed for you. A bounce or complaint counts only for an address the message was sent to.
- **Postmark:** does not sign. Send the shared secret as the Basic Auth password or in `X-Postmark-Webhook-Secret`.
- **Resend:** verified by its Svix signature.
- **SendGrid:** verified by ECDSA signature. A `bounce` of type `blocked` is a soft bounce. A batch may be up to 1 MB.

To add a mail to the list yourself:

```http
POST /v1/mail/suppressions
{ "address": "ada@example.com", "note": "Asked us to stop." }
```

**To lift a wrong entry**, find it (`?address=`, or `?source=sendgrid&reason=hard_bounce`; `lastDetail` holds the provider's words) and delete it. A hard bounce is never lifted by itself.

**Delivery rules** are settings. A tenant has its own of the first two ([settings](../settings/README.md), [quotas](../quotas/README.md)):

- `mail.delivery`: `all`, `essential` or `off`. Operators can enforce it for all tenants at `PUT /v1/settings/mail.delivery/platform`. `MAIL_DELIVERY` stays the ceiling.
- `mail.perDay`: mails queued per tenant and UTC day.
- `mail.essentialOnlyPercent` (default 90): past this share of the quota, only essential mail is queued. Essential mail is counted and never withheld.

## Routes

The list routes are for the operators' tenant only, on top of the permission. Impersonation is refused.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/mail/suppressions` | operator, `MailSuppression` `read` | Lists entries, newest first. Filter by `address`, `reason`, `source`, `suppressedAt`. `suppressedAt.isNull=true` shows addresses only being watched. |
| `GET /v1/mail/suppressions/{id}` | operator, `read` | Shows one. |
| `POST /v1/mail/suppressions` | operator, `create` | Adds a manual entry. 409 `suppression_exists`, also for an address only watched for soft bounces. Takes `Idempotency-Key`. Audited. |
| `DELETE /v1/mail/suppressions/{id}` | operator, `delete` | Sends mail to the address again. Audited. |
| `POST /v1/webhooks/mail/{provider}` | signed request | Takes a provider's report. 300 a minute. |

The report route refuses with these codes:

- 400: `sns_malformed`, `postmark_malformed`, `resend_malformed`, `sendgrid_malformed`, `sns_stale`, `resend_stale`, `sendgrid_stale`.
- 401: `sns_signature_invalid`, `sns_certificate_refused`, `sns_subscribe_url_refused`, `postmark_secret_invalid`, `resend_signature_missing`, `resend_signature_invalid`, `sendgrid_signature_missing`, `sendgrid_signature_invalid`.
- 403: `sns_topic_not_allowed`, `postmark_not_configured`, `resend_not_configured`, `sendgrid_not_configured`.
- 503: `sns_certificate_unavailable`. The provider retries.

`sns_signature_version_refused` is returned for a SHA1 signature when `SES_SNS_REQUIRE_SIGNATURE_V2` is on. An unknown provider is a 404.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `SES_SNS_TOPIC_ARNS` | none; SES is refused | Comma-separated SNS topic ARNs to accept. |
| `SES_SNS_REQUIRE_SIGNATURE_V2` | `off` | Refuses SHA1-signed SNS messages. Set the topic's attribute to 2 first. |
| `POSTMARK_WEBHOOK_SECRET` | none; refused | The shared secret. `_FILE` form also works. |
| `RESEND_WEBHOOK_SECRET` | none; refused | The `whsec_…` signing secret. `_FILE` form also works. |
| `SENDGRID_WEBHOOK_PUBLIC_KEY` | none; refused | The verification key (base64 SPKI). |
| `MAIL_SOFT_BOUNCE_THRESHOLD` | `3` | Soft bounces before suppression. |
| `MAIL_SOFT_BOUNCE_WINDOW_HOURS` | `24` | A bounce counts if the previous one is this recent. |
| `MAIL_SOFT_BOUNCE_SUPPRESSION_HOURS` | `72` | How long a soft-bounce suppression lasts. |
| `MAIL_EVENTS_RETENTION_DAYS` | `90` | Deletes older events nightly at 03:40 UTC. |

## Limits

- The list itself is never cleaned up. An entry stays until removed. An expired soft bounce stops counting the next time its address is written to.
- Each event is recorded once, so a redelivered report changes nothing.
- A person's own address entry and events are in their data export and are deleted with their account.
- Metrics: `mail_events{provider,type}` and `mail_suppressions{reason}`.

## How it works

The report request only verifies and queues (`mail-events`). A worker records each event and updates the list as `system:mail-intake`, which the audit log names. A new provider is one more intake class in `intake/`, added to `MailEventsService`. `SuppressionsService` is marked `@MailSuppressionList()`, so the mail worker finds it; without the module it mails everyone.

JSON bodies are read from the raw bytes (`rawBody: true`). SNS posts `text/plain`, read from the stream.

## Remove it

`pnpm module:remove deliverability` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). No other module needs to go first. The web app's mail suppressions page goes with it.
