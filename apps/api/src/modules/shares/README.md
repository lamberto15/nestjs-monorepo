# Shares

Read-only links to one record, for people outside the app. A link shows chosen fields until it expires or is revoked, to whoever holds it or to one email address only.

## What it does

- **A member who may share a record** makes a link to it. API clients cannot, nor can an administrator acting as someone.
- **The link shows only the chosen fields**, as its maker may read them now. It never shows a reference to another record.
- **A link with a recipient** opens only with a six-digit code mailed to that address.
- **A link can list the record's files** and hand out download links.
- **A link is not a sign-in.** Its holder is nobody in the tenant.
- **The token is shown once.** Only its hash is kept.

## Use it

Use the generator: `pnpm feature:add <name> --addons shares` ([adding a feature](../../../../../docs/adding-a-feature.md)). Or add it to the feature's imports:

```ts
imports: [SharesModule.forRecord(INVOICE)]
```

This adds the routes, the `share` action on the record's subject, `capabilities.shares`, and removes a record's links when it is purged. Editors may share their own records. Add `actions.share` texts to the feature's `permissions.<subject>` catalog.

```http
POST /v1/invoices/{id}/shares
{ "fields": ["title"], "expiresAt": "2027-01-15T00:00:00Z", "recipientEmail": "client@example.com" }
```

The answer holds `token` and `url` (`<WEB_URL>/shared#<token>`). The token is after `#`, and the page sends it in the request body, so it is in no URL or log.

**Files.** Send `files: true` to list the record's uploaded, scanned files. The feature must also import `AttachmentsModule.forRecord()`. An issued document (a locked attachment) may show more than the link's fields. It is listed only when the link's `fields` cover all it shows and the maker may still read them.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/<records>/{id}/shares` | `share` on the record | Lists links, revoked and expired ones too. Never tokens. |
| `POST /v1/<records>/{id}/shares` | a person with `share` | Makes a link. 400 `validation_failed`, or `share_limit` past the limit of links, 403 `field_forbidden` or `not_while_impersonating`. |
| `DELETE /v1/<records>/{id}/shares/{shareId}` | its maker, or `share` | Revokes it at once. |
| `POST /v1/shared/open` | public | `{ token, code? }`. Shows the fields and files. 403 `share_code_required` or `share_code_invalid`. 30 a minute per address. |
| `POST /v1/shared/code` | public | `{ token }`. Mails a code. 204 whether or not the link has a recipient. 5 per 15 minutes per address. |
| `POST /v1/shared/files/{attachmentId}` | public | `{ token, code? }`. Returns `{ url }`, valid 5 minutes. 30 a minute per address. |

Every other refusal of a link is the same 404 `share_not_found`.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `SHARE_MAX_DAYS` | `30` | The most days a link may work (up to 365). |

Links use `WEB_URL` (else `APP_URL`), and the code mail names `SERVICE_NAME`.

## Limits

- At most 20 working links per record.
- A code works 10 minutes and has 5 tries. A new one replaces it.
- A link mails at most 5 codes an hour, from every address together.
- Opening checks the link, the tenant, the record and the maker every time. The maker must still be an active member who may read and share the record.
- A record in the recycle bin opens no link.
- Audited: `share.created`, `share.revoked`, `share.opened`. The token is never logged.
- A person's links are in their data export. On erasure, working ones are revoked and their name is removed. A record under legal hold keeps who made a link.

## Remove it

`pnpm module:remove shares` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). No other module needs to go first.
