# Sequences

Human-readable numbers such as `INV-2026-00042`, gapless per tenant. They sit beside the UUID the API keys records by.

## What it does

- **A number is taken in the create's transaction.** A rollback leaves no gap, and two writes never get the same number.
- **Administrators define formats**, called naming series, such as `INV-.YYYY.-.MM.-.#####`.
- **A new record uses** the series its body names (`namingSeriesId`), else the first series by priority whose conditions hold, else the default, else the format in code.
- **A format in code** is the subject's initials (the first three letters of a one-word subject), per year, five digits. A series that prints the same carries on its counter.
- **`number` never changes** after it is assigned. A numbered field of your own can still be edited.

## Use it

### A record's number

Use the generator: `pnpm feature:add <name> --addons sequences` ([adding a feature](../../../../../docs/adding-a-feature.md)). A field `reference:string!numbered` in `--fields` numbers that field instead.

By hand, add these to the feature:

```ts
import { SequencesModule } from '../../modules/sequences/sequences.module.js';
import { numberColumns, numberIndex, NUMBER_BODY, NUMBER_RESPONSE } from '../../modules/sequences/sequences.record.js';

// invoices.module.ts
imports: [SequencesModule.forRecord(INVOICE, { prefix: 'INV' })] // { prefix?, perYear?, width? }

// invoices.tables.ts
recordTable(INVOICE, { columns: numberColumns(), extras: numberIndex(INVOICE) })

// invoice.schemas.ts
recordSchemas(INVOICE, { body: NUMBER_BODY, response: NUMBER_RESPONSE })
```

The record shows `number`, and its list takes `?number=` and `?sort=number`.

**Number a field of your own** with `SequencesModule.forRecord(INVOICE, undefined, { field: 'reference' })`. It takes `NUMBER_BODY` in the schemas, and no `number` column.

- The field must be an optional, unique, writable string. This is checked at startup.
- A create that leaves it empty takes the next number. A value typed in is kept.
- A number a record already holds is skipped.

**Without a record**, call `SequencesService` inside a transaction (`@Transactional()`); outside one it throws.

```ts
const { formatted } = await this.sequences.next('invoice', { prefix: 'INV', perYear: true, width: 5 });
```

It also takes `scope` (a series apart, per unit or client), `at` and `separator`.

**Let administrators format your own numbering** with `SequencesModule.forFeature()`. Then call `NamingSeriesService.next(subject, { seriesId, values: body })` in your create transaction.

```ts
SequencesModule.forFeature({
  subjects: [{ subject: 'Widget', sequence: 'widget', declared: { prefix: 'W', width: 3 }, fields: { region: 'text' } }],
  variables: [], // your own, `{ name, description, resolve }`
})
```

## Patterns

Parts are separated by dots.

| Part | Prints |
| --- | --- |
| `INV-` | Text: letters, digits, `-`, `_`, `/`. |
| `YYYY` `YY` `MM` `DD` `JJJ` `WW` | Year, month, day, day of year, ISO week. |
| `FY`, `ABBR` | Fiscal year and tenant abbreviation (settings `numbering.fiscalYearStart`, `numbering.abbreviation`; empty means the slug in capitals). |
| `{customer}` | A field of the record, at most 40 characters of it. |
| `#####` | The counter. Its length is the zero-padding. |

- A pattern has exactly one counter, at most 12 digits, and is at most 200 characters.
- The counter needs a non-digit beside it: a separator, date part, variable or field.
- **The counter is keyed by what the pattern prints around it.** It restarts when a date part changes, and each field value counts on its own. Two patterns of one subject that print the same share a counter.
- A field or variable with no value is a 400 when a record is numbered.
- A series may take its dates from a date field of the record (`dateField`).
- A series may have up to 10 conditions (`eq`, `ne`, `gt`, `gte`, `lt`, `lte`), all of which must hold.

**Fields of referred records** work up to 5 levels, named by the references followed. With `companyId` to a company that has a `code`, the pattern `.{company_code}.-.####` numbers that company's records `GLX-0001`. They are read even if the creator cannot read the company.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/naming-series` | signed in | Lists series, each with the next number. |
| `GET /v1/naming-series/subjects` | signed in | Lists numbered subjects, their code format and usable fields. |
| `GET /v1/naming-series/variables` | signed in | Lists variables. |
| `GET /v1/naming-series/{id}` | signed in | Shows one. |
| `GET /v1/naming-series/{id}/counter` | signed in | Shows this period's counter and next number. |
| `POST /v1/naming-series/preview` | `Access.manageNamingSeries` | Shows what a pattern would give. 400 `validation_failed`. |
| `POST /v1/naming-series` | `Access.manageNamingSeries` | Creates one; a subject's first is its default. 400, 409 `naming_series_conflict`. Audited. |
| `PATCH /v1/naming-series/{id}` | `Access.manageNamingSeries` | Changes it, or makes it the default. 400, 409 `naming_series_conflict`. Audited. |
| `DELETE /v1/naming-series/{id}` | `Access.manageNamingSeries` | Deletes it. Numbers and counters stay. If it was the default, the oldest one left takes its place. Audited. |
| `PUT /v1/naming-series/{id}/counter` | `Access.manageNamingSeries` | Sets `current`; the next is `current + 1`. 409 below the last taken. Audited. |

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `SEQUENCES_TIMEZONE` | `UTC` | The time zone that decides a number's year, month and day. |

## Limits

- A busy series serializes its writes on one counter row. Number only what people quote.
- A record created before numbering has `number: null`.
- Each tenant numbers its own series. The tables are `sequences` and `naming_series`.

## Remove it

`pnpm module:remove sequences` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). No other module needs to go first. The web app's naming series page goes with it.
