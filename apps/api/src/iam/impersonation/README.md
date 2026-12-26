# Impersonation

An administrator acts as a member, for support. It is off unless you set `IMPERSONATION=on`.

## What it does

- **The administrator's session is replaced** by one of the member's that records who is behind it. Stopping gives them their own back, in the tenant it began in.
- **Every audit entry meanwhile reads** `admin@… as user@…`. Start and stop are audited `user.impersonation-started` and `user.impersonation-stopped`.
- **Never** oneself, nested, an administrator, another tenant's member, or someone holding what you couldn't grant.
- **Never a recent sign-in,** so sensitive routes refuse it. Access administration and the person's account routes refuse it too.
- **The rule is checked on every request.** The next request is a 401, and the person's sockets end, when any of these happens:
  - `IMPERSONATION_TTL_MINUTES` pass.
  - `IMPERSONATION` is turned off.
  - Either membership ends.
  - The administrator loses `Access.impersonate`.
  - The member gains the Administrator role or anything the administrator couldn't grant.

## Use it

Grant `Access.impersonate` to a role, then call from a signed-in browser session:

```http
POST /v1/access/users/{id}/impersonate
```

The response is a 204 with the new session cookie. Stop with `POST /v1/auth/impersonation/stop`.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/access/users/{id}/impersonate` | `Access.impersonate`, a session, a recent sign-in | act as this member |
| `POST /v1/auth/impersonation/stop` | the impersonating session | get your own session back |

- Start refuses: 404 (not a member of this tenant), 403 `administrator_not_impersonated`, 403 `authority_required`, 409 `impersonating_yourself`, 409 `already_impersonating`.
- Stop refuses: 409 `not_impersonating`.
- With `IMPERSONATION=off`, both answer 404 `feature_off`.
- Neither is available to the AI assistant.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `IMPERSONATION_TTL_MINUTES` | `60` | How long one impersonation lasts, whatever its activity. At most 480. |

`IMPERSONATION` itself is [iam/auth](../auth/README.md)'s setting.

## Limits

- Browser sessions only. API keys and access tokens cannot start or stop it.
- It starts with the administrator's second factor, but not their sign-in time.

## How it works

`SessionAuth` (iam/auth) checks each impersonating request and asks this module's `@ImpersonationRules()` provider again. Without this module, no impersonating session works.

## Remove it

`pnpm module:remove impersonation` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
No other module imports it. Edit the web app files the command names (the button and the banner) by hand.
