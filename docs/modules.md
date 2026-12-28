# Modules

Every capability is a module: one folder with its routes, tables, settings, tests and README. All of them are on. Keep what you use and take out the rest:

```bash
pnpm module:list                    # what can go now, and what uses the others
pnpm module:remove forms            # a dry run
pnpm module:remove forms --apply    # does it
```

How that works: [removing a module](removing-a-module.md). How to build on a module without editing it: [extending](extending.md).

## Foundation

Always there: `core` is never removed.

- [config](../apps/api/src/core/config/README.md): each module declares and checks its own environment variables; secrets from files.
- [database](../apps/api/src/core/database/README.md): PostgreSQL through Drizzle: connection, roles, transactions, migrations.
- [tenancy](../apps/api/src/core/tenancy/README.md): the wall between tenants: row-level security behind one seam.
- [encryption](../apps/api/src/core/encryption/README.md): encrypted columns with key rotation, and blind indexes to find rows by value.
- [secrets](../apps/api/src/core/secrets/README.md): keys the app makes for itself, shared by every instance.
- [redis](../apps/api/src/core/redis/README.md): the shared Redis connection, Sentinel and TLS included.
- [http](../apps/api/src/core/http/README.md): what every route shares: errors, validation, lists, ETags, headers, OpenAPI.
- [throttling](../apps/api/src/core/throttling/README.md): rate limits per address, counted in Redis.
- [idempotency](../apps/api/src/core/idempotency/README.md): a retried write gets the first response.
- [http-client](../apps/api/src/core/http-client/README.md): outbound HTTP with timeouts, retries and circuit breaking.
- [web](../apps/api/src/core/web/README.md): serves the built web app from the API's origin.
- [i18n](../apps/api/src/core/i18n/README.md): translation catalogs, one per module.
- [time](../apps/api/src/core/time/README.md): a time zone's wall clock, daylight saving included.
- [health](../apps/api/src/core/health/README.md): readiness, liveness and version for load balancers and orchestrators.
- [logging](../apps/api/src/core/logging/README.md): structured logs, the request log, and masked secrets.
- [metrics](../apps/api/src/core/metrics/README.md): a module's own metrics, exported over OTLP.
- [observability](../apps/api/src/core/observability/README.md): traces and errors to NestJS Observe or any OpenTelemetry backend.

## Background work

Always there. How they work together: [background work](background-work.md).

- [queues](../apps/api/src/core/queues/README.md): queues and workers on BullMQ, and which process runs them.
- [jobs](../apps/api/src/core/jobs/README.md): the exports, imports and bulk runs a person started, listed and cancelled.
- [locks](../apps/api/src/core/locks/README.md): distributed locks and scheduled jobs that run on one instance.
- [outbox](../apps/api/src/core/outbox/README.md): domain events that are delivered if and only if the change commits.
- [workflows](../apps/api/src/core/workflows/README.md): long processes with steps, timers and signals that survive restarts.
- [mail](../apps/api/src/core/mail/README.md): mail rendered in the request and sent by a worker, with retries.

## Identity and access

How the pieces fit: [identity and access](identity.md).

- [auth](../apps/api/src/iam/auth/README.md): who is calling: sessions, access tokens, API keys and the principal.
- [account](../apps/api/src/iam/account/README.md): a person's own account: password, passkeys, two-factor, sessions, alerts.
- [auth-policy](../apps/api/src/iam/auth-policy/README.md): a tenant's own sign-in rules: password length, session lifetime, required two-factor.
- [sso](../apps/api/src/iam/sso/README.md): a tenant's OpenID Connect, OAuth and SAML sign-on, and SCIM provisioning.
- [captcha](../apps/api/src/iam/captcha/README.md): bot protection for public routes, and app attestation for native apps.
- [tenants](../apps/api/src/iam/tenants/README.md): the life of a tenant: sign-up, switching, domains, deactivation, deletion.
- [invitations](../apps/api/src/iam/invitations/README.md): how people join a tenant.
- [organization](../apps/api/src/iam/organization/README.md): a tenant's tree of units, with dated memberships.
- [access](../apps/api/src/iam/access/README.md): roles, permissions, conditions and field permissions.
- [api-clients](../apps/api/src/iam/api-clients/README.md): systems that call the API: keys, roles, address allowlists, own rate limits.
- [impersonation](../apps/api/src/iam/impersonation/README.md): an administrator acts as a member, for support.
- [break-glass](../apps/api/src/iam/break-glass/README.md): an operator reads a tenant in an emergency, for a limited time.
- [audit](../apps/api/src/iam/audit/README.md): writes the audit log: who did what, in which tenant.
- [audit-log](../apps/api/src/iam/audit-log/README.md): the routes that read the audit log and the sign-ins.
- [holds](../apps/api/src/iam/holds/README.md): legal holds: records kept whatever a delete or a retention rule would do.
- [personal-data](../apps/api/src/iam/personal-data/README.md): a person's data export, account deletion and consents.
- [ops-cli](../apps/api/src/iam/ops-cli/README.md): what an operator command of `pnpm ops` is built with.

## Records

What a business record is made of: [records](records.md).

- [records](../apps/api/src/modules/records/README.md): the records engine: table, schemas, list, permissions and store from one declaration.
- [fields](../apps/api/src/modules/fields/README.md): the field types a record is declared with.
- [lists](../apps/api/src/modules/lists/README.md): a list described at runtime: its filters, sorts and columns.
- [views](../apps/api/src/modules/views/README.md): saved views: a list's filters, sort and columns under a name.
- [search](../apps/api/src/modules/search/README.md): one search box over every record type.
- [people](../apps/api/src/modules/people/README.md): a tenant's people and units, for pickers and mentions.
- [money](../apps/api/src/modules/money/README.md): amounts with their currency, and exchange rates.
- [calendars](../apps/api/src/modules/calendars/README.md): business hours and holidays, and deadlines computed from them.
- [expressions](../apps/api/src/modules/expressions/README.md): a small, safe expression language for computed fields and rules.

## Record add-ons

A feature takes one with a line in its module, or `--addons` of the generator: [adding a feature](adding-a-feature.md).

- [acknowledgments](../apps/api/src/modules/acknowledgments/README.md): people confirm they read a version of a record.
- [ai](../apps/api/src/modules/ai/README.md): a language model answers about a record, and an in-app assistant.
- [approvals](../apps/api/src/modules/approvals/README.md): an action that needs someone's approval before it runs.
- [attachments](../apps/api/src/modules/attachments/README.md): files on a record, and people's pictures.
- [automations](../apps/api/src/modules/automations/README.md): a tenant's own rules: when a record changes and a condition holds, act.
- [bulk](../apps/api/src/modules/bulk/README.md): delete, restore or change many records at once.
- [choices](../apps/api/src/modules/choices/README.md): dropdowns whose choices depend on another field.
- [comments](../apps/api/src/modules/comments/README.md): comment threads with replies and mentions.
- [computed-fields](../apps/api/src/modules/computed-fields/README.md): values derived from other fields each time a record is shown.
- [custom-fields](../apps/api/src/modules/custom-fields/README.md): fields administrators add at runtime, without a migration.
- [data-quality](../apps/api/src/modules/data-quality/README.md): finds missing values, duplicates and broken rules across records.
- [data-transfer](../apps/api/src/modules/data-transfer/README.md): exports to CSV and Excel, and imports from them.
- [documents](../apps/api/src/modules/documents/README.md): a record's PDF, from a template.
- [favorites](../apps/api/src/modules/favorites/README.md): records a person pins to the sidebar.
- [journal](../apps/api/src/modules/journal/README.md): calls, messages and statuses of a record, built for a billion rows.
- [mcp](../apps/api/src/modules/mcp/README.md): an MCP server: AI agents act in the app with their own permissions.
- [merge](../apps/api/src/modules/merge/README.md): finds likely duplicates and merges one into the other.
- [notifications](../apps/api/src/modules/notifications/README.md): in-app, mail, digest and browser notifications, and watching records.
- [recents](../apps/api/src/modules/recents/README.md): the records a person opened lately.
- [recurrence](../apps/api/src/modules/recurrence/README.md): records created on a recurring schedule.
- [retention](../apps/api/src/modules/retention/README.md): old records purged or anonymised by a tenant's rule.
- [revisions](../apps/api/src/modules/revisions/README.md): a record's history: compare and restore.
- [sequences](../apps/api/src/modules/sequences/README.md): gapless human-readable numbers, such as `INV-2026-00042`.
- [shares](../apps/api/src/modules/shares/README.md): read-only links to one record, for people outside the app.
- [tags](../apps/api/src/modules/tags/README.md): labels on records, and filters by them.
- [templates](../apps/api/src/modules/templates/README.md): saved values that prefill a new record.
- [webhooks](../apps/api/src/modules/webhooks/README.md): signed webhooks to other systems, and incoming ones.

## Communication and files

- [inbox](../apps/api/src/modules/inbox/README.md): one list of what waits on the caller.
- [messaging](../apps/api/src/modules/messaging/README.md): SMS and mobile push through providers.
- [provider-credentials](../apps/api/src/modules/provider-credentials/README.md): keys of outside services, per tenant, unit or record.
- [deliverability](../apps/api/src/modules/deliverability/README.md): bounces, complaints and the suppression list of mail.
- [realtime](../apps/api/src/modules/realtime/README.md): live events to browsers and apps, on every instance.
- [presence](../apps/api/src/modules/presence/README.md): who is viewing or editing a record now.
- [feed](../apps/api/src/modules/feed/README.md): a tenant's events after a cursor, for a client that was offline.
- [storage](../apps/api/src/modules/storage/README.md): files on the local disk or S3, behind short-lived links.
- [images](../apps/api/src/modules/images/README.md): thumbnails and previews, with the metadata taken out.
- [reports](../apps/api/src/modules/reports/README.md): list exports mailed on a schedule.
- [forms](../apps/api/src/modules/forms/README.md): forms administrators build at runtime, and the answers.

## Administration and operations

- [settings](../apps/api/src/modules/settings/README.md): typed settings and feature flags, for the platform, a tenant, a unit or a person.
- [branding](../apps/api/src/modules/branding/README.md): a tenant's name, colours and logos.
- [quotas](../apps/api/src/modules/quotas/README.md): limits per tenant, and plans of them.
- [usage](../apps/api/src/modules/usage/README.md): what each API client calls, its daily quota, and meters.
- [config-bundles](../apps/api/src/modules/config-bundles/README.md): a tenant's configuration moved from staging to production.
- [features](../apps/api/src/modules/features/README.md): which switches this deployment has on, for the web app.
- [mode](../apps/api/src/modules/mode/README.md): read-only and maintenance modes.
- [ops](../apps/api/src/modules/ops/README.md): the operators' routes over queues, dead letters and workflows.
- [encryption-admin](../apps/api/src/modules/encryption-admin/README.md): rotates the encryption keys and shows where they stand.
- [tenant-move](../apps/api/src/modules/tenant-move/README.md): moves a tenant to a server of its own.
- [client-errors](../apps/api/src/modules/client-errors/README.md): the web app's unexpected errors, in the API's log.
