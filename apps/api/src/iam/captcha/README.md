# Bot protection

Challenge tokens on public routes (Cloudflare Turnstile), and app attestation for native apps.

## What it does

- **A marked route wants a token** in `X-Captcha-Token`: always, or after failed attempts (`CAPTCHA_MODE`). With `off`, nothing is checked.
- **These routes ask for it:** sign-in (browser, token and passkey), the second-factor step, sign-up, forgot password, the magic-link request, the verification resend and public forms (modules/forms).
- **`after-failures` counts per address, and per email and address.** Counts are atomic and shared by every instance and guarded route.
- **The challenge never says whether an account exists.**
- **A token works once.** A replay is refused.
- **Provider down:** `allow` lets a few unverified requests through per address; `reject` answers 503 (`CAPTCHA_ON_ERROR`). A circuit breaker, one per process, skips a failing provider for 30 seconds.
- **App attestation:** with `APP_ATTESTATION=on`, a genuine build of a listed iOS or Android app sends `X-App-Attestation` instead of a token.
- **Metric** `captcha_verifications` counts outcomes: passed, rejected, replayed, unavailable.

## Use it

Mark a public route:

```ts
import { Public } from '@nestjs/authentication';
import { Captcha } from '../../iam/captcha/captcha.decorator.js';

@Public()
@Captcha({ action: 'request-quote', count: 'requests' })
@Post('quotes')
```

- **`action`** must match the widget's `data-action`; a token made for another is refused.
- **`count: 'failures'`** counts answers of 400 or above (a wrong password). **`'requests'`** counts every request (a route that always answers 202).
- **`account: 'session'`** takes the account from the pending sign-in instead of the body's `email`.
- **A route that gives an attempt back itself** calls `CaptchaService.release({ ip, email })`.

The decorator is only metadata and OpenAPI docs. This module's global guard reads it. List the module after ThrottlingModule and AuthModule.

A page calls `GET /v1/auth/captcha` for the provider, site key and mode, renders the widget, and sends the token in `X-Captcha-Token`.

A native app using App Attest registers its key once. Each guarded request then sends `ios <challenge> <keyId> <assertion>`. Android sends `android <challenge> <token>` (Play Integrity). The challenge comes from `POST /v1/auth/app-attestation/challenge`.

## Routes

| Route | Who | Does |
|---|---|---|
| `GET /v1/auth/captcha` | public | Provider, site key and mode; `null` when off. |
| `POST /v1/auth/app-attestation/challenge` | public | A one-time challenge, valid 5 minutes. 404 when off. 30 a minute. |
| `POST /v1/auth/app-attestation/keys` | public | Registers an iOS App Attest key, once per key. 403 `attestation_invalid`, 404 when off. 10 per 15 minutes. |

A guarded route refuses with:

| Answer | When |
|---|---|
| 403 `captcha_required` | No token. Names `provider`, `siteKey`, `action`. |
| 403 `captcha_invalid` | `reason`: `invalid`, `duplicate`, `hostname`, `action`. |
| 403 `attestation_invalid` | The app's proof was refused (`reason`). |
| 503 `captcha_unavailable` | Provider down with `CAPTCHA_ON_ERROR=reject`. |
| 429 `rate_limited` | Provider down, and the fail-open allowance is used. |

## Settings

| Variable | Default | Does |
|---|---|---|
| `CAPTCHA_MODE` | `off` | `off`, `always` or `after-failures`. |
| `CAPTCHA_PROVIDER` | `turnstile` | `turnstile`, or the tests' `stub`. |
| `TURNSTILE_SITE_KEY` | none | The widget's public key. Needed when the mode is on. |
| `TURNSTILE_SECRET_KEY` | none | Server-side verification key. Needed when the mode is on. |
| `CAPTCHA_VERIFY_URL` | `https://challenges.cloudflare.com/turnstile/v0/siteverify` | The verification endpoint. |
| `CAPTCHA_HOSTNAMES` | the hosts of `APP_URL` and `CORS_ORIGINS` | Hosts the widget may run on. |
| `CAPTCHA_TIMEOUT_MS` | `2000` | How long one verification may take. |
| `CAPTCHA_ON_ERROR` | `allow` | `allow` (limited) or `reject` when the provider is down. |
| `CAPTCHA_FAILURES` | `3` | Failures before a token is required. |
| `CAPTCHA_FAILURES_WINDOW_MINUTES` | `15` | The window of that count and of the fail-open allowance. |
| `CAPTCHA_DEGRADED_LIMIT` | `2` | Unverified requests allowed per address in the window. |
| `APP_ATTESTATION` | `off` | Accepts app attestation in place of a token. |
| `APP_ATTESTATION_APPLE_APPS` | none | `TEAMID.bundle.identifier`, comma-separated. |
| `APP_ATTESTATION_ANDROID_APPS` | none | `package.name:` and the signing certificate's SHA-256 fingerprint. |
| `APP_ATTEST_DEVELOPMENT` | `off` | Debug builds too. Never in production. |
| `PLAY_INTEGRITY_DECRYPTION_KEY` | none | From the Play Console. |
| `PLAY_INTEGRITY_VERIFICATION_KEY` | none | From the Play Console. |

The app does not start with the mode on and a Turnstile key missing.

## Limits

- **The `stub` is refused** in production (`NODE_ENV=production`, except `APP_ENV=loadtest`), when `APP_ENV` starts with `prod`, or when a Turnstile secret is set.
- **A token over 2048 characters** is refused unasked.
- **Fail-open without a token** happens only while the circuit breaker is open. Before that, a request without one gets `captcha_required`.
- **Android needs both Play Integrity keys**, else its proofs are refused.
- **A dropped connection** stays counted.

## Remove it

`pnpm module:remove captcha` is a dry run, and it refuses: iam/auth, iam/account, iam/tenants and modules/forms import it. To turn it off, set `CAPTCHA_MODE=off`. See [removing a module](../../../../../docs/removing-a-module.md).
