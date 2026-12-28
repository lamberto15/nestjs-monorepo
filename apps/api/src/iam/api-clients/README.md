# API clients

Systems that call the API with a key. Administrators create the tenant's clients, give them roles and manage their keys.

## What it does

- **Keys are shown once**, in the response that makes them. Only the public id and the SHA-256 are stored.
- **A client may hold several keys.** A rotation makes a new one and stops the old ones after a grace period.
- **A key may end** at a date, or be revoked alone.
- **A client gets permissions from its roles**, which may end at a date. Every client also holds `ApiKey.read` of its own keys.
- **A client may be limited to one organizational unit.** It then reaches only that unit's rows of subjects with units, Administrator role included, and creates there. It never changes what is the whole tenant's (`tenantWide`, [access](../access/README.md)), business calendars among them. Other subjects follow its roles.
- **A client may have an IP allowlist**, its own rate limit and a daily quota.
- **Every change is audited:** `client.created`, `.revoked`, `.activated`, `.allowlist-changed`, `.rate-limit-changed`, `.roles-changed`, `.unit-changed`, `.key-rotated`, `.key-revoked`, `.deleted`.

## Use it

Create a client, then call the API with its key:

```http
POST /v1/access/clients
{ "name": "Billing sync", "roleIds": ["<role id>"], "allowedCidrs": ["203.0.113.0/24"] }
```

```http
GET /v1/invoices
Authorization: Bearer <key>
```

In a queued job, check that whoever queued it may still act. `ActiveRequester.of(principal)` returns the current principal, or `null` when the user is no longer an active member or the client is no longer active.

```ts
// imports: [ApiClientsModule]
const requester = await this.activeRequester.of(principal);
if (!requester) return; // fail without retries
```

`ApiClientsService` is exported too. `assertAuthorityOver()` applies the authority rule for a module that acts on a client.

Events:

- `access.client-revoked { clientId, tenantId }`: a client was deleted or deactivated. Sent after the commit.
- `access.keys-revoked { keyIds }`: keys were revoked, or rotated with no grace period. Sent after the commit.
- `security.api-key-rotated { clientId, keyId, previousKeysEnd }`: a domain event, published in the rotation's transaction. modules/webhooks sends it to the rotated client's subscribed endpoints only.
- `access.api-client-deactivated { clientId }`: a domain event, published in the revocation's transaction (`active: false`).
- `access.api-client-deleted { clientId }`: a domain event, published in the delete's transaction.

Work that must happen (ending the access a client handed out in another system) subscribes to the two domain events: they are retried. `access.client-revoked` is tried once.

## Routes

All are for user sessions and tokens only: an API key never reaches them. With `API_CLIENTS=off` they answer 404 `feature_off`.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/access/clients` | any access admin | list clients, never their keys |
| `GET /v1/access/clients/{id}` | any access admin | one client |
| `POST /v1/access/clients` | `Access.manageClients` | create it; the key is in the response (409 `client_name_taken`) |
| `POST /v1/access/clients/{id}/rotate` | `Access.manageClients` | new key; old ones stop after `graceSeconds` (default 0: at once) |
| `DELETE /v1/access/clients/{id}/keys/{keyId}` | `Access.manageClients` | revoke one key now |
| `PATCH /v1/access/clients/{id}` | `Access.manageClients` | revoke or reactivate; roles, unit, allowlist, rate limit |
| `DELETE /v1/access/clients/{id}` | `Access.manageClients` | delete it, its keys and grants; the audit log stays |

See [access](../access/README.md) for who "any access admin" is.

- **Never while impersonating** may you create or change a client.
- **Recent sign-in** is required to create, rotate, set roles or unit, and reactivate.
- **Authority:** to change, rotate or delete a client you must hold, without conditions, every permission its roles give (403 `authority_required`). Roles you give follow the grant rule.
- **Errors:** 400 `invalid_cidr`, 422 `unit_not_found`, 400 for a key that would end in the past.
- **`dailyQuota`** is set in the create's transaction by the `@ClientQuota()` provider (modules/usage). Without one it is a 400; without the right to set quotas, a 403.
- **Agents:** create and rotate are never available to the AI assistant, since they return a secret.

## Limits

- A rotation's grace period is at most 30 days.
- An allowlist has at most 100 entries (IPv4 or IPv6 CIDRs). Empty means any address. A request from elsewhere gets 403 `client_ip_not_allowed`.
- `rateLimitPerMinute` replaces `RATE_LIMIT_PER_CALLER` for this client, per route. `null` restores the default. The per-address limit still applies.
- A client whose unit is deleted reaches no rows with units.
- Daily quota counts and webhook endpoints belong to the usage and webhooks modules.

## How it works

The key format, hashing, allowlist check and last-used tracking are [iam/auth](../auth/README.md)'s. The tables are `api_clients` and `api_keys` (auth) and `api_client_roles` (access). `API_CLIENTS` is auth's setting; off, no key authenticates.

## Remove it

`pnpm module:remove api-clients` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove modules/ai, modules/documents, modules/usage and modules/webhooks first, then edit the web app files the command names.
