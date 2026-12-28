# Security

What the template protects by default, what you turn on, and what stays yours. To report a vulnerability: [security policy](https://github.com/lamberto15/nestjs-monorepo/security/policy).

## On by default

- **Tenants** are kept apart by PostgreSQL, not by the code ([tenancy](tenancy.md)).
- **Every route needs a decision.** One that declares no permission is refused.
- **Passwords** are hashed with scrypt, and checked against known breaches.
- **Sessions** are in the database, so one can be ended at once. The cookie is bound to the host and unreadable by scripts.
- **Requests** are limited per address and per caller, protected against CSRF, and limited in size.
- **Responses** hold only the fields their schema declares. Errors reveal no internals.
- **Browsers** get a Content-Security-Policy and the usual security headers.
- **Secrets** (webhook keys, sign-on and provider credentials) are encrypted in the database, and masked in logs.
- **Outgoing calls** to addresses that users enter can't reach your private network.
- **Changes** are written to the audit log. A record's change and its entry are saved together, or not at all.

## Off until you turn them on

Each needs a service of yours, or is a choice:

| Protection | Turn it on |
| --- | --- |
| Malware scan of uploads | `MALWARE_SCANNER=clamav`, `CLAMAV_HOST` |
| Captcha on sign-in, sign-up and reset | `CAPTCHA_MODE=after-failures` or `always`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` |
| Required two-factor | In the app, for a tenant or a unit. For every tenant: `PUT /v1/access/auth-policy/platform` |
| No reuse of old passwords | `PASSWORD_HISTORY=<n>` |
| Refuse when a check can't be made | `PASSWORD_BREACH_ON_ERROR=reject`, `CAPTCHA_ON_ERROR=reject` |
| Trust only your proxy's client address | `TRUST_PROXY` |
| Only newer signatures from Amazon SES | `SES_SNS_REQUIRE_SIGNATURE_V2=on` |
| Fail a job that forgot its tenant | `UNSCOPED_TENANT_READS=fail` |
| A public `security.txt` | `SECURITY_CONTACT` |

**Never in production:** `SSO_ALLOW_LOOPBACK`, `WEBHOOKS_ALLOW_LOOPBACK` and `APP_ATTEST_DEVELOPMENT`.

## HTTPS

Certificates are your proxy's. The API sends `Strict-Transport-Security` for two years, **subdomains included**: a browser that saw it refuses plain HTTP on that host and everything under it. No variable changes that; a proxy may override the header.

## What stays yours

- Keep the image and its dependencies current: merge releases ([upgrading](upgrading.md)), or update packages yourself.
- Store the keys and passwords, and rotate them ([encryption keys](encryption-keys.md)).
- Back up, and try the restore ([backup and restore](backup-and-restore.md)).
- Review your own features: who may read a record, and which fields are sensitive.

## In depth

- Who may do what: [identity and access](identity.md)
- Sign-in, sessions, tokens: [iam/auth](../apps/api/src/iam/auth/README.md)
- Encryption: [core/encryption](../apps/api/src/core/encryption/README.md)
- Personal data, export and erasure: [iam/personal-data](../apps/api/src/iam/personal-data/README.md)
- Fixed vulnerabilities: [advisories](https://github.com/lamberto15/nestjs-monorepo/security/advisories)
