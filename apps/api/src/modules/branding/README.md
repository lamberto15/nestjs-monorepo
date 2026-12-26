# Branding

A tenant's colours, mail sender name and logos: what the web app, its mail and its documents show for that tenant.

## What it does

- **Colours and sender name** are settings (`branding.primaryColor`, `branding.darkPrimaryColor`, `branding.mailFromName`). They have the same checks and audit entries through `/v1/branding` or `/v1/settings`.
- **A logo and an optional dark logo.** A new upload replaces the old file, which is deleted once the change commits.
- **Public logo routes,** because mail clients and the sign-in page show the logo.
- **Custom domains show their brand** before sign-in. The domains themselves belong to [tenants](../../iam/tenants/README.md) (`/v1/branding/domains`).
- **A lock for operators.** While `branding.locked` is on, values and logos cannot be changed (409 `branding_locked`), on either API. It also stops adding or checking a custom domain. Operators set it for every tenant, or for some with a rule on `tenantSlug`.
- **Audit:** `setting.updated` for the values, `branding.logo-changed` and `branding.logo-removed` for logos.

## Use it

Mail is branded for you: `core/mail` reads `BrandingService` (marked `@MailBrand()`) when it renders a mail for a tenant.

For a document, import `BrandingModule` and ask for the brand of the current tenant:

```ts
import { BrandingModule } from '../../modules/branding/branding.module.js';
import { BrandingService } from '../../modules/branding/branding.service.js';

const { brand, hash } = await this.branding.forDocument(); // the logo as a data: URL
```

`current()` gives `{ name, color, logoUrl }` for mail, or `null` outside a tenant. `BrandingModule` needs the storage, settings, images and access modules.

To change the brand:

```http
PUT /v1/branding
{ "primaryColor": "#0f766e", "mailFromName": "Acme Billing" }
```

`null` removes a value. A key you leave out stays. A colour is `#rrggbb` only. A name is at most 60 characters, with no control characters and none of `< > " \ @ ; , :`.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/branding` | Anyone signed in | The tenant's branding, `locked` and `canEdit`. |
| `PUT /v1/branding` | `Branding.update` | Sets colours and sender name. 409 `branding_locked`. |
| `POST /v1/branding/logo` | `Branding.update` | Uploads the logo (multipart field `file`). 413, 415, 409 `branding_locked`. |
| `POST /v1/branding/logo/dark` | `Branding.update` | Uploads the dark logo. Same errors. |
| `DELETE /v1/branding/logo` | `Branding.update` | Removes it. 404, 409 `branding_locked`. |
| `DELETE /v1/branding/logo/dark` | `Branding.update` | Removes the dark logo. Same errors. |
| `GET /v1/branding/{tenantId}/logo` | Public | The image, cached 5 minutes. |
| `GET /v1/branding/{tenantId}/logo/dark` | Public | The dark image. |
| `GET /v1/branding/host` | Public | The brand of the custom domain you reached. Every field `null` on any other host. Not cached. |

`Branding.update` is for users only, never while impersonating. The host is the request's own `Host`, never a parameter or `X-Forwarded-Host`.

Operators set values or the lock for every tenant through [settings](../settings/README.md) (`PUT /v1/settings/{key}/platform`); `enforced` values win over a tenant's.

## Limits

- Logos are PNG, JPEG or WebP, at most 512 KB, recognized by their bytes. SVG is refused.
- A logo is checked and stripped of metadata by [images](../images/README.md).
- Logo files are on the private disk at `tenants/<id>/branding/…`.
- Units and people have no brand of their own.

## Remove it

`pnpm module:remove branding` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove documents first. In the web app, the branding page, the tenant's logo and colour, and the setup checklist's step go with it.
