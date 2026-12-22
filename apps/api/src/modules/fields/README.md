# modules/fields

A record's fields, declared once: each field knows its column, its API
schemas and its list filter, and the table, schemas, list, mapping and
samples for tests are derived from the declaration.

```ts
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

- **Types** (`field.ts`): `string`, `text`, `int` (`int({ min, max })`,
  inclusive; by default the `integer` column's range, so a larger value's 400
  names the field), `decimal` (a string end to end; `decimal({ min, max,
maxDecimals })`, the bounds as decimal strings and stated in the OpenAPI
  description), `money` (two columns, `{ amount, currency }` in the API),
  `bool`, `date`, `datetime`, `enum`, `json` (a generic object; `json(schema)`
  validates and types it with a Zod schema), `ref`, `user` (a member of the tenant,
  held by their key as the owner is, `user:<id>`: a write takes an active
  member only, 422 `person_not_found`; lists name and filter it as the
  owner, `ref: 'principal'`; no database key, so a member who leaves stays
  named). Modifiers: `optional()` (null),
  `default(v)`, `unique()` (per tenant; `unique({ within: 'productId' })` per
  value of another field, records with none of it not compared: make that
  field required when every record must be checked; that field becomes the
  record's parent, whose title goes before its own: records README), `searchable()`,
  `sortable()` (`?sort=` may order by it, and the table gets an index on
  `(tenant_id, column, id)` for a sorted page to seek: a field without it
  doesn't sort; string, int, decimal, bool, date, datetime and enum fields;
  a string of at most 200 characters, `MAX_SORTED_STRING`, so its list's
  cursor stays under the `?cursor=` limit), `matchable()` (duplicates are
  looked up by it, merge and data-quality: the table keeps the text without
  case or outer spaces in a column of its own, `<name>_match_key`, which no
  answer shows, with an index on `(tenant_id, <name>_match_key, id)`; without
  it each lookup reads every record of the tenant; a string of at most 500
  characters; on a table with rows the migration rewrites the table, which
  nobody reads or writes meanwhile), `readOnly()` (set by the
  service, never by a body), `onDelete()` (a reference's rule). Text fields are
  bounded under the request body limit (`core/http/body-limit.ts`).
- **Derived** (`fields.ts`): `fieldColumns`, `fieldExtras` (unique indexes, a
  sortable or matchable field's index, a reference's index and tenant-scoped key), `fieldSchemas` (create, update,
  response), `fieldValues` (body to column values), `fieldView` (row to API
  view), `matchKey` (a text as duplicates are compared, for a query), `fieldSnapshot`, `fieldSamples` (for tests), `writableFields`,
  `searchableFields`.
- **List** (`fields.list.ts`): `fieldList` gives the `listQuery` entries
  (filters by type, sorts by `sortable()`; a money field filters by currency).
  `contains` stays on text fields without an index: it reads the tenant's
  rows, as `?q=` does (modules/records, "What a search costs").
- `tableHolds(table, subject)` tells a `ref` field what its target holds; the
  record module calls it for the tables it makes. A table that is not a
  record's adds `{ title, anyoneReads }` (`tableHolds(businessCalendars,
'BusinessCalendar', { title: businessCalendars.name, anyoneReads: true })`):
  `title` is what `?include=` and pickers show, and `anyoneReads` (every
  signed-in member may read its rows) skips the read filter when a write
  checks the id and when the title is read. `fieldSamples` gives a
  `json(schema)` field a generic object: a test of one passes its own value.

Imports `core/tenancy` (`tenantReference`), `core/http/body-limit` and
`modules/money`. No Nest, no variables, no routes: drizzle-kit loads it
through the tables.

## Remove

`pnpm module:remove fields` ([removing-a-module](../../../../../docs/removing-a-module.md)).
