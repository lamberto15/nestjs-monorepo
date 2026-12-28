# Mail

Sends mail through a queue. The request renders the mail, and a worker sends it, retrying for hours.

## What it does

- **Queued:** `send()` renders the template and returns. A worker sends it.
- **Retries:** 10 attempts with exponential backoff from 30 s, about four hours. A permanent refusal fails at once.
- **Data in Redis:** a job holds the rendered mail, one-time links included. It is removed once sent, and a failed one after a day, when a later one fails.
- **Layout:** the HTML body of a template is wrapped in `core/mail/templates/layout.html`.
- **Languages:** `<name>.<locale>.html` is used for the mail's `locale`.
- **Delivery modes:** `all`, `essential` or `off`. A withheld mail is logged and not queued.
- **Metrics:** `mail_sent`, `mail_withheld{reason}` (`policy`, `budget`) and `mail_suppressed{reason}`.

## Use it

Add a mail class and its template to your module. There is nothing to register.

```ts
import { Injectable } from '@nestjs/common';
import { I18nService } from '@nestjs/i18n';
import type { Mailable, MailRenderContext } from '@nestjs/mail';

@Injectable()
export class InvoiceMail implements Mailable<{ link: string }> {
  constructor(private readonly i18n: I18nService) {}

  render({ link }: { link: string }, { locale }: MailRenderContext) {
    return {
      subject: this.i18n.translate('invoices.mail.subject', { locale }),
      template: 'invoices-invoice',
      context: { link },
    };
  }
}
```

The template is `templates/invoices-invoice.html`:

```html
<a href="{{ link }}">Open the invoice</a>
```

Import `MailModule` (`core/mail/mail.module.js`), add `InvoiceMail` to your providers, and send:

```ts
await this.mailQueue.send(
  InvoiceMail,
  { to, data: { link }, locale },
  { jobId: `invoice:${invoiceId}` },
);
```

- **`jobId`:** give one when the call may repeat, so the mail goes once.
- **`account`:** `{ credentialId, unitId }`, the mail account a record or its unit chose. Without it, the tenant's default is used, then the platform's.
- **`@EssentialMail()`** (`core/mail/mail.essential.js`) on the class: still sent with `MAIL_DELIVERY=essential`. Use it for sign-in links and notices people must get. `send()` also takes `{ essential: true }`. It always goes through the platform's mail account.
- **`@PlatformMail()`** (`core/mail/mail-account.js`) on the class: always goes through the platform's mail account, but is not essential. Use it for a link that proves who someone is, such as an invitation.

## Templates

- Keep them in a `templates/` folder anywhere in your module: `.html`, optional `.txt`, partials in `templates/partials/`.
- Template names are global. Two folders with the same name stop the start, so prefix the name with your module.
- Put texts in your module's `i18n` catalog, not in the template.
- Pass a subject or recipient name that someone typed through `oneLine()` (`core/mail/mail.queue.js`). A line break there fails the mail.
- A new template file needs a restart. Edits show at once in development.

## Extension points

Mark a provider with one of these decorators, and mail asks it. The shipped modules do:

| Decorator | Decides | Provided by |
| --- | --- | --- |
| `@MailDeliveryPolicy()` | `mode()`, never looser than `MAIL_DELIVERY`, and `consume({ essential })`, the tenant's daily budget | [deliverability](../../modules/deliverability/README.md) |
| `@MailSuppressionList()` | Which recipients the worker skips | [deliverability](../../modules/deliverability/README.md) |
| `@MailAccounts()` | The mail account a tenant's mail goes through, in place of `MAIL_TRANSPORT` | [provider-credentials](../../modules/provider-credentials/README.md) |
| `@MailBrand()` | The tenant's `{ name, color, logoUrl }`, available as `{{ brand.* }}` | [branding](../../modules/branding/README.md) |

- A brand name also becomes the sender's name, unless `send()` is given a `from`.
- If the policy cannot be read, `MAIL_DELIVERY` alone applies.
- If the brand cannot be read, the mail goes unbranded.
- If the account cannot be read or fails, the mail is retried through it, never through another.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `MAIL_TRANSPORT` | `file` | `file` (.eml files), `log`, `smtp`, `resend`, `postmark`, `sendgrid`, `ses` or `memory` (tests). |
| `MAIL_DELIVERY` | `all` | `all`, `essential` or `off`. |
| `MAIL_TEMPLATE_ROOTS` | none | Extra folders searched for `templates/`, comma-separated. |
| `MAIL_FROM` | `My API <no-reply@example.com>` | The sender of every mail. |
| `MAIL_DIRECTORY` | `.data/mail` | Where the `file` transport writes. |
| `SMTP_URL` | none | `smtp://…` or `smtps://…`, required for `smtp`. `_FILE` works. |
| `MAIL_API_KEY` | none | Required for `resend`, `postmark` and `sendgrid`. `_FILE` works. |
| `SES_ENDPOINT` | AWS | SES endpoint, for a local emulator. |
| `AWS_REGION` | none | Region for `ses`. |
| `AWS_ACCESS_KEY_ID` | AWS SDK lookup | Key for `ses`. |
| `AWS_SECRET_ACCESS_KEY` | none | Its secret. `_FILE` works. |
| `AWS_SESSION_TOKEN` | none | Session token. `_FILE` works. |

## Limits

- Queued mail carries no attachments. Store the file and link to it.
- A missing `SMTP_URL` or `MAIL_API_KEY` for the chosen transport stops the start.
