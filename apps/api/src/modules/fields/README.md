# Fields

A record's fields, declared once. Each field knows its column, its API schemas and its list filter.

## What it does

- **One declaration:** the table, schemas, list, mapping and test samples are derived from it.
- **No Nest module:** there are no routes and no settings. drizzle-kit loads it through the tables.

## Use it

In a feature you put these in the `fields` of `defineRecord()` ([writing a feature](../records/README.md#writing-a-feature)). The same functions also build a table of your own:

```ts
import { timestamps, uuidPk } from '../../core/database/columns.js';
import { tenantTable } from '../../core/tenancy/tenant-tables.js';
import { field } from '../../modules/fields/field.js';
import { fieldColumns, fieldExtras } from '../../modules/fields/fields.js';

const FIELDS = {
  title: field.string().searchable().sortable(),
  total: field.money(),
  dueOn: field.date().optional(),
  status: field.enum(['draft', 'sent', 'paid']).default('draft'),
  code: field.string().unique(),
  customerId: field.ref(() => customers).optional(),
};
export const invoices = tenantTable(
  'invoices',
  { id: uuidPk(), ...fieldColumns(FIELDS), ...timestamps() },
  (t) => fieldExtras('invoices', t, FIELDS),
);
```

`customers` is the table the reference points at.

## Field types

| Type | Value | List filters |
| ---- | ----- | ------------ |
| `string(max)` | Trimmed text, 1 to `max` characters (default 200, at most 30,000) | `eq`, `contains`, `startsWith` |
| `text(max)` | Long text (default 10,000, at most 30,000) | `contains` |
| `int({ min, max })` | Whole number, bounds inclusive. Default: the `integer` column's range, so a larger value's 400 names the field | `eq`, `gt`, `gte`, `lt`, `lte`, `between` |
| `decimal({ min, max, maxDecimals })` | A string end to end. Bounds are decimal strings, stated in the OpenAPI description. Not for money | `gt`, `gte`, `lt`, `lte` |
| `money()` | `{ amount, currency }` in the API, two columns | `eq`, `in`, on `<name>Currency` |
| `bool()` | `false` unless sent | `eq` |
| `date()` | A day, `2026-01-31`, from the year 1 on | `eq`, `gt`, `gte`, `lt`, `lte`, `between` |
| `datetime()` | A point in time, UTC in the API | `gt`, `gte`, `lt`, `lte`, `between` |
| `enum([...])` | One of the values | `eq`, `ne`, `in`, `notIn` |
| `json(schema?)` | A generic object, or typed and validated by a Zod `schema` | none |
| `ref(() => table, subject?)` | A record of the same tenant, held by id | `eq`, `in` |
| `user()` | A member of the tenant, `user:<id>` | `eq`, `in` |

An optional field also filters by `isNull`. Text fields are bounded under the request body limit (`core/http/body-limit.ts`).

A `user` field is held by key, as the owner is:

- A write takes an active member only, else 422 `person_not_found`.
- Lists name and filter it as the owner (`ref: 'principal'`).
- It has no database key, so a member who leaves stays named.

## Modifiers

- **`optional()`:** may be null.
- **`default(v)`:** the value a row gets when the body leaves it out.
- **`unique()`:** unique per tenant.
  - `unique({ within: 'productId' })` is unique per value of another field. Records with none of it are not compared, so make that field required when every record must be checked.
  - If that field is a reference, its record is the parent: the parent's title goes before the record's own ([records](../records/README.md)).
- **`searchable()`:** part of the record's full-text search.
- **`sortable()`:** `?sort=` may order by it. The table gets an index on `(tenant_id, column, id)`; a field without it doesn't sort.
  - For string, int, decimal, bool, date, datetime and enum fields.
  - A sorted string is at most 200 characters (`MAX_SORTED_STRING`), so its list's cursor stays under the `?cursor=` limit.
- **`matchable()`:** duplicates are looked up by it (merge and data-quality).
  - For a string of at most 500 characters.
  - The table keeps the text, without case or outer spaces, in a column `<name>_match_key` that no answer shows. It is indexed on `(tenant_id, <name>_match_key, id)`.
  - Without it, each lookup reads every record of the tenant.
  - On a table with rows, the migration rewrites the table. Nobody reads or writes it meanwhile.
- **`readOnly()`:** set by the service, never by a body.
- **`onDelete('restrict' | 'keep')`:** a reference's delete rule. `restrict` is the default; `keep` is for optional fields only.

## Derived functions

- **`fields.ts`:**
  - `fieldColumns` and `fieldExtras` (unique indexes, sortable and matchable indexes, a reference's index and tenant-scoped key);
  - `fieldSchemas` (create, update, response);
  - `fieldValues` (body to column values) and `fieldView` (row to API view);
  - `matchKey` (a text as duplicates are compared, for a query);
  - `fieldSnapshot`, `fieldSamples` (for tests), `writableFields`, `searchableFields`.
- **`fields.list.ts`:** `fieldList` gives the `listQuery` entries: filters by type, sorts by `sortable()`.

## Reference a table that is not a record's

`tableHolds(table, subject)` tells a `ref` field what its target holds. The records module calls it for the tables it makes. For another table, add `{ title, anyoneReads }`:

```ts
tableHolds(businessCalendars, 'BusinessCalendar', {
  title: businessCalendars.name,
  anyoneReads: true,
});
```

- `title` is what `?include=` and pickers show.
- `anyoneReads` means every signed-in member may read its rows. A write's check of the id and the read of the title then skip the read filter.

## Limits

- `contains` has no index: it reads the tenant's rows, as `?q=` does ([what a search costs](../records/README.md#what-a-search-costs)).
- JSON fields don't filter.
- `fieldSamples` gives a `json(schema)` field a generic object. A test of one passes its own value.

## Remove it

`pnpm module:remove fields` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). It refuses while anything uses the fields: the records engine, your features and many modules. It lists them in the order to remove them.
