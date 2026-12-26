# Record templates

Values that prefill a create, kept under a name. A template creates nothing and bypasses nothing.

## What it does

- **Preview, then create:** the client previews the template, then creates the record through the record's own route.
- **Visibility,** as for saved views:
  - `private` (the default): yours alone.
  - `unit`: a unit you belong to, or any unit with `Access.manageTemplates` (a manager outside that unit doesn't see it afterwards, unless it is theirs).
  - `tenant`: everyone; needs `Access.manageTemplates`.
- **Who changes one:** its owner. A shared one, also a template manager. Only the owner makes it private.
- **Checked on save:** values are checked against the record's create fields and your field permissions.
- **Checked on use:** preview answers `values` that still hold, and `dropped` ones (`unknown`, `invalid` or `forbidden`).
- **The list description** says `capabilities.templates`.
- **Audit:** `recordTemplate.created|updated|deleted`.
- **Personal data:** yours are in your data export. When your account is deleted, private templates go; shared ones stay, owned by `anonymous`.

## Use it

Generate a feature with it:

```bash
pnpm feature:add <name> --addons templates
```

Or add it to a feature module's imports. The import also brings the routes ([writing an add-on](../records/README.md#writing-an-add-on)).

```ts
import { TemplatesModule } from '../../modules/templates/templates.module.js';

TemplatesModule.forRecord(INVOICE),
```

```http
POST /v1/templates
{ "subject": "Invoice", "name": "Monthly retainer", "values": { "title": "Retainer" } }
```

Then `GET /v1/templates/{id}/preview`, and `POST` its `values` (with what the user adds) to the record's create route.

## Routes

| Route | Who | Does |
| ----- | --- | ---- |
| `GET /v1/templates/subjects` | Anyone signed in | The records you may create, with the create fields you may set |
| `GET /v1/templates` | Anyone signed in | Those you see, of records you may create; `?subject=`, `?visibility=`, `?name.contains=`, `?sort=name` |
| `POST /v1/templates` | Anyone who may create the subject | Saves one. 400 `validation_failed` (`values.<field>`), 403 (`field_forbidden`, or sharing), 409 `conflict` (name taken) |
| `GET /v1/templates/{id}` | Whoever sees it | One template; else 404 |
| `GET /v1/templates/{id}/preview` | Whoever sees it and may create the subject | `values` and `dropped`; 403 |
| `PATCH /v1/templates/{id}` | Owner or template manager | Changes what you send, never the subject; `values` replaces all. 400, 403, 409 |
| `DELETE /v1/templates/{id}` | Owner or template manager | Deletes it. 403 |

## Limits

- At most 100 templates per owner (two saves racing may pass it by one) and 100 values each.
- A name is unique per subject and place, whatever its case.
- Read-only fields are not create fields.
- Body keys an add-on contributes (`namingSeriesId`, custom fields) are not held.

## Remove it

`pnpm module:remove templates` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Nothing must go first. The `record_templates` table stays unless you pass `--drop-tables`.
