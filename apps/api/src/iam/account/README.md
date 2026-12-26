# Accounts

The signed-in person's own account: passwords, email proof, sessions, tokens for apps, two-factor, passkeys, sign-in links, providers and re-authentication. It builds on iam/auth.

## What it does

- **Passwords:** change, reset and invitation links, a breach check and an optional history. Links are single-use, expire in an hour and stop working once the password changes.
- **Forgot password reveals nothing:** always 202, at once, whether the address has an account or not. The same for the magic link and the public verification resend.
- **A reset signs the account out everywhere** and marks the address proved. A password change signs out every other session and token client; this browser keeps its session under a new id.
- **Proving an address needs a `POST`**, so mail scanners that follow links cannot use it up. If a password was chosen before the proof (a sign-up), verifying also asks for it.
- **Token clients** (mobile apps, CLIs) get a 15-minute access token and a single-use refresh token. A refresh token used twice revokes its whole family.
- **Two-factor** is an authenticator app (TOTP) with recovery codes. Changing or removing it needs a session that passed the second factor.
- **Passkeys** (WebAuthn): several named ones per account. A sign-in that verified the user (Touch ID, a PIN) counts for both factors in a browser. A token client still sends a code when two-factor is on.
- **Passkey defences:** challenges work once; a signature counter lower than before is refused as a cloned authenticator; ceremonies in a cross-origin frame are refused.
- **Magic links** work once, for 15 minutes, in the browser that asked. Only accounts with a proved address get one.
- **Sign in with Google, Microsoft or GitHub.** There is no sign-up here: an account is created by invitation (or sign-up), then signs in.
- **A provider is linked by address only** when both the provider and the account proved it. Otherwise connect it from a signed-in session.
- **The last way to sign in cannot be removed** (409 `last_sign_in_method`).
- **Re-authentication:** routes marked `@RecentAuthentication()` want a recent sign-in. You prove who you are again here, or sign in again by link or provider.
- **Account changes are refused while impersonating** (403 `not_while_impersonating`).
- **Security alerts** mail the owner about a new sign-in, a password changed or found in a breach, two-factor on or off, new recovery codes, and a passkey added or removed. A refresh token used twice is mailed too, once per sign-in.
- **Breach check at sign-in:** the password is checked without delaying the sign-in, once per password every `PASSWORD_BREACH_RECHECK_DAYS`. A breached one is audited (`auth.password-breached`) and its owner mailed.
- **A new password meets** the tenant's minimum length and the stricter of `PASSWORD_HISTORY` and the tenants' history (iam/auth-policy).
- **Personal data:** an export lists linked providers, passkeys (no key material) and whether two-factor is on. Deleting the account erases every way back in.

## Use it

A web page reads `GET /v1/auth/methods` and `GET /v1/auth/me`. This module adds `magicLink`, `passkeys`, `providers` and `captcha` to the first. It adds `mfaEnabled`, `hasPassword`, `authentication` and `can` to the second. `can` is every catalog action as `Subject.action`; no `Access.*` while impersonating.

An app signs in with tokens:

```http
POST /v1/auth/token
{ "email": "ana@acme.com", "password": "correct horse battery staple" }
```

The answer is `{ "accessToken", "refreshToken", "expiresIn" }`. With two-factor on, also send `code` or `recoveryCode`, else 401 `mfa_required`.

In code:

- **Security alerts,** except that of a refresh token used twice, are published as the domain event `account.security-alerted` (`account.events.ts`: `{ userId, kind, args, tenantId, at }`). It is published in the change's transaction, and only with the outbox. modules/notifications stores it as an in-app notice; the mail is only sent here.
- **`AccountOperations`** (exported) sets a password, removes two-factor and clears the lockout. The `pnpm ops` commands use it.

A token client, and what a reused refresh token does:

```mermaid
sequenceDiagram
    participant A as App
    participant S as API
    participant C as Holder of a copy
    A->>S: POST /v1/auth/token
    S-->>A: access token, refresh token 1
    A->>S: refresh with token 1
    S-->>A: access token, refresh token 2
    C->>S: refresh with token 1 again
    S-->>C: 401, family revoked
    A->>S: refresh with token 2
    S-->>A: 401
```

## Routes

"Users" means a session cookie or an access token. "Recent" means a recent sign-in (403 `reauthentication_required`).

### Profile and passwords

| Route | Who | Does |
|---|---|---|
| `PATCH /v1/auth/me` | users | Name, language, time zone. 400 for an unsupported language or unknown time zone. |
| `POST /v1/auth/password/forgot` | public | Mails a reset link. Always 202. |
| `POST /v1/auth/password/reset` | public | Sets a password with a reset or invitation link. 400 (bad link, `password_breached`, `password_too_short`), 422 `password_reused`; the link stays usable after the last three. |
| `POST /v1/auth/password/change` | users, recent | 403 wrong current password; `password_breached`, `password_reused`, `password_too_short`. An account without a password gets its first here. |

### Email

| Route | Who | Does |
|---|---|---|
| `POST /v1/auth/email/verify` | public | Proves an address with the link's token. 400 bad link or `password_required`; 403 wrong password. |
| `POST /v1/auth/email/verification` | users | Sends the link again. |
| `POST /v1/auth/email/verification/resend` | public | The same without a session. Always 202; at most one link a minute per account. |
| `POST /v1/auth/email/change` | users | Only while onboarding asks: replaces the first administrator's placeholder address. Needs the current password. 400 `placeholder_email`, 409 otherwise. |

### Sessions and tokens

| Route | Who | Does |
|---|---|---|
| `GET /v1/auth/sessions` | users | Your browser sessions and apps. While impersonating, only that one. |
| `DELETE /v1/auth/sessions/{id}` | users | Signs one out (404 for another user's). An app's access token lives until it expires, refused where a recent sign-in is wanted. |
| `POST /v1/auth/sign-out-everywhere` | users | Ends every browser session and app. |
| `POST /v1/auth/token` | public | Password sign-in for a token client. Limited and bot-checked as the browser's. |
| `POST /v1/auth/token/refresh` | public | Rotates the refresh token. 401 unknown, expired or reused, or past the tenant's session limits. 60 a minute. |
| `POST /v1/auth/token/revoke` | public | Signs this app out. Same answer for unknown tokens. |
| `POST /v1/auth/token/exchange` | public | A native app trades a handoff code and its PKCE verifier for tokens. |

### Magic links (`AUTH_MAGIC_LINK`, else 404 `feature_off`)

| Route | Who | Does |
|---|---|---|
| `POST /v1/auth/magic-link` | public | Mails a sign-in link. Always 202. `handoff` is for a native app; 400 when its redirect URI is not allowed. |
| `POST /v1/auth/magic-link/verify` | public | Signs in the browser that asked. 401 otherwise, or for a used or expired link. |
| `POST /v1/auth/magic-link/handoff` | public | Spends a native app's link and returns its redirect URI with a one-time code. |

### Two-factor

| Route | Who | Does |
|---|---|---|
| `GET /v1/auth/mfa` | users | Whether it is on, and recovery codes left. |
| `POST /v1/auth/mfa/enroll` | users, recent | The secret and `otpauth://` URI. 404 `feature_off` (`AUTH_MFA`), 403 `email_unverified`, 409 when already on. |
| `POST /v1/auth/mfa/confirm` | users, recent | Turns it on and returns the recovery codes once. Signs out every other session and token client. |
| `POST /v1/auth/mfa/recovery-codes` | users with two-factor, recent | New codes; the old stop. 5 per 15 minutes. |
| `DELETE /v1/auth/mfa` | users with two-factor, recent | Turns it off and signs out every other session and token client. |
| `POST /v1/auth/mfa/verify` | a pending sign-in | Finishes a sign-in with a code or recovery code. Wrong codes count towards a lockout. |

### Re-authentication

| Route | Who | Does |
|---|---|---|
| `GET /v1/auth/reauthenticate` | users | When you last proved who you are, and which `methods` work. |
| `POST /v1/auth/reauthenticate` | users | Password (plus code with two-factor), code alone without a password, or passkey. 403 `reauthentication_failed`, 409 `reauthentication_unavailable`. 10 per 15 minutes. Audited. |

A session gets a new id; a token client gets new tokens, and the family of the `refreshToken` it sent is revoked.

### Providers

| Route | Who | Does |
|---|---|---|
| `GET /v1/auth/oidc/{provider}/login` | public | Sends the browser to the provider. `?link=true` connects it (signed in, recent); `?reauthenticate=true` steps up. 30 a minute. |
| `GET /v1/auth/oidc/{provider}/callback` | public | The provider's return. |
| `GET /v1/auth/identities` | users | Connected providers. |
| `POST /v1/auth/identities/{provider}/native` | users (token) | A one-time URL for a native app to link or step up (recent to link). 400 `token_session_required`. |
| `POST /v1/auth/identities/native/complete` | users (token) | Finishes it. 409 `identity_taken`; 401 bad code or `mfa_required`. 10 per 15 minutes. |
| `DELETE /v1/auth/identities/{provider}` | users, recent | Disconnects. 409 `last_sign_in_method`. |

A step-up accepts only an identity already connected to you. An OpenID Connect provider must report an authentication after the step-up began. GitHub cannot, so its step-up is weaker.

### Passkeys (registering and signing in: 404 when `PASSKEYS=off`)

| Route | Who | Does |
|---|---|---|
| `GET /v1/auth/passkeys` | users | Your passkeys (empty while impersonating). |
| `POST /v1/auth/passkeys/registration/options` | users, recent | Starts a registration. 403 `email_unverified`. |
| `POST /v1/auth/passkeys` | users, recent | Saves it. 400 `passkey_invalid` (`reason`), 409 `passkey_registered`, 409 `passkey_limit`. Audited and mailed. |
| `PATCH /v1/auth/passkeys/{id}` | users, recent | Renames. |
| `DELETE /v1/auth/passkeys/{id}` | users, recent | Removes. 409 `last_sign_in_method`. Audited and mailed. |
| `POST /v1/auth/passkeys/sign-in/options` | public | Starts a sign-in, with or without an `email`. |
| `POST /v1/auth/passkeys/sign-in` | public | Signs a browser in. A refused passkey is a 401 that says no more. 403 `email_unverified` or `sso_required`. |
| `POST /v1/auth/passkeys/token` | public | Signs a native app in. With two-factor on, send a code too. |
| `POST /v1/auth/passkeys/reauthentication/options` | users | Options to re-authenticate. 10 per 15 minutes. |

The public passkey routes share 60 requests a minute per address.

### Apps' association files (not in the OpenAPI document)

`GET /.well-known/assetlinks.json` and `GET /.well-known/apple-app-site-association` list the apps allowed to use your passkeys. 404 when none is set.

## Settings

| Variable | Default | Does |
|---|---|---|
| `AUTH_MAGIC_LINK` | `on` | Sign-in by email link. |
| `AUTH_MFA` | `on` | Setting up two-factor. Off: enrolled accounts are still asked for a code and may turn it off. |
| `MFA_ISSUER` | `SERVICE_NAME` | The name authenticator apps show. |
| `PASSWORD_BREACH_CHECK` | `on` | Checks passwords against Have I Been Pwned. Only 5 characters of the SHA-1 leave the process. |
| `PASSWORD_BREACH_API_URL` | `https://api.pwnedpasswords.com` | The range API, or your mirror. |
| `PASSWORD_BREACH_TIMEOUT_MS` | `2000` | How long one check may take. |
| `PASSWORD_BREACH_ON_ERROR` | `allow` | API down: `allow` with a warning, or `reject` with 503 `password_check_unavailable`. |
| `PASSWORD_BREACH_MIN_COUNT` | `1` | Refused when seen in at least this many breaches. |
| `PASSWORD_BREACH_RECHECK_DAYS` | `30` | How often a signed-in password is checked again. |
| `PASSWORD_HISTORY` | `0` | A new password may not repeat the last N; `0` is off. |
| `PASSWORD_HASH_CONCURRENCY` | `2` | Hashes at once per process, 128 MiB each outside the heap; size memory for it. |
| `PASSWORD_HASH_MAX_QUEUE` | `20` | Hashes waiting; beyond that, 503 `server_busy`. |
| `PASSWORD_HASH_QUEUE_TIMEOUT_MS` | `5000` | Longest wait for a slot, then 503 `server_busy`. |
| `NATIVE_REDIRECT_URIS` | none | Where a native app's sign-in may end, matched exactly. |
| `PASSKEYS` | `on` | Passkey registration and sign-in. |
| `PASSKEY_RP_ID` | `WEB_URL`'s host, else `APP_URL`'s | The domain passkeys bind to. Never change it once passkeys exist. |
| `PASSKEY_RP_NAME` | `SERVICE_NAME` | The name authenticators show. |
| `PASSKEY_ORIGINS` | `WEB_URL` only | Further origins ceremonies may run on. |
| `PASSKEY_CHALLENGE_TTL_SECONDS` | `120` | How long a challenge lives. |
| `PASSKEY_ANDROID_APPS` | none | Android apps allowed to use the passkeys. |
| `PASSKEY_APPLE_APPS` | none | iOS and macOS apps allowed to use them. |
| `GOOGLE_CLIENT_ID` | none | With its secret, turns Google on. |
| `GOOGLE_CLIENT_SECRET` | none | Google's secret. |
| `MICROSOFT_TENANT_ID` | none | Entra ID tenant (single tenant). |
| `MICROSOFT_CLIENT_ID` | none | With the tenant id and secret, turns Microsoft on. |
| `MICROSOFT_CLIENT_SECRET` | none | Microsoft's secret. |
| `GITHUB_CLIENT_ID` | none | With its secret, turns GitHub on. |
| `GITHUB_CLIENT_SECRET` | none | GitHub's secret. |

Register each provider's redirect URI as `<APP_URL>/v1/auth/oidc/<provider>/callback`. It needs `DATA_ENCRYPTION_KEYS` (authenticator secrets are encrypted), Redis and the mail queue.

## Limits

- **Passwords** are 12 to 128 characters. A tenant may ask for more.
- **20 passkeys** per account.
- **Two-factor locks** the account's second factor after five wrong codes within 15 minutes.
- **Request limits** per 15 minutes: forgot password 5 per email and address and 5 per email (20 per address); reset 10; change 5; verify 10; resend (signed in) 3; email change 5; public resend 5; magic link 5 per email and address (30 a minute per address).

## Remove it

`pnpm module:remove account` is a dry run. iam/auth-policy, iam/invitations, iam/tenants, modules/messaging and modules/notifications use it and go first. The web app's sign-in pages call these routes, so the command names files you must edit by hand. See [removing a module](../../../../../docs/removing-a-module.md).
