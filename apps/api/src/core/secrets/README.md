# Secrets

Secrets the app makes for itself and every instance must share, such as signing keys. They live in the database, in `app_secrets`, one row per name.

## What it does

- **Makes a secret on first use.** Instances that start together agree: the first one stored wins.
- **Encrypts the value** when `DATA_ENCRYPTION_KEYS` is set ([core/encryption](../encryption/README.md)). A value in plaintext or under an older key is rewritten when read, and by the re-encryption after a rotation.
- **A secret set in the environment always wins** over this table.

The app uses it for these, when you set none:

- The access tokens' signing key (`JWT_SECRET`).
- `IDEMPOTENCY_KEYS`, `CURSOR_KEYS`, `STORAGE_SIGNING_KEYS` and the web push keys.
- The unsubscribe, deletion-cancel and passkey-decoy keys, and the personal data subject key.

## Use it

`SecretsModule` is global. Inject `Secrets`:

```ts
import { randomBytes } from 'node:crypto';
import { Secrets } from '../../core/secrets/secrets.service.js';

const key = await this.secrets.loadOrCreate('invoice-link-key', () =>
  randomBytes(32).toString('base64url'),
);
```

- `loadOrCreate()` reads the database each time.
- `once()` loads once per process, for a secret needed on each use. A failed load is tried again.
