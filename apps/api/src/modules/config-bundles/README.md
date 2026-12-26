# Configuration bundles

Promote a tenant's configuration from one environment to another, such as staging to production. You export one checksummed file, preview it against the target, then apply it there.

## What it does

- **One file.** `{ format, version, exportedAt, checksum, contents }`, with one section per module.
- **Stable references.** Items are named by a setting's key or a role's name, never by this environment's ids.
- **No secrets, users, grants, API clients or records** are exported.
- **Two sections ship:** `roles` (custom and seeded roles with their permissions, never the built-in Administrator) and `settings` (tenant values, flag rollouts and rules). A rule's role condition travels as role names. Settings apply after roles.
- **All or nothing.** Apply runs in one transaction, through each module's own services, with their checks, locks and audit entries. It adds one `config-bundle.applied` entry.
- **Additive.** What the bundle lacks stays on the target.
- **It stops the whole bundle** on a newer format, a damaged checksum, a section this deployment lacks, or an item its module refuses.

## Use it

```http
GET /v1/config-bundles/export          (on the source)
POST /v1/config-bundles/preview        { "bundle": … }
POST /v1/config-bundles/apply          { "bundle": …, "targetVersion": "<from preview>" }
```

The preview changes nothing. It returns `valid`, `errors`, `warnings`, `changes` (create, update or unchanged per item) and `targetVersion`, a checksum of what the target holds for what the bundle touches.

To carry your module's configuration, mark a provider as a section. It needs nothing else from this module.

```ts
import { BundleSection, type BundleSectionHandler } from '../../modules/config-bundles/config-bundles.sections.js';

@BundleSection('reminder-templates', { order: 20 })
@Injectable()
export class TemplatesBundle implements BundleSectionHandler<Template[]> {
  schema = z.array(templateSchema);
  export() {}                              // the tenant's items, stable order, by reference
  preview(items, bundle) {}                // { changes, errors?, warnings?, touched }
  import(actor, items, { changes, ip }) {} // through the module's own service
}
```

The four methods return promises. Sections apply in ascending `order` (default 0). A name is lower case letters and `-`. Two sections with one name stop the boot.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/config-bundles/export` | `ConfigBundle.export` | Downloads the bundle. |
| `POST /v1/config-bundles/preview` | `ConfigBundle.apply` | Dry run. |
| `POST /v1/config-bundles/apply` | `ConfigBundle.apply`, recent sign-in | Applies. 409 `config_changed` if the target moved since the preview; 400 `validation_failed` if the bundle is invalid here. |

- Both permissions are for users, never while impersonating.
- `ConfigBundle.apply` writes every section. Give it only to people who hold the permissions of them all (administrators do).

## Limits

- Preview and apply take bodies up to 4 MB, then 413 `payload_too_large`.
- A person may call each of them 10 times a minute (429 `rate_limited`).

## Remove it

`pnpm module:remove config-bundles` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
The web app's settings page calls its routes (`features/settings/config-bundle.tsx`). Delete or mark that code first.
