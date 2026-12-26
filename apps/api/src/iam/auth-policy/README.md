# Sign-in policy

A tenant's own rules for signing in: two-factor, passwords, session lifetimes and break-glass. The environment stays the ceiling, so a tenant can only tighten.

## What it does

- **One policy per tenant.** iam/auth applies it.
- **It only tightens.** A session limit over `SESSION_IDLE_MINUTES` or `SESSION_MAX_HOURS` is refused. So is required two-factor while `AUTH_MFA` is off.
- **A person in several tenants** meets the strictest password rules.
- **A change applies from the next request, on every instance.** Every request asks for the policy, so each instance keeps it in memory for up to a minute and forgets it when it changes (`PolicyCache`, [iam/auth](../auth/README.md)). Each change is also announced (`auth.policy-changed`), so open realtime sockets are judged again.
- **Two-factor has three scopes.** A member needs it when any of these requires it:
  - the **platform**: the operators' value for every tenant, which no tenant can go below;
  - their **tenant**;
  - one of their **units**, or a unit above it (a unit's rule reaches the units under it).
- **You cannot lock yourself out.** Requiring two-factor over a scope that covers you, while you have none, is 409 `mfa_enroll_first`.
- **Only the tenant's administrators set a unit's rule**, never the unit's managers. A unit lead could otherwise lift a rule on the people they lead.

| Field | Range | Applies to |
|---|---|---|
| `requireMfa` | boolean | Members without two-factor get 403 `mfa_enrollment_required` until they enroll. API clients are unaffected. |
| `passwordMinLength` | 12 to 64 | A password change, reset or invitation link. |
| `passwordHistory` | 0 to 24 | New passwords; the stricter of this and `PASSWORD_HISTORY`. |
| `sessionIdleMinutes` | 5 to 10080 | Browser sessions and token families. |
| `sessionMaxHours` | 1 to 720 | Browser sessions and token families. |
| `allowBreakGlass` | boolean, default `true` | `false`: operators can never open this tenant with a break-glass grant. |

`null` puts a value back to the deployment's.

## Use it

You configure it over its routes; features need no code.

```http
PATCH /v1/access/auth-policy
{ "requireMfa": true, "sessionIdleMinutes": 30 }
```

To apply a policy from your own store instead, mark one provider `@AuthPolicySource()` (see [iam/auth](../auth/README.md#extension-points)). Only one source may exist.

## Routes

| Route | Who | Does |
|---|---|---|
| `GET /v1/access/auth-policy` | `Access.readAuthPolicy` | The tenant's policy. |
| `PATCH /v1/access/auth-policy` | `Access.updateAuthPolicy`, recent sign-in | 400 `setting_not_allowed`, 409 `mfa_enroll_first`. Audited `auth-policy.updated`. |
| `GET /v1/access/auth-policy/units/{unitId}` | `Access.readAuthPolicy` | The unit's own rule, not those above it. 404 unknown unit. |
| `PUT /v1/access/auth-policy/units/{unitId}` | `Access.updateAuthPolicy`, recent sign-in | `{ requireMfa }`; `false` removes it. 400 `setting_not_allowed`, 409 `mfa_enroll_first`. Audited `auth-policy.unit-updated`. |
| `GET /v1/access/auth-policy/platform` | operators, `Access.managePlatformAuthPolicy` | The platform rule. |
| `PUT /v1/access/auth-policy/platform` | operators, `Access.managePlatformAuthPolicy`, recent sign-in | `{ requireMfa }` for every tenant. 400 `setting_not_allowed`, 409 `mfa_enroll_first`. Audited `auth-policy.platform-updated`. |

Only users may call these, never while impersonating.

## Limits

- With `AUTH_MFA=off`, nobody can enroll, so nobody is required to.
- If a change cannot be published to the other instances (Redis is away), they apply the old policy for up to a minute.

## Remove it

`pnpm module:remove auth-policy` is a dry run. Nothing must go first, and the environment's limits then apply alone. See [removing a module](../../../../../docs/removing-a-module.md).
