# Provider credentials

The credentials of outside services (SMS, mail, whatever a project adds), kept in the database and chosen per tenant, unit or record.

## What it does

- **Named credentials.** A tenant keeps several of one kind: "Main Twilio", "Client A's Twilio".
- **The nearest one is used:** the record's own choice, its unit's, the tenant's default, the platform's default, then the environment variables. With none saved, nothing changes.
- **A failing one is never replaced by the next.** That would bill someone else without a word. The work fails, and the credential shows why.
- **The first of a kind becomes the default,** used from the next message. A later one is used where someone chooses it.
- **Asked before it is saved:** the provider is asked whether it accepts the credential, when it has a cheap way to say so. **Test** asks again later.
- **Never shown again.** The secrets are encrypted, and only the last four characters of a long one are shown.
- **At once, everywhere.** A credential is read at each use, so a change needs no restart.
- **Account mail stays the platform's:** sign-in, password and invitation mail, whatever a tenant set.

SMS ([messaging](../messaging/README.md)) and mail ([core/mail](../../core/mail/README.md)) use it.

## Use it

Administrators do it under **Settings › Integrations**. The page has a section for each kind, connected or not, and says of each account whether it is connected, failing or not tried yet. **Connect** saves an account; from its card it is tested, made the default or used in a unit.

**The platform's own** are the credentials of the operators' tenant (`OPERATOR_TENANT`, or the only tenant with `TENANCY=single`). Its defaults serve every tenant that has none, account mail included, in place of the environment's.

### Add a provider

Three things in the module that talks to it. A kind, with the client your code wants:

```ts
import { credentialKind } from '../../modules/provider-credentials/credential-provider.js';

export interface Speech {
  speak(text: string): Promise<Buffer>;
}
export const SPEECH = credentialKind<Speech>('speech');
```

A provider of that kind. Its form on the page comes from `fields`:

```ts
import { CredentialProvider, CredentialRefusedError } from '../../modules/provider-credentials/credential-provider.js';

const fields = z.object({
  apiKey: z.string().min(20).meta({ title: 'API key' }),
  region: z.enum(['eu', 'us']).meta({ title: 'Region' }),
});

@CredentialProvider({ kind: SPEECH, key: 'acme', label: 'Acme Speech', fields, secrets: ['apiKey'] })
@Injectable()
export class AcmeSpeech {
  connect({ apiKey, region }: z.infer<typeof fields>): Speech {
    return new AcmeClient(apiKey, region);
  }

  // Leave it out when the provider has no cheap way to ask.
  async check({ apiKey }: z.infer<typeof fields>) {
    const response = await this.fetch('https://api.acme.example/v1/me', { headers: { authorization: `Bearer ${apiKey}` } });
    if (response.status === 401) throw new CredentialRefusedError('unknown key');
    if (!response.ok) throw new Error(`answered ${response.status}`);
  }
}
```

And its use:

```ts
// In your module: imports: [ProviderCredentialsModule], providers: [AcmeSpeech]
const account = await this.credentials.resolve(SPEECH, {
  credentialId: campaign.credentialId,
  unitId: campaign.unitId,
});
if (!account) throw new Error('No speech provider is set.');
const audio = await account.run((speech) => speech.speak(text));
// Keep account.id with what was made: it says which credential it went through.
```

- **`resolve()`** answers in the current tenant. Null means that none is set: use your environment variables.
- **`run()`** keeps the last use, and the last error, on the credential. Call it outside a transaction; it refuses otherwise.
- **`check()`** throws `CredentialRefusedError` for a no. Any other error means that the provider could not be asked. Neither saves anything. The page has a **Test** button for a provider with this method.
- **An address a tenant types** goes through `safeFetch()` or `safeAddress()` ([core/http](../../core/http/README.md)).
- **The kind's name on the page** is `credentialKinds.speech` in your module's `i18n/en.json`.

### Let a record choose

Add a column that references the table. A credential that a record chose can't be deleted:

```ts
import { providerCredentials } from '../../modules/provider-credentials/provider-credentials.tables.js';

credentialId: uuid('credential_id'),
// among the table's constraints:
tenantReference(
  'campaigns_credential_fk',
  [t.tenantId, t.credentialId],
  [providerCredentials.tenantId, providerCredentials.id],
  'no action',
),
```

Pass its value as `credentialId`: to `resolve()`, to `MessagingSender.text()`, or to `MailQueue.send()` as `{ account: { credentialId } }`. One of another kind is refused at its use.

## Routes

For people only: an API client or an agent has no access, nor does an administrator acting as someone. Every write but the test needs a recent sign-in.

| Route | Permission | Does |
| --- | --- | --- |
| `GET /v1/provider-credentials/providers` | `ProviderCredential.read` | The declared providers and their fields. |
| `GET /v1/provider-credentials` | `ProviderCredential.read` | The tenant's credentials: where each is used, its last use and last error. |
| `POST /v1/provider-credentials` | `ProviderCredential.update` | Saves one. 422 `credential_refused`, 502 `credential_check_failed`, 409 `credential_name_taken`. 10 a minute. |
| `POST /v1/provider-credentials/{id}/test` | `ProviderCredential.update` | Asks the provider again and keeps its answer in `lastError`. 422 `credential_not_checkable`, 502 `credential_check_failed`. 10 a minute. |
| `PATCH /v1/provider-credentials/{id}` | `ProviderCredential.update` | Renames it, or replaces its fields. All of them are asked again, so a changed server never gets an old password. 10 a minute. |
| `DELETE /v1/provider-credentials/{id}` | `ProviderCredential.update` | Deletes one that nothing uses. 409 `credential_in_use`. |
| `PUT /v1/provider-credentials/defaults/{kind}` | `ProviderCredential.update` | Sets the tenant's default, or a unit's with `unitId`. `credentialId: null` removes it. |

In the operators' tenant, a write other than the test also needs every permission (403 `administrator_required`): the platform's mail carries everyone's sign-in links.

Each write but the test is in the audit log, with the names of the fields and never their values.

## Limits

- **A credential sends for real,** also where `MAIL_TRANSPORT` is `file` or `SMS_PROVIDER` is `off`. `MAIL_DELIVERY=off` stops mail. In a copy of production's database, delete the credentials.
- **The provider can read what goes through it.** Whoever holds `ProviderCredential.update` chooses where the tenant's messages go.
- **A unit's choice covers that unit,** not its sub-units.
- **SMTP** goes to a public server, on port 25, 465, 587 or 2525, and always encrypted. A relay on your own network stays in `SMTP_URL`.
- **SES is asked with a real mail,** at each save and each test: one to AWS's [mailbox simulator](https://docs.aws.amazon.com/ses/latest/dg/send-an-email-from-console.html), billed like any other. It answers for the From address too.
- **A test asks about the key only.** With the other providers, a From address they do not allow shows at the first mail.
- **Replies and bounces** count from the platform's accounts only. A tenant holds its own secret, so it could sign a STOP for any number, and that counts in every tenant.
- **Digests** go through the platform's mail: one job writes them for every tenant.
- **Caps and suppression lists apply** whichever credential is used.
- **These stay in the environment:** the database, Redis, encryption keys, social sign-in, captcha, mobile push and the AI model.

## How it works

`provider_credentials` holds the credentials; `provider_credential_defaults` holds one choice per kind, for a tenant or a unit. The secrets are one encrypted text that also holds the row's id, so a copy of it in another row does not open. The encryption's own key rotation covers it.

Mail asks for the account when it sends, not when it is queued: a retry uses a key that was corrected since. The log line of a mail and the result of an SMS job name the credential.

An export of the tenant leaves the secrets out. A [move to another server](../../../../../docs/moving-a-tenant.md) takes them along.

## Remove it

[Messaging](../messaging/README.md) uses it, so remove that first. Then `pnpm module:remove provider-credentials` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Everything goes through the environment variables again.
