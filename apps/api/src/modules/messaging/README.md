# Messaging

SMS and mobile push through providers (Twilio, APNs, FCM). Web push to browsers is in [notifications](../notifications/README.md).

## What it does

- **People register their mobile devices** and one SMS number, which they confirm with a code.
- **Sends are queued.** A worker sends them, and retries transient failures.
- **SMS is capped** against toll fraud: by country prefix, per day and by monthly budget.
- **STOP and START** replies opt a number out and back in.
- **Off until configured.** Without a provider, nothing leaves.

## Use it

Set `SMS_PROVIDER` or `PUSH_PROVIDER` and the provider's credentials. A provider with a missing credential stops the app at start. For SMS, also set `SMS_ALLOWED_PREFIXES`, or nothing is sent.

A tenant, a unit or a record can have a Twilio account of its own, and the platform one that is not in the environment: [provider credentials](../provider-credentials/README.md). The nearest is used, and one that fails is not replaced by the next. Verification codes go through the platform's account; a tenant's own is used only where the platform has none.

Point Twilio's inbound message webhook at `POST /v1/webhooks/sms/twilio`.

Your app registers a device each time it opens:

```http
PUT /v1/messaging/devices
{ "platform": "android", "name": "Pixel 9", "token": "…" }
```

To text or push a person, call the exported `MessagingSender`. No shipped module calls it, so notifications are not sent by SMS or mobile push:

```ts
import { MessagingModule } from '../../modules/messaging/messaging.module.js';
import { MessagingSender } from '../../modules/messaging/messaging.sender.js';

// In your module: imports: [MessagingModule]
await this.messaging.text({
  tenantId,
  userId,
  messageId: invoice.id, // queued once per message
  title: 'Invoice due',
  body: 'Invoice 42 is due tomorrow.',
});
```

`text()` also takes `credentialId` and `unitId`, the account a record or its unit chose. `pushToDevices()` takes the same first fields and a `link` (or `null`). Both only queue, so call them outside a transaction. `text()` returns `false` when there is no SMS provider or the person has no verified number that can be texted.

## Routes

The device and phone routes are about the caller's own. They are for people: an API client, or an administrator acting as someone, gets a 403.

| Route | Who | Does |
| --- | --- | --- |
| `PUT /v1/messaging/devices` | signed in | Registers or refreshes a device. A token another person registered moves to you. |
| `GET /v1/messaging/devices` | signed in | Lists your devices. |
| `DELETE /v1/messaging/devices/{id}` | signed in | Deletes a device. 404 if not yours. |
| `GET /v1/messaging/phone` | signed in | Shows your number, masked, and whether it is verified or opted out. |
| `PUT /v1/messaging/phone` | signed in | Sets your number and texts a code. 400 `phone_invalid`, `phone_country_not_allowed`; 429 `sms_ip_limit`. 5 per 10 minutes. |
| `POST /v1/messaging/phone/verify` | signed in | Confirms the code. 400 `code_invalid`, also with no number. 10 per 10 minutes. |
| `DELETE /v1/messaging/phone` | signed in | Removes your number. |
| `POST /v1/webhooks/sms/{provider}` | signed by the provider | Takes STOP and START. 401 `sms_signature_invalid`, 400 `sms_malformed`, 404 if the platform has no account at that provider. 300 a minute. |

The setting `messaging.sms` (on by default) is the kill switch. A tenant administrator can switch SMS off for their tenant; operators can force it off for all (`PUT /v1/settings/messaging.sms/platform`).

Registering a device and setting a number are not offered to agents.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `SMS_PROVIDER` | `off` | `off`, `twilio` or `memory` (tests). |
| `TWILIO_ACCOUNT_SID` | none | Twilio account. |
| `TWILIO_AUTH_TOKEN` | none | Twilio secret. `_FILE` form also works. |
| `TWILIO_FROM` | none | Sending number (E.164) or Messaging Service SID. |
| `TWILIO_WEBHOOK_URL` | `APP_URL` + the route | The URL Twilio signs, if a proxy rewrites it. |
| `TWILIO_API_URL` | `https://api.twilio.com` | Twilio's API. |
| `PUSH_PROVIDER` | none; push is off | `apns`, `fcm`, `memory` or `off`, comma-separated. |
| `APNS_KEY_ID` | none | Id of the `.p8` key. |
| `APNS_PRIVATE_KEY` | none | The key (PEM, `\n` for newlines). `_FILE` form also works. |
| `APNS_TEAM_ID` | none | Apple team id. |
| `APNS_BUNDLE_ID` | none | Your app's bundle id. |
| `APNS_API_URL` | `https://api.push.apple.com` | Use the sandbox host for development builds. |
| `FCM_PROJECT_ID` | none | Firebase project. |
| `FCM_CLIENT_EMAIL` | none | Service account email. |
| `FCM_PRIVATE_KEY` | none | Service account key. `_FILE` form also works. |
| `FCM_API_URL` | `https://fcm.googleapis.com` | FCM's API. |
| `FCM_TOKEN_URL` | `https://oauth2.googleapis.com/token` | Google's token endpoint. |
| `SMS_ALLOWED_PREFIXES` | none; no SMS is sent | Country prefixes SMS may go to, such as `+1,+44`. |
| `SMS_DAILY_LIMIT_PER_TENANT` | `200` | SMS per tenant and day. |
| `SMS_DAILY_LIMIT_PER_PREFIX` | `100` | Per prefix, tenant and day. |
| `SMS_DAILY_LIMIT_PER_USER` | `10` | Per user and day, codes included. |
| `SMS_DAILY_LIMIT_PER_IP` | `20` | Codes per client IP, tenant and day. |
| `SMS_MONTHLY_BUDGET_MINOR` | `0` | Spend cap per tenant and month, in minor units; 0 is none. |
| `SMS_PRICES` | none | Price per segment by prefix: `+1=79,+44=120`. |
| `SMS_PRICE_DEFAULT_MINOR` | `0` | Price for other prefixes. |
| `SMS_MAX_LENGTH` | `320` | Longer texts are cut. |
| `PUSH_MAX_PAYLOAD_BYTES` | `3500` | Longer push bodies are cut. |
| `MESSAGING_DEVICE_RETENTION_DAYS` | `270` | Removes devices unseen this long. |

## Limits

- The budget counts only priced SMS. With no price set, it never stops anything.
- A refused SMS is dropped, not retried. It is logged as an error and counted in `sms_blocked{reason}`: alert on that rising.
- The caps, the budget and the opt-outs count whichever account sends.
- Replies to a tenant's own Twilio account are not taken. Twilio itself stops texting a number that answered STOP to it; the job then says `opted_out`.
- Spend passing 80 % of the budget logs one error a month.
- A code lasts 10 minutes and is void after five wrong guesses.
- Days and months are UTC.
- A device is removed when its owner removes it, signs out everywhere, resets or changes their password, switches two-factor, or asks for account deletion. So is one the provider reports dead or unseen too long. Ending one session keeps it.
- The export holds devices (without tokens) and the number. Deleting the account deletes both.

## How it works

Tokens and numbers are encrypted, with a blind index for lookup; one token is one row. The worker (`messaging` queue) checks the kill switch, then that the number is still verified and not opted out, then the caps. Twilio's error 21610 records an opt-out when the platform's account says it. The job's result has the `credentialId` it went through. STOP and START apply to every user with that number.

Metrics: `sms_sent`, `sms_spend_minor`, `sms_blocked`. A nightly job (03:45 UTC) removes stale devices and old counters.

## Remove it

`pnpm module:remove messaging` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). In the web app, the SMS number and the mobile devices go with it; the browsers' web push stays.
