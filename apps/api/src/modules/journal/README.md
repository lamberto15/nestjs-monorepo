# Journal

What happened to a record outside the app: calls, messages, statuses, newest first. An entry is written once and never changed, and the table is made for a billion of them.

## What it does

- **Entries come from people or your code.** A record's other histories differ:
  - [revisions](../revisions/README.md): what changed in its fields.
  - [comments](../comments/README.md): what people say about it.
  - [audit log](../../iam/audit/README.md): who did what in the app.
- **Reading takes read access.** Whoever may read the record reads its journal. Anyone else gets the 404 of a missing record.
- **Adding takes update access.** Whoever may change the record adds to it, else 403.
- **No entry is edited or removed** through the API. Correct one with another. The app's database role may not update an entry's content.
- **Nothing else is written** for an entry: no audit entry, no event, no realtime push. The web panel shows others' entries when it loads again.
- **Entries follow the record.** A merge moves them to the survivor. Deleting the record for good deletes them.
- **Old entries can be deleted** with `JOURNAL_KEEP_MONTHS`. By default they are kept for good.

## Use it

```bash
pnpm feature:add invoices --addons journal
```

By hand, this import is the only switch:

```ts
import { JournalModule } from '../../modules/journal/journal.module.js';

// In the feature module's imports:
JournalModule.forRecord(INVOICE);
```

`GET /v1/lists/{subject}` then reports `capabilities.journal`. Add an entry:

```bash
curl -X POST http://localhost:3000/v1/invoices/$ID/journal \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{ "kind": "call", "text": "No answer", "data": { "seconds": 42 } }'
```

### From your own code

A phone system or a queue brings many at once. The feature module that calls `forRecord()` can inject `JournalService`. `append()` writes entries of any records in one insert, in the current tenant.

```ts
import { systemPrincipal } from '../../iam/auth/principal.js';
import { JournalService } from '../../modules/journal/journal.service.js';

await this.journal.append(systemPrincipal({ key: 'phone', label: 'Phone system' }), [
  { subject: 'Invoice', recordId, kind: 'call', at: call.endedAt, data: { seconds: call.seconds } },
]);
```

It checks the entries' form, not the records or the permissions: look the records up first.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/<records>/{id}/journal` | Read the record | Newest first, cursor pages. `?sort=at` (oldest first), `?kind=call`, `?author=user:<id>`, `?at.gte=`, `?at.lt=`. 404. |
| `POST /v1/<records>/{id}/journal` | Change the record | `{ kind, text?, data?, at? }`. 201 with the entry. 403, 404. A client that retries sends an `Idempotency-Key`. |

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `JOURNAL_KEEP_MONTHS` | none (kept for good) | Full months to keep, besides the current one. |

## Limits

- `kind` is your own word: lowercase letters, digits, `.`, `_` and `-`, up to 50.
- `text` takes 4,000 characters. `data` takes 8,000 characters of JSON, shown and never searched.
- `at` is when it happened: now when left out. It is from 2000 on and not in the future (5 minutes of clock difference pass).
- `append()` takes about 5,000 entries at once.
- **No list, count or search over every record's entries.** Today's calls by person took 8 s with 35 million entries a month.
  - Count them as you write them, in your own table with a row per person per day.
  - Reports over the whole journal belong in a store of their own, fed by replication.
- An entry is not in a person's data export. Don't write in it what must go with a person.
- An entry keeps its author's key. Once the account is deleted, it names nobody.

## Retention

With `JOURNAL_KEEP_MONTHS=12`, entries older than this month and the twelve before it are deleted. This runs every night at 03:05 UTC, in every tenant.

- A month goes at once, its disk space too.
- Entries of records under a [legal hold](../../iam/holds/README.md) stay.
- A month where holds keep more than 10,000 entries goes row by row. That takes far longer and frees no disk space.

## A billion entries

- **A month is a table of its own** ([tables split by month](../../core/database/README.md#tables-split-by-month)). The newest month's index stays in memory. A page reads the last three months first, then the others if needed.
- **One index**, the key: a record's entries in the order they happened. An entry with it takes 230 to 280 bytes, so up to 280 GB for a billion.
- **Measured** with a billion entries on 6 shared cores and 16 GB ([how much it takes](../../../../../docs/sizing.md)):
  - A record's newest page in 8 ms from a disk that had not read it before.
  - 7,000 new entries a second one at a time, 77,000 in batches of 500 with `append()`.
  - A month of 87 million emptied in 1.2 s while people worked.

### Bringing in old history

Entries from before the first migrate's month go to one table, `partitions.journal_entries_rest`. The next `node dist/migrate` gives each month its own; a million take about seven seconds.

Before you import years of history, make their months first, with `psql` as the tables' owner:

```sql
SET timezone = 'UTC';
SELECT format('CREATE TABLE partitions.journal_entries_%s PARTITION OF journal_entries FOR VALUES FROM (%L) TO (%L)',
              to_char(month, 'YYYY_MM'), month, month + interval '1 month')
FROM generate_series('2024-01-01'::timestamptz, now() - interval '1 month', '1 month') AS month \gexec
```

## Remove it

`pnpm module:remove journal` is a dry run; `--apply` does it. Nothing has to go first. The `journal_entries` table is kept unless you pass `--drop-tables`. See [removing a module](../../../../../docs/removing-a-module.md).
