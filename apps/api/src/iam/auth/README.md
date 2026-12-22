# iam/auth

Who is calling. Sign-in with a password, the session cookie, access tokens
(JWT) and API keys, built on @nestjs/authentication. Every request gets one
principal (`principal.ts`): a user, an API client, a delegated principal a
module declares, or none; the system principal is for jobs only and the
guard refuses it on a request.

## In a module

- **Routes need credentials by default.** `@Public()` opens one.
  `@CurrentUser() user: RequestPrincipal` reads the principal (the
  signed-in user's `tenantId` is already the request's tenant).
- **Narrow a route:** `@UserOnly()`, `@ClientOnly()`,
  `@RecentAuthentication({ maxAgeMinutes? })` (403
  `reauthentication_required`), `@OperatorOnly()` (members of the
  operators' tenant), `@RequiresSwitch('auth.impersonation',
'IMPERSONATION')` (404 `feature_off`), `@UserThrottle()` (this route's
  limit per caller, in place of RATE_LIMIT_PER_CALLER a minute, which every
  route has, or of an API client's own `rateLimitPerMinute`),
  `@AddressThrottle()`, `@DuringOnboarding()`, `@DuringMfaEnrollment()`.
- **A session checked outside a request** (a realtime socket's, at its
  deadline): `SessionLifetime.endsAt(session, user)` is when it ends unless
  used again (an impersonation: the environment's limits or its own end),
  `SessionAuth.revalidate(session, host)` is the request's check, read
  only (the account, the membership, the tenant's limits, an
  impersonation's rules). What the global guards ask next:
  `onboardingPending(user)`, `AuthPolicy.mfaEnrollmentRequired(user)`,
  `SignInGates.admits(user, session)`.
- **Tests:** `test/auth.ts`: `authModules()`, `createUser`, `signIn`,
  `signedInUser`, `accessTokenFor`, `apiClient`.

```ts
const app = await bootModules(...authModules(), NotesModule);
const { headers } = await signedInUser(app);
await app.inject({ method: 'GET', url: '/v1/notes', headers });
```

## Delegated principals

A caller the app keeps no account for (a customer's end user, a kiosk, a
device), with a short-lived token a module issues on behalf of an API
client (`delegated-principal.ts`). The module brings its own verifier, an
@nestjs/authentication `AuthenticationProvider` registered with
`AuthenticationRegistry` at an `order` of its own, that returns
`delegatedPrincipal(type, { subject, name, tenantId, clientId })`, and
declares the type on it. Provider order matters because user JWT sign-in
(`JwtAuth`, order `100`) ends the chain with 401 on any `Authorization:
Bearer` JWT it cannot verify:

- `SessionAuth` (`0`): `__Host-sid` cookie.
- `ApiKeyAuth` (`1`): `sk_…` API keys (`API_KEY_PREFIX`, api-keys.ts; ignores other Bearer tokens).
- Custom `Authorization: Bearer` providers: register **before `100`** (e.g.
  `10`, returning `null` for tokens they do not own), or **before `0`** (e.g.
  `-1`) when a browser page sends both a session cookie and a custom Bearer
  token on the same request.
- `JwtAuth` (`100`): user access-token JWTs (catch-all for Bearer).
- Custom-header providers (e.g. `x-kiosk-token`): any unused order (`10` or
  `> 100`).

```ts
@Injectable()
@DelegatedPrincipals({ type: 'kiosk' }) // anyone?: false, tenantRoom?: false
export class KioskTokenAuth extends AuthenticationProvider<RequestPrincipal> { … }

@Get('menu')
@AllowDelegated('kiosk')
@Can(KioskPolicy, 'read') // the module's own policy decides
menu(@CurrentUser() kiosk: RequestPrincipal) { … }
```

- **Reaches** only the routes that name its type (`@AllowDelegated()`):
  PrincipalGuard answers 403 `delegated_principal_refused` anywhere else,
  `@Can.Anyone()` routes included, before any policy runs. `anyone: true`
  in the declaration opens `@Can.Anyone()` routes too (never another
  module's `@Can()` route). A type nobody declares, or an id not
  `<type>:<subject>`, is a 401 `delegated_principal_undeclared`.
- **Holds no role:** AccessService gives it no permission (every list
  filter matches nothing); settings' targeting rules match nobody; it is
  never an operator.
- **Its tenant** is its client's: the request enters it as for anyone.
- **Audit:** the actor is `delegated:<type>:<subject>`, labelled
  `<name> (for client:<id>)`.
- **Rate limit:** per caller, as a user's (RATE_LIMIT_PER_CALLER).
- **Realtime:** a socket it opens joins its own room, not the tenant's,
  unless the declaration says `tenantRoom: true` (modules/realtime).
- **The module's job:** issuing the token, keeping it short-lived, and
  refusing it once the client is inactive (the verifier runs on every
  request). `test/fixtures/delegated` is a working example.

## Extending it (no registry, no forRoot options)

Events (`auth.events.ts`, @nestjs/event-emitter, `emitAsync`):
`auth.signed-in`, `auth.sign-in-failed`, `auth.session-ended`,
`auth.token-session-ended`, `auth.token-session-replaced`,
`auth.client-ip-denied`. iam/audit listens; auth never imports it. A sign-in
has an id (`signInOf()`): a browser session's `metadata.sid`, which its
rotations keep, or a token family's `sid` claim, which a step-up replaces
(`auth.token-session-replaced`, `{ from, to }`). `auth.session-ended` carries
it as `sid` once no session of it is left, and `auth.token-session-ended` when
a family is revoked, so what a sign-in registered (a push device) can go with
it; the prune job announces the sign-ins it ends, once per batch
(`auth.sign-ins-ended`, `{ sids }`).
`auth.password-verified` (in process, the
password's SHA-1, never the password): iam/account re-checks it against
breaches.
`auth.policy-changed` (`{ tenantId }`, null for every tenant; `emit()` once
the change committed): the module that keeps a rule about who may act in a
tenant, or for how long, says it changed; modules/realtime then judges the
open sockets again.

Discovery decorators (DiscoveryService, put on one provider of yours):

- `@AuthPolicySource()`: a tenant's `requireMfa`, `sessionIdleMinutes`,
  `sessionMaxHours` (only shorter than the environment's),
  `passwordMinLength`, `passwordHistory` and `allowsBreakGlass`
  (iam/auth-policy). `AuthPolicy.assertPasswordLength(password, path,
owner)` is the 400 `password_too_short` every route that sets a
  password calls.
- `@WhoAmIPart({ avatarUrl: z.string().nullable() })` (`who-am-i.ts`):
  keys, with their Zod schemas, a provider's `whoAmI({ user, session })`
  adds to `GET /v1/auth/me`; `@SignInMethodsPart({ signUp: z.boolean() })`:
  keys its `signInMethods()` adds to `GET /v1/auth/methods`. A key declared
  twice fails the boot. The OpenAPI document types both answers from the
  parts' schemas (`declaredShape()`, core/http/openapi.ts).
- `@HostTenantResolver()`: `tenantOfHost(host)` for tenants' own domains.
- `@ImpersonationRules()` (`impersonation.ts`): `mayImpersonate(actor,
target)`, who may act as whom (iam/impersonation). SessionAuth asks it, in
  the impersonation's tenant, on every request of a running one; without
  one, an impersonation session is refused.
- `@BreakGlassGrantSource()` (`break-glass-session.ts`): `open(user,
grantId, request)` checks a request naming a grant (`Break-Glass`
  header, iam/break-glass); PrincipalGuard then enters the grant's tenant
  read only and sets `user.breakGlass`. Without one, the header is a 403
  `break_glass_invalid`.
- `@ReauthenticationMethods()`: more ways back for a 403
  `reauthentication_required` (passkeys, MFA).
- `@AuthenticationOptionsPart(ctx => options)`: a slice of
  @nestjs/authentication's options (a duplicate key fails the boot).

- `@SignInGate()` (`sign-in-gate.ts`): a tenant's say in a password or
  passkey sign-in, `signInTenant(user, method)` and
  `assertSignInTenant(user, tenantId, method)` (iam/sso's "SSO required":
  403 `sso_required`), and `admits(principal, session)`, whether a session
  already open may act. Password sign-in here and account's token, passkey
  and native sign-ins ask it through `SignInGates`, as a realtime connection
  does. `@WithoutSso()` marks
  the routes a session refused by "SSO required" still reaches (sign-out,
  the tenants list and switch, an invitation's acceptance, signing out
  everywhere); the module that enforces the rule reads it.

At most one provider each for the policy, host resolver, sign-in gate,
break-glass grants and impersonation rules (two fail the boot). None means the environment's limits, no tenant
domains, and sign-ins in the last chosen tenant.

## Routes

`POST /v1/auth/sign-in`, `POST /v1/auth/sign-out`; `GET /v1/auth/me`
(the user, the tenant, `mfaEnrollmentRequired`, `onboardingRequired`, the
session's lifetime, then the parts: iam/account adds `mfaEnabled`,
`hasPassword`, `authentication`, `can`), reachable during MFA enrollment,
onboarding, maintenance and "SSO required"; `GET /v1/auth/methods`
(public: `password`, then the parts).

A password sign-in (this one and account's `POST /v1/auth/token`) is limited
to 5 tries per email and address and 20 per email in 15 minutes
(`PasswordSignInThrottle()`), and to 30 failed ones a minute per address
whatever the emails (`PasswordSignIn`, in Redis): past either, 429
`rate_limited` with `Retry-After`. A success never counts toward the 30.

## Guard order

Throttling, then `PrincipalGuard` (authenticates, refuses the system
principal, enters the user's tenant, or a break-glass grant's read only), `MfaEnrollmentGuard`,
`OnboardingGuard`, then authorization: each needs the principal before it.

## Jobs

`SessionPruneJob` (`session-prune.job.ts`): every hour at :25 UTC, on one
instance (@nestjs/locks), deletes expired sessions and refresh-token
families, 5000 rows a statement; no session's end is announced (an expired
one authenticates nothing already), only the sign-ins that ended with them
(`auth.sign-ins-ended`). An API key's `lastUsedAt` is written at
most once a minute: a request whose key row shows a use within the minute
writes nothing, and the write itself is conditional, for instances racing.

## Variables

`auth.config.ts`: `SESSION_IDLE_MINUTES` (120), `SESSION_MAX_HOURS` (12),
`SESSION_COOKIE_SECURE` (on), `JWT_SECRET` (unset: a key kept in core/secrets),
`API_CLIENTS` (on), `IMPERSONATION` (off), `REAUTHENTICATION_MAX_AGE_MINUTES` (10),
`OPERATOR_TENANT` (the operators' tenant slug; unset with TENANCY=multi
means nobody is an operator).

## Tests

Unit specs next to the code; `auth.e2e-spec.ts`, `user-throttle.e2e-spec.ts`
(the limit per caller, an API client's own),
`test/fixtures/delegated/test-kiosks.e2e-spec.ts` (delegated principals),
`drizzle-authentication.store.e2e-spec.ts` (the package's store contract,
the prune job),
`single-tenant.e2e-spec.ts`.
