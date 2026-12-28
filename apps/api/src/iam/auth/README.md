# Authentication

Who is calling. This module does password sign-in, the session cookie, access tokens (JWT) and API keys, on `@nestjs/authentication`.

## What it does

- **Every route needs credentials by default.** `@Public()` opens one.
- **One principal per request** (`principal.ts`): a user, an API client, a delegated principal a module declares, or none.
- **Never the system principal.** It is for jobs only, and a request that claims it is refused (401 `system_principal_refused`).
- **A user's tenant is the request's tenant**, entered before anything queries.
- **Password sign-in is throttled** per email and address, per email and per address (see [Limits](#limits)).
- **Verify first.** A password set before its address was proved (a self sign-up) signs nobody in until the address is.
- **An unknown email and a wrong password look the same:** same answer, same time.
- **Guards run in order:** rate limit, authentication, per-caller limit, two-factor enrollment, onboarding, then authorization.
- **Break-glass** (`Break-Glass` header, iam/break-glass): the request enters the grant's tenant read only. It is refused (403 `break_glass_invalid`) without a signed-in user, a grant source or a valid grant.
- **Sessions are pruned** every hour at :25 UTC, on one instance: expired sessions and refresh-token families, 5000 rows a statement. No session's end is announced, only `auth.sign-ins-ended`.
- **Read on every request:** the session, the account and its membership. An ended session or a deactivated account stops at once.
- **Kept in memory for up to a minute** (`PolicyCache`): the tenant's sign-in policies. A change applies from the next request, on every instance.
- **An API key's `lastUsedAt`** is written at most once a minute.

How a request's credential becomes its principal:

```mermaid
flowchart LR
    R[Request] -->|session cookie| U[User]
    R -->|"Bearer sk_…"| K[API client]
    R -->|"a module's token"| D["Delegated<br/>principal"]
    R -->|other Bearer JWT| U
    U --> T["Enters its<br/>tenant"]
    K --> T
    D --> T
```

## Use it

In a feature's controller:

```ts
import { CurrentUser, Public } from '@nestjs/authentication';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { RecentAuthentication } from '../../iam/auth/recent-authentication.js';
import { UserOnly } from '../../iam/auth/user-only.decorator.js';

@Public()
@Get('status')
status() {}

@UserOnly() // a session cookie or an access token; an API key does not count
@RecentAuthentication() // 403 reauthentication_required when the sign-in is old
@Post('payouts')
pay(@CurrentUser() user: RequestPrincipal) {}
```

Other decorators that narrow a route:

| Decorator | Effect |
|---|---|
| `@ClientOnly()` | API clients only. `@CurrentClient()` reads the client. |
| `@RecentAuthentication({ maxAgeMinutes })` | A shorter window than `REAUTHENTICATION_MAX_AGE_MINUTES`. Never while impersonating. API clients are not checked. |
| `@OperatorOnly()` | Members of the operators' tenant only (403 `operator_required`). |
| `@RequiresSwitch('auth.impersonation', 'IMPERSONATION')` | 404 `feature_off` while the switch is off. |
| `@UserThrottle({ limit, ttl })` | This route's limit per caller, instead of the default and of an API client's own `rateLimitPerMinute`. `when` picks the requests it holds for. |
| `@AddressThrottle({ name, limit, ttl })` | A limit per address, shared by the routes of one `name`. |
| `@DuringOnboarding()`, `@DuringMfaEnrollment()` | Reachable while onboarding or enrollment is pending. |
| `@WithoutSso()` | Reachable by a session that "SSO required" refuses. |

In an e2e test, `test/auth.ts` gives `authModules()`, `createUser`, `signIn`, `signedInUser`, `accessTokenFor` and `apiClient`:

```ts
const app = await bootModules(...authModules(), InvoicesModule);
const { headers } = await signedInUser(app);
await app.inject({ method: 'GET', url: '/v1/invoices', headers });
```

A browser signs in like this:

```http
POST /v1/auth/sign-in
{ "email": "ana@acme.com", "password": "correct horse battery staple" }
```

The answer is `{ "signedIn": true, "mfaRequired": false }` and a session cookie. With two-factor on, `mfaRequired` is `true` until `POST /v1/auth/mfa/verify` (iam/account).

## Delegated principals

A delegated principal is a caller the app keeps no account for: a customer's end user, a kiosk, a device. A module issues it a short-lived token on behalf of an API client. `test/fixtures/delegated` is a working example.

The module writes its own verifier, an `AuthenticationProvider` registered with `AuthenticationRegistry`. It returns `delegatedPrincipal(type, { subject, name, tenantId, clientId })` and declares the type:

```ts
@Injectable()
@DelegatedPrincipals({ type: 'kiosk' }) // anyone?: false, tenantRoom?: false
export class KioskTokenAuth extends AuthenticationProvider<RequestPrincipal> { … }

@Get('menu')
@AllowDelegated('kiosk')
@Can(KioskPolicy, 'read') // the module's own policy decides
menu(@CurrentUser() kiosk: RequestPrincipal) { … }
```

Give the provider an `order`. It matters because user JWT sign-in ends the chain with a 401 on any `Authorization: Bearer` JWT it cannot verify.

| Provider | Order | Reads |
|---|---|---|
| `SessionAuth` | `0` | The `__Host-sid` cookie. |
| `ApiKeyAuth` | `1` | `sk_…` API keys (`API_KEY_PREFIX`). It ignores other Bearer tokens. |
| `JwtAuth` | `100` | User access tokens: every other Bearer. |

- **A custom `Authorization: Bearer` provider** registers before `100` (for example `10`) and returns `null` for tokens it does not own.
- **Use an order before `0`** (for example `-1`) when a browser page sends a session cookie and your Bearer token together.
- **A custom header** (for example `x-kiosk-token`) takes any unused order.

What the principal may do:

- **It reaches only routes that name its type** (`@AllowDelegated()`). Anywhere else is 403 `delegated_principal_refused`, `@Can.Anyone()` routes included, before any policy runs.
- **The OpenAPI document** gives those routes the scheme `<type>-token`, a bearer token. For another credential, set `components.securitySchemes['<type>-token']` through `openApiAdditions.document` (`core/http/openapi.ts`).
- **`anyone: true`** in the declaration also opens `@Can.Anyone()` routes. It never opens another module's `@Can()` route.
- **An undeclared type**, or an id that is not `<type>:<subject>`, is 401 `delegated_principal_undeclared`.
- **It holds no role.** Every list filter matches nothing, settings' targeting rules match nobody, and it is never an operator.
- **Its tenant** is its client's.
- **Audit** shows the actor `delegated:<type>:<subject>`, labelled `<name> (for client:<id>)`.
- **Rate limit** is per caller, as a user's.
- **A realtime socket** it opens joins its own room, not the tenant's, unless `tenantRoom: true`.
- **Your module** issues the token, keeps it short-lived, and refuses it once the client is inactive. The verifier runs on every request.

## Extension points

There is no registry and no `forRoot` option. Put a discovery decorator on one provider of yours.

| Decorator | Gives auth |
|---|---|
| `@AuthPolicySource()` | A tenant's `requireMfa`, `sessionIdleMinutes`, `sessionMaxHours` (only shorter than the environment's), `passwordMinLength`, `passwordHistory`, `allowsBreakGlass` (iam/auth-policy). |
| `@WhoAmIPart({ avatarUrl: z.string().nullable() })` | Keys your `whoAmI({ user, session })` adds to `GET /v1/auth/me`. |
| `@SignInMethodsPart({ signUp: z.boolean() })` | Keys your `signInMethods()` adds to `GET /v1/auth/methods`. |
| `@HostTenantResolver()` | `tenantOfHost(host)`, for tenants' own domains. |
| `@ImpersonationRules()` | `mayImpersonate(actor, target)` (iam/impersonation). Asked on every request of a running impersonation. Without one, an impersonation session is refused. |
| `@BreakGlassGrantSource()` | `open(user, grantId, request)` (iam/break-glass). |
| `@ReauthenticationMethods()` | More ways back after a 403 `reauthentication_required`. |
| `@AuthenticationOptionsPart(ctx => options)` | A slice of `@nestjs/authentication`'s options. |
| `@SignInGate()` | A tenant's say in a sign-in: `signInTenant`, `assertSignInTenant` (403 `sso_required`) and `admits(principal, session)` for open sessions (iam/sso). |

- **At most one provider** each for the policy, host resolver, sign-in gate, break-glass grants and impersonation rules. Two fail the boot.
- **Duplicates fail the boot** for a who-am-I or sign-in-methods key, and for an authentication option.
- **Without a provider**, the environment's limits apply, there are no tenant domains, and a sign-in lands in the last chosen tenant.
- **`AuthPolicy.assertPasswordLength(password, path, owner)`** is the 400 `password_too_short` every route that sets a password calls.

Events (`auth.events.ts`, `@nestjs/event-emitter`). iam/audit listens; auth never imports it.

- `auth.signed-in`, `auth.sign-in-failed`, `auth.client-ip-denied`.
- `auth.session-ended` carries the sign-in's `sid` once no session of it is left. `auth.token-session-ended` fires when a token family is revoked.
- `auth.token-session-replaced` (`{ from, to }`): a step-up replaced a token family's `sid`. A browser session keeps its `sid` through rotations (`signInOf()`).
- `auth.sign-ins-ended` (`{ sids }`): the prune job's, once per batch. Use these to drop what a sign-in registered, such as a push device.
- `auth.password-verified` (in process): carries the password's SHA-1, never the password. iam/account checks it against breaches.
- `auth.policy-changed` (`{ tenantId }`, null for every tenant): emit it once your change commits. modules/realtime then judges open sockets again.

To check a session outside a request (a realtime socket), use `SessionLifetime.endsAt(session, user)` and `SessionAuth.revalidate(session, host)`. Then ask what the global guards ask: `onboardingPending(user)`, `AuthPolicy.mfaEnrollmentRequired(user)`, `SignInGates.admits(user, session)`.

## Routes

| Route | Who | Does |
|---|---|---|
| `POST /v1/auth/sign-in` | public | Password sign-in; sets the session cookie. 401 wrong credentials, 403 `sso_required`, 429 `rate_limited`, plus bot check codes. |
| `POST /v1/auth/sign-out` | signed in | Ends this browser's session (401 without one). |
| `GET /v1/auth/me` | users | The user, the tenant, `mfaEnrollmentRequired`, `onboardingRequired`, the session's lifetime, and modules' parts. Reachable during enrollment, onboarding, maintenance and "SSO required". |
| `GET /v1/auth/methods` | public | How one may sign in: `password`, plus modules' parts. |

## Settings

| Variable | Default | Does |
|---|---|---|
| `SESSION_IDLE_MINUTES` | `120` | A browser session ends after this long without a request. A tenant may only shorten it, which then also ends its idle token families. |
| `SESSION_MAX_HOURS` | `12` | A session ends this long after sign-in. A tenant may only shorten it, which then also limits its token families. |
| `SESSION_COOKIE_SECURE` | `on` | Off only for plain HTTP on a host other than localhost; the cookie is then `sid`, not `__Host-sid`. |
| `JWT_SECRET` | a key made once and kept in the database | Signs access tokens (HS256, at least 32 bytes). |
| `API_CLIENTS` | `on` | Off: an API key gets 401 and the client routes answer 404 `feature_off`. |
| `IMPERSONATION` | `off` | Off: impersonating sessions end at their next request and the start routes answer 404 `feature_off`. |
| `REAUTHENTICATION_MAX_AGE_MINUTES` | `10` | How long a sign-in counts as recent. |
| `OPERATOR_TENANT` | none | The operators' tenant slug. Unset with several tenants: nobody is an operator. |

## Limits

- **Password sign-in** (here and `POST /v1/auth/token`): 5 tries per email and address, and 20 per email from all addresses, in 15 minutes.
- **Also 30 failed sign-ins a minute per address**, whatever the emails. Past any limit: 429 `rate_limited` with `Retry-After`. A success never counts toward the 30.
- **Per email limit:** past it, that address's owner is refused too until the window ends.
- **Every route** has a limit of its own per address, then per signed-in caller (`RATE_LIMIT_PER_CALLER` a minute, or an API client's own).
- **First administrator:** routes without `@DuringOnboarding()` answer 403 `onboarding_required` until the placeholder email and generated password are replaced.
- **Required two-factor:** routes without `@DuringMfaEnrollment()` answer 403 `mfa_enrollment_required`. API clients and impersonations are never held.

## Remove it

`pnpm module:remove auth` is a dry run, and it refuses: nearly every other module uses this one. Keep it. See [removing a module](../../../../../docs/removing-a-module.md).
