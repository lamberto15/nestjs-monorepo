# Dependent choices

Dropdowns whose choices depend on one another, such as a unit, then one of its members. The choices come from providers in your code, never from a URL or query a request names.

## What it does

- **A provider** returns the choices, already limited to what the caller may see.
- **A set** is the fields that choose together. Each names a provider and which sibling field fills each parameter.
- **A record can enforce its set:** a write with a value the writer could not have picked is refused.
- **Ships with** the providers `organizational-units` and `unit-members`, and the set `unit-member` (fields `unit`, then `member`).

## Use it

Generate a feature with it. It needs an enum field, and offers its values:

```bash
pnpm feature:add invoices --addons choices
```

A provider is an injectable marked `@ChoiceSource()`:

```ts
import { Injectable } from '@nestjs/common';
import {
  type ChoiceProvider,
  type ChoiceSet,
  ChoiceSource,
} from '../../modules/choices/choices.registry.js';

const VALUES: readonly string[] = ['draft', 'done'];

@ChoiceSource()
@Injectable()
export class InvoiceStatusChoices implements ChoiceProvider {
  readonly key = 'invoice-status';
  readonly label = 'Invoice status';
  readonly params = {};
  mayUse = () => Promise.resolve(true);
  options = () => Promise.resolve(VALUES.map((value) => ({ value, label: value })));
  has = ({ value }: { value: string }) => Promise.resolve(VALUES.includes(value));
}

export const INVOICE_CHOICES: ChoiceSet = {
  key: 'invoice-status',
  label: 'Status',
  fields: { status: { provider: 'invoice-status' } },
};
```

Your `options()` receives `principal`, `params`, `q` and `limit`, and must respect the limit. For a dependent field, declare `params` on the provider (`{ unitId: 'uuid' }`). Then fill them from a sibling field in the set (`params: { unitId: 'unit' }`).

On a record, the set's field names are the record's field names:

```ts
import { ChoicesModule } from '../../modules/choices/choices.module.js';

imports: [ChoicesModule.forRecord(INVOICE, INVOICE_CHOICES)],
providers: [InvoiceStatusChoices],
```

Elsewhere, import `ChoicesModule.forFeature({ sets })`, inject `ChoicesService` and call `assertValid(principal, set, values)`.

```http
GET /v1/choices/unit-member/member/options?parent.unit=0198c0de-0000-7000-8000-000000000000&q=ada
```

## Routes

Anyone signed in may call them. Each provider decides who may use it and what they see.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/choices` | signed in | the sets and the fields you may use |
| `GET /v1/choices/{set}` | signed in | one set. 404 |
| `GET /v1/choices/{set}/{field}/options` | the provider's `mayUse` | `parent.<field>=`, `q=`, `limit=`. 400 `validation_failed` on a missing or wrong parent, 403, 404 |
| `POST /v1/choices/{set}/validate` | the provider's `mayUse` | `{ values }`: 204 when all are valid. 400 `validation_failed`, 403, 404 |

The options answer echoes `parents` and says `hasMore`. Ignore an answer whose parents the form has since changed.

## Limits

- `limit` is 20 by default and 50 at most.
- A chain of dependent fields is at most 4 levels.
- **A bad set stops the start:** unknown provider, wrong parameters, a cycle or too deep.
- **On a record**, a create, and an update that touches a set field, check every set field, stored values included (400, one error per field). Writes by the system are not checked.
- `null` and absent values are not checked. Whether a field is required is the record's rule.
- The built-in providers are for users, not API clients. `unit-members` answers nothing unless you manage users or belong to the unit.

## Remove it

`pnpm module:remove choices` is a dry run, and `--apply` does it. Remove `modules/forms` first, because it uses this one ([removing a module](../../../../../docs/removing-a-module.md)).
