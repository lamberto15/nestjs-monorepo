# Tenants

How a tenant is made, run and deleted: sign-up, switching tenant, the operators' administration and tenants' own domains. The `tenants` table and tenant scoping belong to core/tenancy.

## What it does

- **Sign-up** makes an unverified account with a password; it can sign in once its address is proved.
  - With `TENANCY=single` it joins the one tenant with `SIGN_UP_ROLES`.
  - With `TENANT_SIGN_UP=on` it makes its own tenant and is its administrator. The slug is drawn, never chosen.
  - Otherwise it joins no tenant.
- **Sign-up reveals nothing.** It always answers 202 `{ accepted: true }`, before it looks, so timing tells nothing either. An address with an account is left as it is, and its owner is mailed instead.
- **A switch** moves a browser session into another of your tenants. The session is rotated, and a recent sign-in does not carry over. Never while impersonating.
- **Operators** manage tenants from the operators' tenant. Every change is audited there and in the tenant (a frozen tenant's own log takes no entry).
- **The operators' tenant is protected.** It is never deactivated or deleted. With `TENANCY=multi` it also keeps its slug. No other tenant may take `OPERATOR_TENANT`'s slug.
- **Deactivation** ends the tenant's sessions and refresh tokens, and closes its realtime sockets. Its API keys and jobs stop. Nothing is deleted, and reactivating revives no old session.
- **Deletion** waits `TENANT_DELETION_GRACE_DAYS`, then a nightly job (04:30 UTC) erases it. The accounts stay.
- **Unverified sign-ups' tenants** are erased after 7 days (nightly, 04:15 UTC).
- **Custom domains** need two DNS records, both on the Branding page: a CNAME that leads the hostname to the app (the host of `APP_URL`), and a TXT record `_app-verification.<hostname>` that proves it. A verified host routes to its tenant. A session there acts in that tenant only: a member of several switches on the app's own host, and somebody who is no member acts in none (the web app says so).
- **Verified is not yet reachable.** A verified hostname without an address says so in `lastError`. Where the address leads is not checked: behind a proxy it is another's.
- **Domains are checked again every night** (02:15 UTC). A record that is gone ends the routing; a failed lookup changes nothing.

## Use it

An operator creates a tenant and invites its first administrator:

```http
POST /v1/tenants
{ "name": "Acme", "slug": "acme", "administratorEmail": "ana@acme.com" }
```

The module exports `TenantsService` (the operator CLI makes tenants with it).

To react to a tenant's life inside the process:

```ts
import { OnEvent } from '@nestjs/event-emitter';
import { TENANT_EVENTS, type TenantErasingEvent } from '../../iam/tenants/tenants.events.js';

@OnEvent(TENANT_EVENTS.erasing, { suppressErrors: false })
async erase({ tenantId }: TenantErasingEvent) {}
```

- **`TENANT_EVENTS.erasing`** fires before the tenant's row is deleted, in the erase's transaction. Release what lives outside its tables here. With `suppressErrors: false`, your error rolls the erase back and the next night retries. It must be safe to run twice.
- **`TENANT_EVENTS.deactivated`** fires after a deactivation commits.
- **Domain events** (outbox): `tenant.created`, `tenant.deactivated`, `tenant.reactivated`, `tenant.purged` (with a `reason`: `deletion`, `sign-up-unverified` or `moved`).
- **Work that must happen** on a deactivation (ending what the tenant has running in another system) subscribes to `tenant.deactivated`: it is published in the change's transaction, runs in that tenant and is retried. `TENANT_EVENTS.deactivated` is tried once.
- **`@DomainChangeGuard()`** (`domain-change-guard.ts`; modules/branding uses it) may refuse adding or checking a domain with 409 `branding_locked`. Removing is always allowed.
- **`GET /v1/auth/methods`** gains `signUp` and `tenantSignUp`.

What an erase does, in order: the event, then the row is deleted and the database cascades. It is audited `tenant.purged` in no tenant. modules/storage releases the files and modules/approvals its workflows. How long erased data lingers in background stores: [iam/personal-data](../personal-data/README.md#how-long-erased-data-lingers).

## Freeze and restore

For moving a tenant to its own server (modules/tenant-move):

- `setFrozen()` makes a tenant read only, or writable again. Its sessions stay. Never the operators' tenant. Audited `tenant.frozen` / `tenant.thawed`, in the tenant and in no tenant.
- `restore()` puts back a tenant moved from another server with its id, and refuses a slug already taken.

## Routes

| Route | Who | Does |
|---|---|---|
| `POST /v1/auth/sign-up` | public | Makes an account. Always 202. 403 `sign_up_closed`, 400 `password_breached` or `password_too_short`. |
| `GET /v1/auth/tenants` | users | Your tenants, last chosen first. While impersonating, or on a tenant's own domain, only the current one. |
| `POST /v1/auth/tenant` | browser session | Switches tenant. 404 `tenant_not_found`, 403 `not_while_impersonating`. |
| `GET /v1/tenants` | operators, `Access.manageTenants` | All tenants, newest first, with filters and paging. |
| `GET /v1/tenants/{id}` | the same | One tenant, with an `ETag`. |
| `POST /v1/tenants` | the same | Creates one. 409 `tenant_slug_taken`, `single_tenant`. |
| `PATCH /v1/tenants/{id}` | the same | Rename, slug, (de)activate. `If-Match`. 409 `tenant_slug_taken`, `operator_tenant`, `tenant_deletion_pending`; 412 `precondition_failed`. |
| `POST /v1/tenants/{id}/deletion` | the same, recent sign-in | Send the `slug` to confirm (400 otherwise). Deactivates now, erases later. 409 `operator_tenant`. |
| `DELETE /v1/tenants/{id}/deletion` | the same | Cancels; the tenant stays deactivated. 404 none pending, 409 `tenant_deletion_started`. |
| `GET /v1/branding/domains` | `Access.manageDomains` | The tenant's domains. |
| `POST /v1/branding/domains` | the same, recent sign-in | Adds a hostname and gives its two DNS records (`address`, `record`). 400 `invalid_hostname`, 409 `domain_exists` or `branding_locked`, 404 `feature_off`. |
| `POST /v1/branding/domains/{id}/verify` | the same, recent sign-in | Queues the check. 409 `branding_locked`, 404 (also `feature_off`). |
| `DELETE /v1/branding/domains/{id}` | the same, recent sign-in | Removes it; the host names no tenant. |

A non-operator gets 403 `operator_required` on `/v1/tenants`, whatever their roles. The switch and tenant list still answer during maintenance and under "SSO required".

## Settings

| Variable | Default | Does |
|---|---|---|
| `AUTH_SIGN_UP` | `off` | Self sign-up. Off: only invitations add people. |
| `TENANT_SIGN_UP` | `off` | With several tenants, a sign-up makes its own. Ignored, with a warning, otherwise. |
| `SIGN_UP_ROLES` | none | With `TENANCY=single`, seed role keys a sign-up gets. An unknown key stops the boot. |
| `TENANT_DELETION_GRACE_DAYS` | `30` | Days from a deletion request to the erase (1 to 365). |
| `CUSTOM_DOMAINS` | `off` | Tenants' own domains. Off: adding and verifying answer 404 and no host names a tenant. |

## Limits

- **Sign-up limits:** 5 per address and email, and 5 per email from anywhere, in 15 minutes; 10 a minute per address. A bot check applies when on.
- **Never `administrator`** in `SIGN_UP_ROLES`.
- **A domain** is never an IP, a port, a reserved name or the host of `APP_URL` or one under it.
- **The edge is yours to set up.** Whatever stands in front of the API must answer on each hostname, with a certificate for it, and pass the `Host` header on.
- **The top of a domain** (`example.com`) takes no CNAME: use the DNS provider's ALIAS or flattening there, or a hostname under it.
- **One domain, one tenant:** a second tenant proving it gets an error on the check.

## Remove it

`pnpm module:remove tenants` is a dry run. modules/approvals, modules/branding, modules/storage, modules/tenant-move and modules/webhooks use it and go first. The command also names app code and web files to edit by hand. See [removing a module](../../../../../docs/removing-a-module.md).
