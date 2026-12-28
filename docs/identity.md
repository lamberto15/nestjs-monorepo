# Identity and access

How accounts, tenants, roles and sign-in fit together, and which module in `apps/api/src/iam` owns each. Read it before you add to sign-in or permissions. Each module's README has its routes, variables and extension points.

## Account, membership, unit membership

```mermaid
flowchart TD
  A["Account"] -->|"has"| M["Membership"]
  M -->|"in one"| T["Tenant"]
  M -->|"is granted"| R["Roles"]
  M -->|"has"| U["Unit membership"]
  U -->|"in one"| O["Organizational unit"]
```

| Thing | Is | Owner |
| --- | --- | --- |
| **Account** (`users`) | One per email address, across all tenants: name, password hash, language, time zone, whether the address is verified. | [iam/auth](../apps/api/src/iam/auth/README.md) |
| **Membership** (`memberships`) | An account's place in one tenant, active or not. It lets the account act there. | [iam/auth](../apps/api/src/iam/auth/README.md) |
| **Role** | A set of permissions, granted to memberships and API clients. | [iam/access](../apps/api/src/iam/access/README.md) |
| **Organizational unit** | A division, department or team in a tenant's tree. | [iam/organization](../apps/api/src/iam/organization/README.md) |
| **Unit membership** (`organizational_unit_memberships`) | A membership's place in a unit, as member or lead, with dates. Ended ones are kept as history. | [iam/organization](../apps/api/src/iam/organization/README.md) |

- A tenant's administrator changes the membership, not the account. The account is its owner's. The exceptions: the operator CLI resets a password or two-factor, and SCIM deactivates an account.
- Deactivating a **membership** removes access to one tenant.
- Deactivating the **account** removes access everywhere.

## Tenants

A tenant is a customer. Its rows are seen and written only in its scope. [How tenants are kept apart](tenancy.md) explains the wall and `TENANCY=multi|single`.

[iam/tenants](../apps/api/src/iam/tenants/README.md) owns the life of a tenant:

- sign-up;
- the list of your tenants (`GET /v1/auth/tenants`) and the switch (`POST /v1/auth/tenant`);
- the operators' routes under `/v1/tenants`;
- deactivation, and deletion after a grace period;
- a tenant's own domains (`/v1/branding/domains`).

**The operators' tenant** is the one `OPERATOR_TENANT` names. Its members are the operators of the deployment, and `@OperatorOnly()` routes need one.

- With `TENANCY=multi` and no `OPERATOR_TENANT`, nobody is an operator.
- That tenant keeps its slug, and no other tenant gets it.

## Sign-in methods

[iam/auth](../apps/api/src/iam/auth/README.md) owns the session and the principal (who is calling). [iam/account](../apps/api/src/iam/account/README.md) owns the methods. `GET /v1/auth/methods` tells a page which are on.

| Method | Routes |
| --- | --- |
| Password | `POST /v1/auth/sign-in`, `/v1/auth/password`; email verification under `/v1/auth/email` |
| Passkeys | `/v1/auth/passkeys` |
| Magic links | `/v1/auth/magic-link` |
| Google, Microsoft, GitHub (OpenID Connect, OAuth) | `/v1/auth/oidc/:provider/login`; linked identities under `/v1/auth/identities` |
| Enterprise single sign-on ([iam/sso](../apps/api/src/iam/sso/README.md)) | `/v1/sso`, `/v1/auth/sso` |
| Two-factor (MFA): enrol, confirm, recovery codes, verify | `/v1/auth/mfa` |
| Re-authentication | `/v1/auth/reauthenticate` |

- **Enterprise SSO** gives a tenant its own OIDC, OAuth and SAML connections, verified email domains and "SSO required".
- **Two-factor** can be required by a tenant or a unit (see [Auth policy scopes](#auth-policy-scopes)).
- **Re-authentication:** a route marked `@RecentAuthentication()` asks for a recent sign-in.
- **Bots:** you can protect a public sign-in route (see [Bot protection](#bot-protection)).

## Sessions and tokens

| Caller | Gets |
| --- | --- |
| Browser | A session cookie. |
| Mobile app, CLI | A short-lived JWT access token and a single-use refresh token (`/v1/auth/token`: exchange, refresh, revoke). |

- `GET /v1/auth/sessions` lists a person's sessions.
- `DELETE /v1/auth/sessions/:id` ends one.
- `POST /v1/auth/sign-out-everywhere` ends all.
- The environment sets idle and maximum lifetimes. A tenant can only shorten them.

For what a request sends, see [credentials](api-conventions.md#credentials).

## API clients and keys

A system that calls the API is an **API client** ([iam/api-clients](../apps/api/src/iam/api-clients/README.md), `/v1/access/clients`). It belongs to a tenant and has:

- roles;
- one or more keys (`sk_<id>_<secret>`), each shown once, with rotation and a grace period;
- optionally, an address allowlist;
- optionally, one organizational unit it is limited to (a reseller's key sees only its customer's records);
- optionally, its own [rate limit](api-conventions.md#rate-limits) (`rateLimitPerMinute`).

`API_CLIENTS=off` turns the routes off. [iam/auth](../apps/api/src/iam/auth/README.md) is what lets a key in.

## Delegated principals

A **delegated principal** is a caller the app keeps no account for: a customer's end user, a kiosk, a device. A module issues it a short-lived token on behalf of an API client. It has `kind: 'delegated'`, the module's `type`, and the key `delegated:<type>:<subject>`.

The template ships the extension point, not such a module. A module:

1. writes its own verifier (an `@nestjs/authentication` provider) and declares the type with `@DelegatedPrincipals({ type })`;
2. names the type on its routes with `@AllowDelegated(type)`, where its own policies decide.

By default the principal:

- reaches no other route (403 `delegated_principal_refused`, `@Can.Anyone()` routes included);
- holds no role, joins no tenant-wide realtime room and is no operator.

The declaration can open `@Can.Anyone()` routes (`anyone: true`) and the tenant room (`tenantRoom: true`). The principal is audited as itself, labelled with its client, and rate limited per caller. Details: [iam/auth](../apps/api/src/iam/auth/README.md#delegated-principals).

## Roles, permissions, conditions, field permissions

[iam/access](../apps/api/src/iam/access/README.md), under `/v1/access` (`catalog`, `roles`, `users`, `principals`).

- **Permission:** an action on a subject (`Note.update`), with optional **conditions** and **fields**.
- **Condition** (`mine`, `inMyUnits`, ...): written once as column and value data. It checks one record and becomes the SQL filter of a list, so the two can't disagree.
- **Field permission** (`sensitive`): hides or protects a field. The response is redacted, and a list refuses a filter or sort on a field you may not read.
- **Role:** a set of permissions that administrators edit. You may grant only what you hold, and remove from a role only what you hold.
- **Declaring:** a module declares permissions next to its code (`definePermissions`) and registers them with `AccessModule.forFeature()`. Routes use `@Can()`. Permission texts come from the module's `i18n` files.
- **CASL** runs inside `access.service.ts` only.
- **Jobs** run as a system principal with only the permissions their `defineSystemJob()` declares.

## Organizational units

A tenant's tree of divisions, departments and teams, with dated memberships: [iam/organization](../apps/api/src/iam/organization/README.md), `/v1/access/organizational-units`.

- **Unit conditions** (`inMyUnits`, `inMyUnitsAndBelow`, `inMyUnitsAndAbove`, `inUnitsILeadAndBelow`) limit a permission to records of your units.
- **A record feature's records** carry their creator's unit. With `unit: 'fromRequest'` they carry the unit a create names, where you may create ([modules/records](../apps/api/src/modules/records/README.md)).
- **An API client limited to a unit** reads and writes that unit's records only, and never changes what a subject declares `tenantWide`, such as business calendars.
- **Units the identity provider manages** through SCIM can't be changed by hand.
- **Pickers:** [modules/people](../apps/api/src/modules/people/README.md) lists people and units.

## Invitations

An administrator invites an address, or prepares a member, with roles and units. The person accepts with a one-time link. Inviting reveals nothing about existing accounts.

[iam/invitations](../apps/api/src/iam/invitations/README.md): `/v1/access/users`, `/v1/access/invitations`, `POST /v1/auth/invitations/accept`.

## SCIM

A tenant's identity provider can provision users and groups over SCIM 2.0 at `/v1/scim`, with an API client key holding `Access.provisionScim`. SCIM users are deactivated, never deleted. It lives in [iam/sso](../apps/api/src/iam/sso/README.md#scim).

## Impersonation and break-glass

| | [Impersonation](../apps/api/src/iam/impersonation/README.md) | [Break-glass](../apps/api/src/iam/break-glass/README.md) |
| --- | --- | --- |
| Who | An administrator acts as a member, for support. | An operator reads a tenant that never invited them. |
| Route | `POST /v1/access/users/:id/impersonate` | `/v1/tenants/:id/break-glass` |
| Needs | `IMPERSONATION=on` and a recent sign-in. | A reason. |
| Limits | Never an administrator, never across tenants. | Time-limited and read-only. A tenant can opt out. |
| Use | The session acts as the member. | Each request names the grant in the `Break-Glass` header. |

- Impersonation ends as soon as its rules no longer hold. Every request checks them.
- Both are audited, and the tenant's administrators are told of a break-glass (with modules/notifications).

## Auth policy scopes

[iam/auth-policy](../apps/api/src/iam/auth-policy/README.md), `/v1/access/auth-policy`: a tenant's minimum password length and history, session lifetimes, whether break-glass is allowed, and two-factor.

Two-factor can be required at three scopes:

- **platform:** operators set it for every tenant;
- **tenant**;
- **organizational unit:** it also reaches the units below.

The environment is always the ceiling: a tenant can be stricter, never looser.

## Audit

- [iam/audit](../apps/api/src/iam/audit/README.md) writes who did what, in which tenant (`AuditService.record()`).
- [iam/audit-log](../apps/api/src/iam/audit-log/README.md) serves it to whoever has `Access.readAudit`: `GET /v1/access/audit` and `GET /v1/access/sign-ins`.
- A daily job removes entries older than `AUDIT_RETENTION_DAYS`.

## Legal holds

A hold keeps a record, or every record of a subject, from deletion, retention rules and purges until it is released: [iam/holds](../apps/api/src/iam/holds/README.md), `/v1/legal-holds`. A module that deletes a record calls `LegalHoldsService.assertNotHeld()`.

## Personal data export and account deletion

[iam/personal-data](../apps/api/src/iam/personal-data/README.md), most of it under `/v1/account`:

- **Deletion:** a person asks, and after a grace period a nightly job anonymises the account.
- **Consents.**
- **People without an account** (a phone number, an email address): erased with `POST /v1/personal-data/erasures`, for each kind a module declares with its normalizer (`@ExternalPersonalData()`).
- **Copy of their data:** requested at `POST /v1/account/export` ([modules/data-transfer](../apps/api/src/modules/data-transfer/README.md)).

A module that holds data about a person marks a provider `@PersonalData()`. Deletion and the copy both walk those sections. Erased data can linger in queues, dead letters and workflows: see [how long](../apps/api/src/iam/personal-data/README.md#how-long-erased-data-lingers).

## Bot protection

A public route takes `@Captcha()`. The guard then asks for a Cloudflare Turnstile token, always or after repeated failures. Native apps use app attestation instead. `GET /v1/auth/captcha` tells a page whether to show it. See [iam/captcha](../apps/api/src/iam/captcha/README.md).

## Next

- [How tenants are kept apart](tenancy.md).
- [How a request travels](request-lifecycle.md): the order of the guards.
