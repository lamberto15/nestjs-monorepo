# Encryption keys

Which keys the app needs, where to keep them, and how to change one without downtime.

## The two lists

| Variable | For |
| --- | --- |
| `DATA_ENCRYPTION_KEYS` | encrypting values in the database: sign-on credentials, webhook secrets, the columns you mark |
| `BLIND_INDEX_KEYS` | finding an encrypted value without decrypting every row |

Each is a comma-separated list. **The first key encrypts. Every key in the list opens.** Make one with:

```bash
openssl rand -base64 32
```

- Every instance of the API and the workers has the same lists.
- Keep them in your secret store, never in the image or the repository.
- Keep them apart from the database's backups. **Without them, a restored database's encrypted values can't be read.**

The app makes its other keys itself (access tokens, cursors, signed links) and shares them through the database. Set `JWT_SECRET` or `CURSOR_KEYS` only if you want to own them ([core/secrets](../apps/api/src/core/secrets/README.md)).

## Changing a key

While a deploy rolls, old and new instances run side by side. So a key must be known everywhere before it is used. For each list:

1. **Add it last:** `old,new`. Deploy the API and the workers. Nothing uses it yet.
2. **Put it first:** `new,old`. Deploy again. New values use the new key.
3. **Move the rows.** It happens within the hour, or at once:

   ```bash
   node dist/cli keys:reencrypt
   ```

4. **Remove the old one,** once this says it may leave:

   ```bash
   node dist/cli keys:status
   ```

**Don't skip step 1.** With a new key put first at once, the running instances can't read what the new ones write. Only a deployment that stops everything before it starts the new release may.

**What keeps an old key needed:** finished workflows, until they are deleted (`WORKFLOWS_RETENTION_DAYS`, 14 days), and every backup made under it. Keep a retired key as long as those backups.

`pnpm run setup --rotate` is for development: it does steps 1 and 2 in one go.

## Next

- Encrypting a column of your own: [core/encryption](../apps/api/src/core/encryption/README.md).
- What a key change moves, and what it doesn't: [modules/encryption-admin](../apps/api/src/modules/encryption-admin/README.md).
