# Break-glass

Emergency, read-only access for an operator to a tenant that never invited them. The tenant is told and can opt out.

## What it does

- **Who:** an active member of the operators' tenant holding `Platform.breakGlass`, in their own session, never while impersonating.
- **How long:** at most 60 minutes, never extended. A new grant needs a new reason, after the last one ended.
- **Read only:** only GET, HEAD and OPTIONS. Every transaction is `READ ONLY`, so PostgreSQL refuses any write.
- **What it reads:** every route an administrator reads, whatever the operator's roles. Lists guarded by a manage action (`manageSso`, `manageLegalHolds`) open too.
- **Audited in both tenants:** `tenant.break-glass-started`, and `tenant.break-glass-ended` when the operator ends it. One that expires writes no second entry. The tenant also gets a sign-in entry (`method: break-glass`).
- **Every read is audited** as `tenant.break-glass-read` in the tenant (method and path), and logged by `BreakGlass`. Entries are labelled `<email> (break-glass)`.
- **Administrators are told.** With modules/notifications, they get `security.break-glass-started`, mailed at once, which they cannot turn off.
- **Opt-out:** the tenant's sign-in policy `allowBreakGlass: false` ([iam/auth-policy](../auth-policy/README.md)) refuses new grants and stops running ones at their next request.

A grant from start to end:

```mermaid
sequenceDiagram
    participant O as Operator
    participant A as API
    participant T as Tenant
    O->>A: open a grant, with a reason
    A->>T: audit, tell administrators
    A-->>O: grant id
    O->>A: GET with Break-Glass
    Note over A: checked every time
    A->>T: audit the read
    A-->>O: data, read only
    O->>A: end the grant, or it expires
```

## Use it

Open a grant, then send its id on each read:

```http
POST /v1/tenants/{id}/break-glass
{ "reason": "Investigating the failed import, ticket 4821", "minutes": 30 }
```

```http
GET /v1/invoices
Break-Glass: <grant id>
```

`GET /v1/auth/me` shows the grant in `user.breakGlass`. To react to a new grant, subscribe to the domain event `tenancy.break-glass-started` (`break-glass.events.ts`). It is published in the opened tenant and names its administrators.

## Routes

All need `Platform.breakGlass`, a browser session in the operators' tenant (else 403 `operator_required`).

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/tenants/{id}/break-glass` | operator, recent sign-in | open a grant: a reason of 10 to 1000 characters |
| `GET /v1/tenants/{id}/break-glass` | operator | your grants to this tenant, newest first |
| `DELETE /v1/tenants/{id}/break-glass/{grantId}` | operator | end your grant now (404 if not yours) |

Opening is refused with:

- 403 `break_glass_not_allowed` (impersonating, or already through a grant), `break_glass_disabled` (opted out).
- 404 for an unknown tenant.
- 409 `break_glass_own_tenant`, `tenant_inactive`, `break_glass_active` (one already running there).

A request with `Break-Glass` is checked every time, and refused with 403:

| Code | When |
| --- | --- |
| `break_glass_invalid` | unknown, not yours, ended, not a signed-in operator, permission lost, tenant inactive |
| `break_glass_expired` | past its time |
| `break_glass_read_only` | not GET, HEAD or OPTIONS |
| `break_glass_disabled` | the tenant opted out |

## Limits

- HTTP only. A WebSocket cannot use a grant.
- The tenant is told first, in its own transaction. A failure between the two can leave it told of a grant that never opened, never the reverse.

## How it works

Grants are rows of `break_glass_grants` in the operators' tenant. Sign-in's `PrincipalGuard` asks this module (`@BreakGlassGrantSource()`) on every request naming a grant, then runs the request in that tenant in a read-only scope.

## Remove it

`pnpm module:remove break-glass` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). A request naming a grant is then refused.
Remove modules/notifications first (or drop its break-glass notice), and edit the web app files the command names.
