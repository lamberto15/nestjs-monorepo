# Forms

Administrators build forms while the app runs (an intake, a questionnaire, a checklist) and people fill them in. There is no migration and no deploy: a form is data, never code.

## What it does

- **Off per tenant** until `forms.enabled` is on.
- **Typed fields in sections,** checked on the server when the form is saved.
- **Immutable versions.** Publishing snapshots the draft as version 1, 2, 3. Each submission keeps the version it answered.
- **Draft, publish, archive.** An archived form takes no submissions and submitters no longer see it. Its versions and submissions stay.
- **Public links** let someone without an account fill a form in.
- **Audited:** `form.created`, `.updated`, `.deleted`, `.draft-saved`, `.published`, `.archived`, `.unarchived`, `.submitted`, `.link-created` and `.link-revoked`. Answers are never written to the audit log.
- **Retention:** the rule `form-submission` purges submissions after 730 days (30 at least). It is off until a tenant turns it on ([retention](../retention/README.md)).
- **Personal data:** a person's submissions are in their data export and are deleted with their account.

## Use it

Nothing imports this module: you use it through its routes and the web app. Turn it on for your tenant, then build, publish and submit.

```http
PUT /v1/settings/forms.enabled
{ "value": true }

POST /v1/forms
{ "slug": "intake", "name": "Intake" }

PUT /v1/forms/{id}/draft
{
  "revision": 1,
  "definition": {
    "sections": [
      { "key": "main", "fields": [{ "key": "name", "type": "text", "label": "Name", "required": true }] }
    ]
  }
}

POST /v1/forms/{id}/publish
{ "revision": 2 }

GET /v1/forms/{id}/published

POST /v1/forms/{id}/submissions
Idempotency-Key: 6f1c0e2a-4a53-4b4e-9a40-3f1b2f6f2b11
{ "versionId": "<from published>", "answers": { "name": "Ana" } }
```

To give a choice field its choices from your own data, register a `@ChoiceSource()` ([choices](../choices/README.md)) and name it in the field (see Option sources).

## Permissions

The subject `Form` has four rights. None implies another. Administrators hold all four.

| Right | Allows |
| --- | --- |
| `read` | Published forms and their versions. |
| `submit` | Filling forms in, and reading your own submissions. |
| `edit` | Creating, editing drafts, publishing, archiving, public links. |
| `readResponses` | Everyone's submissions. |

An operator reading through a break-glass grant holds every read action, but never `readResponses`: answers are a person's.

## Definitions

A definition is `{ format, sections[] }`.

- **Section:** `{ key, title?, description?, visibleWhen?, startsPage?, fields[] }`.
- **Field:** `{ key, type, label, help?, placeholder?, required?, default?, options?, optionsSource?, validation?, visibleWhen?, requiredWhen?, fields?, translations? }`.
- **Types:** `text`, `textarea`, `email`, `url`, `integer`, `decimal`, `date`, `checkbox`, `select`, `multiSelect`, `radio`, `group`.
- **Keys, text limits, RE2 patterns, and email and URL checks** work as in [custom fields](../custom-fields/README.md).
- **Formats:** 1 is fields; 2 adds conditions; 3 adds pages (`startsPage`) and repeatable groups (one level, at most 50 items); 4 adds option sources. A feature of a later format is refused in an earlier one. Without `format`, you get the latest.
- **Versions:** once published, a key keeps its type.
- **Revisions:** every draft save and publish sends the `revision` you edited. A stale one is 409 `form_conflict`, with the current `revision`.

A broken rule answers 400 at its path, such as `definition.sections.0.fields.2.options`.

## Conditions

`visibleWhen` and `requiredWhen` hold a condition: `{ field, op, value }`, `all`, `any` or `not`.

- **Operators:** `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `contains`, `isEmpty`. Which apply depends on the field's type.
- **A condition reads only fields before it,** so there are no cycles.
- **Limits:** 4 levels deep, 20 predicates.
- **A hidden field's answer is removed** and is never required.

## Submissions

Answers are checked against the version they name, never against what the client shows.

- **Refused at `answers.<key>`:** unknown keys, wrong types, values out of range or not among the options, and missing required answers.
- **Normalized:** defaults fill what is left out, text is trimmed and `"3"` becomes 3.
- **Old version:** answers to a version that is no longer published are 409 `form_version_outdated`.
- **Size:** at most 64 KiB.
- **Retries:** send an `Idempotency-Key`. A retry with the same key gets the first submission back.
- **Audit:** `form.submitted` records the form, version and submitter, never the answers.

## Public forms

A member with `Form.edit` makes a link. API clients get 403, and so does an administrator acting as a member (`not_while_impersonating`).

- **Limits of a link:** `expiresAt` (30 days by default, 365 at most), `maxSubmissions` (1000 by default), and revocation. At most 5 working links per form; one that is used up counts until it is revoked or expires.
- **The token** is `frm_<tenant id>_<32 random bytes>`, stored as a SHA-256 hash and shown once. The tenant comes from the token, never from the caller.
- **The web page** is `<WEB_URL>/public-form#<token>`. The routes take the token in the body, never in a URL.
- **One refusal.** A forged, another tenant's, expired, revoked or used-up link, an archived or unpublished form, or forms off: all answer the same 404 `form_link_not_found`.
- **What a link shows:** the published version's name, description and definition. Nothing else about the tenant.
- **What it stores:** the submission is by `public:<link id>`, audited as `anonymous`.
- **Bot protection:** with [captcha](../../iam/captcha/README.md) on (`CAPTCHA_MODE`, off by default), sending asks for a challenge (action `public-form`).

## Option sources

A `select`, `radio` or `multiSelect` field can take its choices from a provider of [choices](../choices/README.md) in place of `options`:

```json
{ "key": "unit", "type": "select", "label": "Unit", "optionsSource": { "provider": "organizational-units" } }
```

A provider is trusted server code, never a URL or a query.

- **On save and publish** it must be registered, take no parameters and be usable by you.
- **A sourced field** takes no `options` and no `default`. Its conditions may only use `isEmpty`. A group's fields cannot be sourced.
- **Reading choices** goes through the published field: `limit` 20 by default (50 at most), `q` up to 100 characters, `hasMore`.
  - 403 `form_source_forbidden` when the provider refuses you.
  - Each call has 5 seconds, then 503 `form_source_unavailable`.
- **Each answer is checked** with the provider for the sender. The value is stored, never the label. A sourced `multiSelect` holds at most 50 values.
- **Never public.** A link is refused for a sourced version (400 `form_link_sources`). A link made earlier answers 404 once one is published.

## Routes

All of them answer 404 while `forms.enabled` is off.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/forms` | Anyone with a right on forms | Lists forms. Editors and response readers see all; `read` or `submit` see the published, active ones. |
| `POST /v1/forms` | `edit` | Creates a draft. 409 `form_slug_taken`. |
| `GET /v1/forms/{id}` | As the list | One form, without its definition. |
| `PATCH /v1/forms/{id}` | `edit` | Changes `slug`, `name`, `description` at once (not versioned). 409 `form_slug_taken`. |
| `DELETE /v1/forms/{id}` | `edit` | Only a form never published. 409 `form_published`. |
| `GET /v1/forms/{id}/draft` | `edit` | The draft and its revision. |
| `PUT /v1/forms/{id}/draft` | `edit` | Replaces the draft. 409 `form_conflict`. |
| `POST /v1/forms/{id}/publish` | `edit` | Publishes the next version. 409 `form_conflict`, `form_unchanged`, `form_archived`. 400 without a field. |
| `POST /v1/forms/{id}/archive` | `edit` | Archives. |
| `POST /v1/forms/{id}/unarchive` | `edit` | Undoes it. |
| `GET /v1/forms/{id}/published` | Any right on forms | The version to fill in, with its `versionId`. 404 while unpublished or archived. |
| `GET /v1/forms/{id}/versions` | Any right on forms | Published versions, newest first. |
| `GET /v1/forms/{id}/versions/{version}` | Any right on forms | One version with its definition. |
| `GET /v1/forms/option-sources` | `edit` | The providers you may name. |
| `GET /v1/forms/{id}/options/{key}` | Any right on forms | A published field's choices (`?q=&limit=`). |
| `POST /v1/forms/{id}/submissions` | `submit` | Submits. `Idempotency-Key` required, 30 a minute per user. |
| `GET /v1/forms/{id}/submissions` | `readResponses`, or your own with `submit` | Newest first. Never filtered by answers. |
| `GET /v1/forms/{id}/submissions/{sid}` | Same | One submission. |
| `POST /v1/forms/{id}/public-links` | `edit` | Makes a link; its token is shown once. |
| `GET /v1/forms/{id}/public-links` | `edit` | Lists links. |
| `POST /v1/forms/{id}/public-links/{linkId}/revoke` | `edit` | Revokes, for good. |
| `POST /v1/public/forms/open` | No sign-in | `{ token }`. 30 a minute per address. |
| `POST /v1/public/forms/submit` | No sign-in | `{ token, versionId, answers }`. 10 per address in 10 minutes. |

## Limits

- 50 sections, 200 fields, 200 options, 20 fields in a group, 10 translations, 64 KiB of definition as JSON.
- There is no file field.
- Answers are not encrypted at rest. Do not collect secrets in a form.

## Remove it

`pnpm module:remove forms` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Nothing else uses it. Its tables stay unless you add `--drop-tables`.
