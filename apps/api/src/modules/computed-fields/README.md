# Computed fields

Values derived from a record's fields by an expression, such as totals, durations and derived statuses. They are declared once, computed on each read and never stored.

## What it does

- **Computed on every read:** lists, one record and the answer to a write. `fields=` may pick them.
- **Part of the `ETag`**, because they depend only on the record.
- **Null** when arithmetic reads an empty value, or it cannot be computed (division by zero, two currencies). How `==`, `coalesce()` and `if()` treat an empty value: [expressions](../expressions/README.md).
- **Respects field permissions.** A computed field that reads a field you may not see, even through another computed field, is left out too.

## Use it

Generate a feature with it:

```bash
pnpm feature:add invoices --addons computed-fields
```

Or by hand:

```ts
// invoice.computed.ts
import { computed, defineComputed } from '../../modules/computed-fields/computed-fields.js';

export const INVOICE_COMPUTED = defineComputed(INVOICE, {
  total: computed.money('quantity * unitPrice'),
  late: computed.bool('paidOn > dueOn'),
  status: computed.string("if(paidOn == null, 'open', 'paid')"),
});
```

```ts
// invoice.schemas.ts
recordSchemas(INVOICE, { response: computedResponse(INVOICE_COMPUTED) });

// invoices.module.ts
imports: [ComputedFieldsModule.forRecord(INVOICE, INVOICE_COMPUTED)],
```

- **Kinds:** `int`, `decimal` (a string), `money` (`{ amount, currency }`), `string`, `bool`, `date`, `datetime`. Each is the API type of the field kind of that name.
- **An expression** ([expressions](../expressions/README.md)) reads the record's fields (not JSON ones), `createdAt`, `updatedAt` and other computed fields.
- **To restrict one**, name it in the record's permission `fields`, like a stored field.

## Limits

- **Not filterable, sortable or searchable:** there is no column. When a list needs that, store the value in a field your service sets.
- **No clock.** A value that changed with time alone would change the `ETag` without a write.
- **A bad declaration is an error** at startup and in every test: an expression that does not compile or is not the declared kind, a cycle, or a name the record already shows.

## Remove it

`pnpm module:remove computed-fields` is a dry run, and `--apply` does it. No other module uses it. Features that import it must drop it first ([removing a module](../../../../../docs/removing-a-module.md)).
