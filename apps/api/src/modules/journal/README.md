# modules/journal

What happened to a record: calls, messages, statuses, newest first. An entry
is written once and never changed, and the table is made for a billion of
them. An add-on of [modules/records](../records/README.md):
`JournalModule.forRecord(NOTE)` in the feature module's imports is the only
switch.

```ts
@Module({ imports: [RecordsModule.forFeature(NOTE, …), JournalModule.forRecord(NOTE)] })
```

A record may have several histories, each with its own use:
[revisions](../revisions/README.md) are what changed in its fields,
[comments](../comments/README.md) what people say about it, the
[audit log](../../iam/audit/README.md) who did what in the app. The journal is
what happened outside the app, told by people or by your own code.

## Routes (under the record's path)

| Route                                       | Does                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `GET /v1/<path>/{id}/journal`               | newest first, cursor pages; `?sort=at` (oldest first), `?kind=call`, `?author=user:<id>`, `?at.gte=`, `?at.lt=` |
| `POST …/journal { kind, text?, data?, at? }` | 201 with the entry                                                                                            |

- `kind` is your own word (`call`, `sms`, `status`): lowercase letters, digits,
  `.`, `_` and `-`, up to 50. `text` takes 4,000 characters, `data` 8,000 of
  JSON.
- `at` is when it happened: now when left out, the past for one written down
  later or brought in, never the future.
- Whoever may read the record reads its journal (anyone else gets the 404 of a
  missing record); whoever may change the record adds to it, else a 403.
- No entry is edited or removed, and the app's database role may not either:
  correct one with another. A client that retries sends an `Idempotency-Key`.

## From your own code

A phone system or a queue brings many at once: `JournalService.append()`
writes them in one insert, of any records, in the current tenant.

```ts
await this.journal.append(systemPrincipal({ key: 'phone', label: 'Phone system' }), [
  { subject: 'Account', recordId, kind: 'call', at: call.endedAt, data: { seconds: call.seconds } },
]);
```

It checks the entries' form, not the records: look them up first. The feature
module that has `JournalModule.forRecord()` can inject it.

## A billion entries

- **A month is a table of its own** ([core/database](../../core/database/README.md#tables-split-by-month)):
  the newest month's index stays in memory however long the history. A page
  reads the last three months first, and the others when those don't fill it.
- **One index**, the key: a record's entries in the order they happened. An
  entry with it takes 230 to 280 bytes: up to 280 GB for a billion.
- **Nothing else is written**: no audit entry, no event, no realtime push. The
  web panel shows what others added when it loads again.
- **No list, count or search over every record's entries.** It would read them
  all, or need an index that every entry pays for: today's calls by person took
  8 s in a company with 35 million entries a month. Count them as you write
  them, in a table of your own with a row a person a day. Reports over the
  whole journal belong in a store of their own, fed by replication.

Measured with a billion entries on 6 shared cores and 16 GB of memory
([deployment](../../../../../docs/deployment.md#how-much-it-takes)): a record's
newest page in 8 ms from a disk that had not read it before, 7,000 new entries a
second one at a time and 77,000 in batches of 500 with `append()`, and a month
of 87 million emptied in 1.2 s while people worked.

Entries from before the first migrate's month go to one table,
`partitions.journal_entries_rest`, until the next `node dist/migrate`, which
gives each month its own: a million take about seven seconds. Before you bring
in years of history, make their months first, with `psql` as the tables' owner:

```sql
SET timezone = 'UTC';
SELECT format('CREATE TABLE partitions.journal_entries_%s PARTITION OF journal_entries FOR VALUES FROM (%L) TO (%L)',
              to_char(month, 'YYYY_MM'), month, month + interval '1 month')
FROM generate_series('2024-01-01'::timestamptz, now() - interval '1 month', '1 month') AS month \gexec
```

## How long it is kept

For good, unless `JOURNAL_KEEP_MONTHS` says otherwise: with 12, every night at
03:05 UTC the entries older than this month and the twelve before it go, in
every tenant. A month goes at once, its disk space too, but for the entries of
records under a legal hold ([iam/holds](../../iam/holds/README.md)). One of
which holds keep more than 10,000 entries goes row by row instead, which takes
far longer and gives no disk space back.

A record deleted for good takes its journal with it; a merged one's entries
move to the survivor. An entry keeps its author's key, as the audit log does:
once the account is deleted it names nobody. The journal is the record's
history, so it is not in a person's data export: don't write in it what must
go with a person.

Table `journal_entries` (`journal.tables.ts`), variable JOURNAL_KEEP_MONTHS
(`journal.config.ts`). `capabilities.journal` in `GET /v1/lists/{subject}`.

Tests: `journal.e2e-spec.ts` on the test items.

Add-on: `pnpm feature:add --addons journal` ([adding-a-feature](../../../../../docs/adding-a-feature.md), `journal.addon.js`): what happened to a record, split by month.

Remove: `pnpm module:remove journal` ([removing-a-module](../../../../../docs/removing-a-module.md)).
