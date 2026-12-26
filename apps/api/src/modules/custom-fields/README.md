# Custom fields

Fields a tenant's administrators add to a record while the app runs, without a migration. They are checked, shown, audited, filtered and sorted like the record's own fields.

## What it does

- **Checked on every write** against the tenant's active fields.
- **Returned with the record** as `custom`.
- **Audited** key by key.
- **Filtered, sorted and picked** in the record's list as `custom.<key>`.
- **Exported and imported** as `custom.<key>` columns.

## Use it

Generate a feature with it:

```bash
pnpm feature:add invoices --addons custom-fields
```

Or by hand:

```ts
import { CustomFieldsModule } from '../../modules/custom-fields/custom-fields.module.js';
import {
  CUSTOM_FIELDS_BODY,
  CUSTOM_FIELDS_RESPONSE,
} from '../../modules/custom-fields/custom-fields.schemas.js';

// invoice.schemas.ts
recordSchemas(INVOICE, { body: CUSTOM_FIELDS_BODY, response: CUSTOM_FIELDS_RESPONSE });

// invoices.module.ts
imports: [CustomFieldsModule.forRecord(INVOICE)],
```

An administrator adds a field, then writes use it:

```http
POST /v1/custom-fields
Content-Type: application/json

{ "subject": "Invoice", "key": "po_number", "label": "PO number", "type": "text" }
```

```http
PATCH /v1/invoices/{id}
Content-Type: application/json

{ "custom": { "po_number": "PO-1001" } }
```

## On a record

- **Writes:** an unknown or inactive key, a wrong type or a value that is no option is a 400 `validation_failed` naming `custom.<key>`.
- **Create:** a required field needs a value unless it has a default. Defaults fill what you leave out.
- **Update:** only the keys you send change. `null` removes a value, but not a required one.
- **Audit:** `<item>.customValuesUpdated`, `{ changes: { key: { from, to } } }`.
- **Reads:** `custom` holds the values of active fields, `{}` when there are none. A deactivated field keeps its values, hidden until it is reactivated.
- **List description:** `GET /v1/lists/{subject}` says `capabilities.custom` and `customFields` (name, label, type, options, required, filterable, sortable).
- **Merge:** each active field is one to choose. The survivor keeps its own value unless you take the duplicate's.
- **Purge:** a record deleted for good takes its values with it.
- **Export and import:** import templates and mappings need the record to also take `DataTransferModule.forRecord()`.

## Lists

The record's own list route takes them:

| Field | Filters and sorting |
| --- | --- |
| text types, marked `filterable` | the text operators |
| number and date, marked `filterable` | the ordered operators; a number also `in`, `notIn` |
| boolean, marked `filterable` | `eq`, `ne` |
| select, marked `filterable` | `eq`, `ne`, `in`, `notIn` |
| multiSelect, marked `filterable` | `in` (holds any of) |
| any filterable | `isNull` |
| marked `sortable` | sort |
| any | `fields=` |

No index serves these filters. `eq`, `in` and `isNull` read the subject's values once, the rest each row's own ([records](../records/README.md), "What a search costs").

## Values

| Type | Stored as | Validation |
| --- | --- | --- |
| `text` (1,000), `longText` (10,000), `email` (254), `url` (2,048, http/https) | string | `minLength`, `maxLength`, `pattern` |
| `number` | JSON number | `min`, `max` |
| `boolean` | `true` / `false` | |
| `date` | `YYYY-MM-DD` | |
| `select` | an option's value | |
| `multiSelect` | distinct option values | `min`, `max` (how many) |

`pattern` runs on RE2, so it takes linear time on any value. Lookaround, backreferences and counts above 1,000 are refused when the field is saved. So is a pattern too costly to compile, such as `\p{L}{1,100}`. One stored before keeps working.

## Routes

Reading needs `read` on the subject, or managing its fields. Changing needs `Access.manageCustomFields`: users only, never while impersonating.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/custom-fields/subjects` | signed in | the subjects whose fields you may read. 403 when none |
| `GET /v1/custom-fields` | reads the subject | `?subject=Invoice`, `includeInactive=true`, `include=counts` (managers only). 404 when the subject takes none |
| `POST /v1/custom-fields` | `Access.manageCustomFields` | `{ subject, key, label, type, options?, required?, default?, validation?, position?, filterable?, sortable? }`. 409 `custom_field_exists`, `custom_field_limit` |
| `PATCH /v1/custom-fields/{id}` | `Access.manageCustomFields` | label, description, type, options, required, default, validation, filterable, sortable, active. 409 `custom_field_in_use` |
| `PUT /v1/custom-fields/order` | `Access.manageCustomFields` | `{ subject, ids }`: these first, the others after |
| `DELETE /v1/custom-fields/{id}` | `Access.manageCustomFields` | deactivates it; values are kept |

Changes are audited as `customField.created`, `customField.updated` and `customField.reordered`.

## Limits

- At most 100 active fields per subject.
- **A key** starts with a lowercase letter, then has lowercase letters, digits and `_`, 50 characters at most. It is never reused. `constructor` and `prototype` are refused.
- **While records hold values**, a type change is refused, except `text` to `longText` and `email` or `url` to `text` or `longText`. So is removing a choice records hold.

## How it works

- Values live in `custom_field_values` (one row per record, JSONB) and definitions in `custom_field_definitions`, both tenant tables. So a record needs one import and no migration of its own.
- The process keeps the last 100 compiled patterns.
- Filters and sorts come from `CustomFieldsExtension.listFields(principal)`, asked on each list query and list description.
- To build on the same definitions (dynamic forms does), use `customFieldDefinitionSchema` (`custom-fields.schemas.ts`), and `valueSchema`, `customValuesSchema` and `definitionIssues` (`custom-field.values.ts`).

## Remove it

`pnpm module:remove custom-fields` is a dry run, and `--apply` does it. Remove `modules/forms` first. Change `apps/web/src/lib/custom-fields.ts` and `apps/web/src/features/setup/steps.ts` by hand, because they call its routes ([removing a module](../../../../../docs/removing-a-module.md)).
