# modules/fields

A record's fields, declared once: each field knows its column, its API
schemas and its list filter, and the table, schemas, list, mapping and
samples for tests are derived from the declaration.

```ts
const FIELDS = {
  title: field.string().searchable(),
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
  inclusive; by default the `integer` column's range, so a larger value is a
  400, not a 500), `decimal` (a string end to end; `decimal({ min, max,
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
  record's parent, whose title goes before its own: records README), `searchable()`, `readOnly()` (set by the
  service, never by a body), `onDelete()` (a reference's rule). Text fields are
  bounded under the request body limit (`core/http/body-limit.ts`).
- **Derived** (`fields.ts`): `fieldColumns`, `fieldExtras` (unique indexes, a
  reference's index and tenant-scoped key), `fieldSchemas` (create, update,
  response), `fieldValues` (body to column values), `fieldView` (row to API
  view), `fieldSnapshot`, `fieldSamples` (for tests), `writableFields`,
  `searchableFields`.
- **List** (`fields.list.ts`): `fieldList` gives the `listQuery` entries
  (filters and sorts by type; a money field filters by currency).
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
