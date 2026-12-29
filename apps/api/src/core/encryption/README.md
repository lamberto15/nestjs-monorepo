# Encryption

Encrypted columns for personal data the database should never hold in clear (tax numbers, national ids, bank details). An optional blind index finds rows by value.

## What it does

- **Encrypts with AES-256-GCM** under the deployment's keys, bound to the table, column and tenant. A value copied elsewhere does not open.
- **Looks rows up by value** with a blind index (HMAC-SHA-256).
- **Refuses to start** when a declared column's keys are missing, or when `BLIND_INDEX_KEYS` shares a key with `DATA_ENCRYPTION_KEYS`.
- **Refuses a key shorter than 32 characters.**
- **Keeps encrypted values out of the logs.** The column's property name, and its blind index's, is masked in every object or text. Not for a column with `withoutKeys`.

## Use it

Declare the column in the module that owns the table. Both columns are `text`, and the table needs an `id`:

```ts
import { normalizers } from '../../core/encryption/data-cipher.js';
import {
  blindIndexText,
  encrypted,
  encryptedText,
} from '../../core/encryption/encrypted-columns.js';

export const customers = tenantTable('customers', {
  id: uuidPk(),
  taxNumber: encryptedText('tax_number'),
  taxNumberIndex: blindIndexText('tax_number_index'),
});
encrypted(customers.taxNumber, {
  blindIndex: customers.taxNumberIndex,
  normalize: normalizers.exact, // or text, email, phone
});
```

List the column on one of the module's providers. The service finds it there, so there is no central list:

```ts
@EncryptedColumns([customers.taxNumber])
@Injectable()
export class CustomersService {
  constructor(private readonly encryption: EncryptionService) {}
}
```

`EncryptionModule` is global. Write and read with `EncryptionService`:

```ts
await db.insert(customers).values({ ...this.encryption.seal(customers.taxNumber, taxNumber) });
const [row] = await db.select().from(customers).where(this.encryption.lookup(customers.taxNumber, taxNumber));
const plain = this.encryption.decrypt(customers.taxNumber, row.taxNumber);
```

- `seal()` returns `{ taxNumber, taxNumberIndex }` for an insert or update.
- `lookup()` matches the blind index under every configured key.
- `decrypt()` throws `DecryptionError`, never with the value in it.
- A tenant table's values need the tenant: the current scope's, or the `tenantId` argument.
- `withoutEncrypted(value)` removes encrypted properties from a value at any depth.
- Keep an encrypted column out of a search vector.

A column that must not stop an app without keys from starting says what it then holds: `withoutKeys: 'empty'` (nothing) or `'clear'` (values in the clear, sealed by the first re-encryption under a key).

## Values a package stores

A package that stores values under the data keys in tables of its own (webhook endpoint secrets, workflow payloads) needs a provider marked `@SealedStore('<where they are>')` (`sealed-stores.ts`), in the module that hands it the keys.

- It counts the rows still on an old key and rewrites them, or says what takes them away.
- A key rotation knows only what is listed with `@SealedStore()` or `@EncryptedColumns()`.

## Settings

| Variable | Default | Does |
|----------|---------|------|
| `DATA_ENCRYPTION_KEYS` | none | Data keys, comma separated, newest first: the first encrypts, all decrypt. |
| `BLIND_INDEX_KEYS` | none | Blind index keys, the same way. |

- Make each key with `openssl rand -base64 32`.
- Both are secrets: `<NAME>_FILE` works ([core/config](../config/README.md)), and the logger masks them.
- They can stay empty only if every encrypted column says `withoutKeys`.

## Limits

- **Rotate in steps:** add the new key last, then move it first, and drop the old one in the end ([the steps](../../../../../docs/encryption-keys.md#changing-a-key)).
- [modules/encryption-admin](../../modules/encryption-admin/README.md) moves every column and store to the new key.
- **Remove an old key only once it says nothing is stale.**
- Re-encryption (`ReencryptionService.run(db)`) works 500 rows at a time and is safe to run again. A value that does not open is reported, never changed.
- `ReencryptionService.count(db)` says, by column, how many rows are on an old key (`stale`) and in the clear (`clear`), in one statement for all of them. Like `run()`, it sees the current tenant's rows only.

## How it works

A stored value is `v1.<key id>.<iv>.<ciphertext>.<tag>`. `v1` binds the table, column and tenant. The key id comes from the key, so the environment needs no ids.
