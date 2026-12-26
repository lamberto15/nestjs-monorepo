# Single sign-on and SCIM

A tenant's own identity provider signs its people in, over OpenID Connect, OAuth 2.0 or SAML, and provisions them over SCIM 2.0. A tenant can also require it.

## What it does

- **Connections** (OpenID Connect, OAuth 2.0, SAML) start off, unless the request says `enabled`. Each sign-in is checked as described in [What is checked](#what-is-checked).
- **Turning a connection off or deleting it** refuses a sign-in under way through it. It also ends the browser sessions and token clients' refresh families signed in through it (`method` claim `sso:<connection id>`). Their access tokens live out their minutes, refused where SSO is required.
- **A sign-in lands on the web app** (`WEB_URL`, else `APP_URL`). A refusal adds `?error=sso_failed`; the reason is in the tenant's audit log (`auth.sign-in-failed`).
- **A first sign-in** links the account of a proved address when it is an active member here. Anyone else is let in only with `jitProvisioning` on (off by default).
- **Roles** come from the connection's default roles and group mappings, granted only within what the mapping's author could grant.
- **Who may set it up:** adding a connection, turning one on, or changing who its provider is needs the ability to grant every role the tenant's members hold and the connection maps (403 `sso_administrator_required`; in practice an administrator). The provider can sign in any member with an address of a verified domain.
- **"Who its provider is"** means its protocol settings: issuer, client, endpoints, keys, claim mapping, groups attribute.
- **Email domains** are proved by a TXT record `_sso-verification.<domain>`, looked up on the `sso` queue (system job `sso`). So is an OpenID Connect connection's discovery document.
- **Domains are checked again every night** (02:25 UTC, one instance). A record that is gone (ENOTFOUND, ENODATA, another value) is verified no more (`sso.domain-suspended`) and loses its sign-in route. A failed lookup changes nothing.
- **SSO required** and **SCIM** have sections of their own below.

A sign-in, from the address to the session:

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    participant I as Identity provider
    B->>A: POST /v1/auth/sso/discover
    A-->>B: loginUrl
    B->>A: GET login
    A-->>B: redirect, with a cookie
    B->>I: signs in
    alt OpenID Connect or OAuth 2.0
        I-->>A: callback with a code
        A->>I: exchange the code
    else SAML
        I-->>A: signed response to the ACS
    end
    A-->>B: session cookie, web app
```

## Use it

As the tenant's administrator:

1. Add a domain, publish the returned TXT record, then verify it.
2. Add a connection (it starts off), then turn it on.
3. Optionally require SSO, and exempt an emergency administrator.

```http
POST /v1/sso/domains
{ "domain": "acme.com" }
```

The sign-in page's "Continue with SSO" posts the typed address to `POST /v1/auth/sso/discover`, then navigates to the returned `loginUrl`.

## SSO required

`PUT /v1/sso/policy { requireSso: true }` needs an enabled connection, and
refuses (`sso_lockout`) unless the administrator asking is exempted, or
signed in through one of the tenant's connections with an address of a
verified domain (their next sign-in asks for both). While it is on, nothing
goes that this needs (409 `sso_lockout`): the last connection on, and what
lets the administrator asking back in, their exemption or, without one, the
connection they are signed in through and the domain of their address. An
exemption (break-glass) needs a confirmed second factor
(`sso_exemption_needs_mfa`; without two-factor in the app, nobody can be
exempted: fail closed), and counts only while it is on: `mfaEnabled` in the
policy says so. A browser session that passed it stays in once it is off, so
that its owner can set up a new phone; signed out before that, as an app is
when it turns it off, they need SSO. Then
every session or token of the tenant not signed in through its own
connection (an enabled one: turned off, it no longer counts) gets 403
`sso_required` on every route save those marked
`@WithoutSso()` (iam/auth: `GET /v1/auth/me`, sign-out, the tenants list and switch, an
invitation's acceptance, signing out everywhere); public routes are
untouched. A password or passkey sign-in asks first (see "How it plugs in").
A break-glass read (iam/break-glass) is judged by the operators' own
tenant's policy, not the tenant it reads.

The nightly check asks nobody: a domain whose record is gone loses its trust
even then, and none of its addresses signs in. An administrator still signed
in, or exempted, publishes the record again and has it checked
(`POST /v1/sso/domains/:id/verify`), or stops requiring SSO. So keep one
exempted: with nobody in, only the server's operator can turn it off, in the
database (`sso_policies`).

## SCIM

Base URL `{APP_URL}/v1/scim`; the token is an API client's key whose role
holds `Access.provisionScim`, and its tenant is the one provisioned. Users
are addresses of the tenant's verified domains: a new account without a
password, or the account of that address. `active: false` (PATCH, PUT) or
DELETE deactivates the membership; with no other active membership left
the account itself is deactivated (`scim_deprovisioned_users` remembers
it was SCIM), and provisioning it again reactivates it. Never deleted.
A `password` (Okta always sends one) is never kept: nobody signs in with it.
Groups are top-level units (type `team`) whose members are provisioned
users; a removed member's unit membership is ended, kept as history, and so
are all of a deleted user's.
Filters: `eq` joined by `and` (scim2-parse-filter). PATCH by scim-patch,
but a group's members by their ids: a removal takes those named in its
`value` (as Microsoft Entra ID sends it) or in `members[value eq "<id>"]`,
nobody with an empty list, everybody with neither.
`excludedAttributes=members` leaves the members out of one group or a list,
as Microsoft Entra ID asks. A list whose groups hold over 50,000 members
together is a 400 `tooMany`, never a shorter page: Okta finds its next page
by adding its `count`, whatever came back.

## What is checked

- **SAML** (@node-saml/node-saml, never a hand-written signature check):
  the Response **and** its assertion must be signed, against the
  connection's certificates (`wantAuthnResponseSigned`,
  `wantAssertionsSigned`), so an encrypted assertion is authenticated
  before it is decrypted. Before all that, an answer that isn't clean XML,
  has a DOCTYPE or HTML in it, or holds or nests far more than a real one
  (2,000 tags) is refused (`response_invalid`), since anyone can post one
  and node-saml could take minutes to read it. That is about 940 groups as
  the values of one attribute, but 470 where each is an attribute of its own,
  as Keycloak sends roles unless its mapper's "Single Role Attribute" is on.
  An encrypted assertion must pass the same once decrypted, before node-saml
  reads it. Then every signature, digest and encryption
  algorithm must be on an allowlist (`saml-algorithms.ts`, read
  with a namespace-aware parser): RSA or ECDSA with SHA-256/384/512,
  SHA-2 digests, AES-CBC or AES-GCM with RSA-OAEP; SHA-1 (which xml-crypto
  still accepts), RSA PKCS#1 v1.5 and 3DES are refused, and anything
  unknown fails closed. Each connection has its own key pair
  (`saml.spCertificate`, RSA-3072, five years, the key in an encrypted
  column): it signs our AuthnRequests (HTTP-Redirect `SigAlg`/`Signature`)
  and decrypts assertions the IdP encrypts to it, both in our metadata;
  `requireEncryptedAssertions` refuses a plain one. Also checked:
  audience (our entity id), `NotBefore`/`NotOnOrAfter` with two minutes of
  clock skew, the assertion's age (ten minutes), and the `Issuer`. SP-
  initiated by default: `InResponseTo` must name a request **this browser**
  started (a cookie bound to it, `__Host-sso_tx`), so another browser's
  assertion is refused (login CSRF). `allowIdpInitiated` accepts
  unsolicited responses, a login-CSRF vector: off by default. Each
  assertion's ID is kept until it expires: a replay is refused. A transient
  NameID is refused (an identity needs a stable subject).
- **OpenID Connect** (openid-client): the authorization code flow with
  PKCE, `state` (the browser's binding) and `nonce`; the ID token's
  signature, `iss`, `aud`, `exp`; `email_verified` must be `true` on a first sign-in.
- **OAuth 2.0** (openid-client, no discovery): the authorization code flow
  with PKCE and `state` (the browser's binding), the configured client
  authentication; one user-info GET, mapped by the connection
  (`oauth2-mapping.ts`): a stable subject, and
  the address vouched for as its `emailVerified` says. No ID token, so
  nothing the provider signed: what is weaker is listed there.
- **No account takeover.** An identity is keyed by the IdP's subject under
  `sso:<connection id>` (never shared between tenants). A first sign-in
  links an existing account only when its address is in a domain the tenant
  verified and the account proved its address (else whoever registered it
  first, with a password of their choosing, would get the person's
  sign-ins); a deactivated account or membership is refused. Every later
  sign-in asks again that the account's address is in a domain the tenant
  still verifies (one that changed hands signs nobody in), and a first
  sign-in's address must be one mail can be sent to. A subject is the same
  person only at one provider, so pointing the connection at another (its
  issuer or entity ID; for OAuth 2.0, the host of the user info or the field
  read as the subject) removes its identities: everyone's next sign-in is a
  first one again. A new secret, certificate or address of the same provider
  removes none.
- **SSRF.** The issuer, its discovery document, keys and token endpoint,
  and an OAuth 2.0 connection's token and user-info endpoints, are
  fetched through `core/http/safe-fetch.ts`: https only, every resolved
  address checked in the socket's own lookup (link-local, metadata,
  private and reserved ranges refused), no redirects, 10 s and 512 KiB.
  `SSO_ALLOW_LOOPBACK=on` (development and tests only) allows `http://` on
  loopback and private networks.
- **Secrets.** The OIDC or OAuth 2.0 client secret is an encrypted column
  (core/encryption: `DATA_ENCRYPTION_KEYS` is required at boot once this module is loaded), never
  answered. Requests' PKCE verifiers and bindings live ten minutes;
  bindings are stored as their SHA-256.
- **The ACS** is a cross-site form POST by design: it is exempt from
  the CSRF check (see "How it plugs in"), signs nobody in, and hands over to `GET
…/saml/complete` (same site, the same browser's binding, two minutes,
  once), which does.

## Routes

| Route | Who | Does |
|---|---|---|
| `GET /v1/sso/connections`, `GET /v1/sso/connections/{id}` | `Access.manageSso` | Connections; never the client secret. |
| `POST /v1/sso/connections` | `Access.manageSso`, recent sign-in | Adds one, off. 403 `sso_administrator_required`, 409 `sso_connection_name_taken`. |
| `PATCH /v1/sso/connections/{id}` | the same | Turns it on or off, rotates secrets. 403 `sso_administrator_required`, 409 `sso_connection_name_taken`, `sso_lockout`. |
| `DELETE /v1/sso/connections/{id}` | the same | Deletes it; linked accounts stay. 409 `sso_lockout`. |
| `POST /v1/sso/connections/{id}/refresh` | `Access.manageSso` | Fetches an OpenID Connect discovery document again. SAML 400; OAuth 2.0 409 `sso_no_discovery`. |
| `POST /v1/sso/saml/metadata` | `Access.manageSso`, recent sign-in | Reads a provider's metadata from its URL; stores nothing. Its signature is not checked: trust is the URL. 422 `saml_metadata_url_refused`, `saml_metadata_unreachable`, `saml_metadata_too_large`, `saml_metadata_invalid`. 10 a minute. |
| `GET /v1/sso/domains`, `POST /v1/sso/domains/{id}/verify` | `Access.manageSso` | Lists; queues a check. |
| `POST /v1/sso/domains` | `Access.manageSso`, recent sign-in | Adds one. 409 `sso_domain_exists`. |
| `DELETE /v1/sso/domains/{id}` | the same | Removes it; its addresses no longer sign in or provision. 409 `sso_lockout`. |
| `GET /v1/sso/policy` | `Access.manageSso` | Whether SSO is required, and who is exempted. |
| `PUT /v1/sso/policy` | `Access.manageSso`, recent sign-in | 409 `sso_connection_required`, `sso_lockout`. |
| `PUT /v1/sso/exemptions/{userId}` | the same | Exempts a member. 404 not active, 409 `sso_exemption_needs_mfa`. |
| `DELETE /v1/sso/exemptions/{userId}` | the same | Ends an exemption. 404, 409 `sso_lockout`. |
| `POST /v1/auth/sso/discover` | public | An address's login URL, or null. Only the domain is read, so the answer is the same for every address of a domain. 30 a minute. |
| `GET /v1/auth/sso/{tenantId}/{connectionId}/login` | public | Sends the browser to the provider. 404 unknown or off; `?error=sso_unavailable` before discovery arrives. 30 a minute. |
| `GET /v1/auth/sso/{tenantId}/{connectionId}/oidc/callback`, `GET /v1/auth/sso/{tenantId}/{connectionId}/oauth2/callback` | public | The provider's return. |
| `POST /v1/auth/sso/{tenantId}/{connectionId}/saml/acs` | public | Takes the SAML response. 30 a minute. |
| `GET /v1/auth/sso/{tenantId}/{connectionId}/saml/complete` | public | Signs the browser in. |
| `GET /v1/auth/sso/{tenantId}/{connectionId}/saml/metadata` | public | This service provider's metadata. |
| `GET /v1/scim/ServiceProviderConfig`, `GET /v1/scim/ResourceTypes` | API client with `Access.provisionScim` | SCIM discovery. |
| `GET /v1/scim/Users`, `POST /v1/scim/Users`, `GET /v1/scim/Users/{id}`, `PUT /v1/scim/Users/{id}`, `PATCH /v1/scim/Users/{id}`, `DELETE /v1/scim/Users/{id}` | the same | Users. |
| `GET /v1/scim/Groups`, `POST /v1/scim/Groups`, `GET /v1/scim/Groups/{id}`, `PUT /v1/scim/Groups/{id}`, `PATCH /v1/scim/Groups/{id}`, `DELETE /v1/scim/Groups/{id}` | the same | Groups. |

The `/v1/sso` routes take user sessions and access tokens. Each SCIM route allows 6000 requests a minute from one address and from one token. A token whose API client has its own `rateLimitPerMinute` keeps that limit instead.

## Settings

| Variable | Default | Does |
|---|---|---|
| `SSO_ALLOW_LOOPBACK` | `off` | Development and tests only: allows `http://` and loopback providers. |

Client secrets and SAML keys are encrypted, so `DATA_ENCRYPTION_KEYS` is required at boot once this module is loaded.

## Limits

- **A SAML response** holding or nesting more than 2,000 tags is refused. That is about 940 groups in one attribute, or 470 as separate attributes.
- **A SCIM list** whose groups hold over 50,000 members together is a 400 `tooMany`.
- **A SCIM PATCH** has at most 100 operations, and cannot grow a user past one request's size (100 KB).
- **SCIM never deletes an account** and never keeps a password.
- **"SSO required" never holds** API clients or impersonations.
- **With every administrator locked out**, only the server's operator can turn it off, in the database (`sso_policies`). Running instances apply that within a minute.

## How it plugs in

Seams the other iam modules own, which this one implements:

- `SsoPolicyService` is iam/auth's `@SignInGate()`: a password, passkey or
  native sign-in lands in a tenant that lets the method in, or 403
  `sso_required`; an exempted member's use is audited
  (`sso.exemption-used`). Routes marked `@WithoutSso()` (iam/auth) skip
  the global guard.
- `ScimUsersService` is access's `@ScimMembers()` (`managedByScim` on the
  users routes) and listens for `access.member-reactivated`: an
  administrator turning a membership back on reactivates the account SCIM
  deprovisioned (audited `user.account-reactivated`).
- `ScimGroupsService` is organization's `@ScimUnits()`: its units show
  `managedByScim` and refuse an administrator's change (409
  `unit_managed_by_scim`).
- SCIM's deactivations emit `access.member-deactivated` with the IdP's API
  client as the actor: realtime ends the member's sockets in the tenant.
- `Access.manageSso` opens the roles and users lists (access's
  `openForSso`) for the SSO page's pickers.
- The ACS is excluded from the CSRF check here (`csrfExclusions`, in
  sso.module.ts).

## Remove it

`pnpm module:remove sso` is a dry run. No other module uses it, but it refuses until you edit the web app files it names and `apps/api/test/sso.ts`. See [removing a module](../../../../../docs/removing-a-module.md).
