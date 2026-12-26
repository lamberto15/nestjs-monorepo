# Backup and restore

What to back up, how, and how to bring it back. The template doesn't make backups: your host or you do.

## What to back up

1. **The database.**
2. **The files:** the bucket, or `/app/.data`.
3. **`DATA_ENCRYPTION_KEYS` and `BLIND_INDEX_KEYS`,** kept apart from the database. Without them the encrypted values are lost.

Redis needs no backup, but it must keep its data on disk: queued jobs live there until they run.

## Back up the database

A provider's snapshots work. So does `pg_dump`, but not as the app's roles: row-level security or missing rights stop them. Make a role for it once, as a superuser:

```sql
CREATE ROLE backup LOGIN BYPASSRLS PASSWORD '…';
GRANT pg_read_all_data TO backup;
```

```bash
pg_dump -Fc -f app.dump 'postgres://backup:…@db:5432/app'
```

## Restore

Stop the API and the workers first.

1. **Make the roles** of your three URLs, with the same names and passwords. A dump holds none:

   | Role | Made with |
   | --- | --- |
   | the owner | `LOGIN CREATEROLE` |
   | the app's | `LOGIN` |
   | maintenance | `LOGIN BYPASSRLS` |

   Then, as the owner, `CREATE ROLE <owner>_search`. Also make the role of any [outside reader](../apps/api/src/core/database/README.md#outside-readers).
2. **Make the database:** `CREATE DATABASE app OWNER <owner>`.
3. **Restore it,** as a superuser:

   ```bash
   pg_restore -d 'postgres://<superuser>…/app' app.dump
   ```

4. **Migrate:** `node dist/migrate`.
5. **Start the app** with the key lists the backup was made under.

Check it: sign in, open a record, download a file.

Try this once before you need it. A backup that was never restored is a guess.
