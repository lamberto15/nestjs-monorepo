# Extending without editing

How to add behaviour to `core`, `iam` or a shipped module from your own code. Every edit of a template file is a possible conflict on your next upgrade; an extension is not.

## Pick the way in

| You want to | Use |
| --- | --- |
| Change a value the template chose | an environment variable ([settings](../apps/api/env.example)) |
| Let each tenant choose a value | a setting of your own: `SettingsModule.forFeature()` |
| Let a tenant use its own account at an outside service | a [`@CredentialProvider()`](../apps/api/src/modules/provider-credentials/README.md#add-a-provider) |
| Refuse or complete a record's write | a `@RecordExtension()` hook |
| React after something happened | `@OnDomainEvent()` |
| Add your part to a list a module shows | its decorator (the tables below) |
| Give a record a ready-made capability | an add-on: `XModule.forRecord()` |
| Change how a module works inside | nothing fits: a small edit, and [ask for the extension point](https://github.com/lamberto15/nestjs-monorepo/issues) |

## Example: a setting and an event

A feature that greets each new customer, and lets a tenant turn that off. One file, `customer.welcome.ts`, in the feature's folder:

```ts
import { Injectable, Logger } from '@nestjs/common';
import { OnDomainEvent } from '../../core/outbox/events.js';
import {
  type RecordEventPayload,
  recordEvents,
} from '../../modules/records/record.events.js';
import { SettingsService } from '../../modules/settings/settings.service.js';
import { defineSettings, flag } from '../../modules/settings/settings.types.js';
import { CUSTOMER } from './customer.record.js';

export const WELCOME = flag({
  key: 'customers.welcome',
  label: 'Welcome new customers',
  default: true,
});
export const CUSTOMER_SETTINGS = defineSettings([WELCOME]);

/** Runs in the worker, in the customer's tenant, once the change is committed. */
@Injectable()
export class CustomerWelcome {
  private readonly logger = new Logger(CustomerWelcome.name);

  constructor(private readonly settings: SettingsService) {}

  @OnDomainEvent(recordEvents(CUSTOMER).created, { consumer: 'customer-welcome' })
  async welcome({ record }: RecordEventPayload) {
    if (!(await this.settings.get(WELCOME))) return;
    this.logger.log(`Welcome, ${String(record.name)}`);
  }
}
```

In `customers.module.ts`, add `SettingsModule.forFeature(CUSTOMER_SETTINGS)` to the imports and `CustomerWelcome` to the providers. Nothing else changes: the setting appears on the settings page, and the outbox finds the handler.

## A module of your own

A capability that is no record goes in its own folder. From `apps/api`:

```bash
./node_modules/.bin/nest g module modules/loyalty
```

It adds the module's line to `app.module.ts`. Then follow the shape of the others:

- `loyalty.tables.ts` for its tables, `loyalty.config.ts` for its variables, `i18n/en.json` for its texts. All are found by glob.
- `AccessModule.forFeature()` for its permissions, and `@Can()` on every route.
- `loyalty.e2e-spec.ts` for its tests, and a `README.md`.

It may import `core`, `iam` and other modules, never a feature ([architecture](architecture.md)).

## Registrations

A static method of a module's own class, called in your module's imports:

| Call | Registers |
| --- | --- |
| `AccessModule.forFeature()` | permissions |
| `SettingsModule.forFeature()` | settings and feature flags |
| `NotificationsModule.forFeature()` | notification types |
| `WebhooksModule.forFeature()` | webhook events |
| `QuotasModule.forFeature()` | quotas |
| `UsageModule.forFeature()` | usage meters |
| `RetentionModule.forFeature()` | retention rules |
| `SequencesModule.forFeature()` | number series |
| `ChoicesModule.forFeature()` | dropdown choices |

Each module's README shows the call.

## Discovery decorators

Mark a provider with one of these, and the module that defined it finds the provider at start. The file named is the contract to implement, under `apps/api/src`.

### Foundation

| Decorator | Defined in | What a provider gives |
| --- | --- | --- |
| `@ReadinessCheck(name)` | `core/health/readiness.ts` | A check of `GET /health`. |
| `@ProcessRole(name)` | `core/queues/process-role.ts` | An APP_ROLE value of its own. |
| `@TenantStore(name)` | `core/tenancy/tenant-stores.ts` | A tenant's rows outside its tables (a tenant move). |
| `@Feature(shape)` | `core/http/feature.ts` | A switch of `GET /v1/features`. |
| `@MaintenanceSource()` | `core/http/maintenance.ts` | Whether the deployment is in maintenance. |
| `@EncryptedColumns(columns)` | `core/encryption/encrypted-columns.ts` | The encrypted columns it owns. |
| `@SealedStore(where)` | `core/encryption/sealed-stores.ts` | What a package stores under the data keys. |
| `@MailAccounts()` | `core/mail/mail-account.ts` | The mail account a tenant's mail goes through. |
| `@MailBrand()` | `core/mail/mail-brand.ts` | The tenant's mail brand. |
| `@MailDeliveryPolicy()` | `core/mail/mail-delivery.ts` | Mail delivery mode and daily budget. |
| `@MailSuppressionList()` | `core/mail/mail-suppression.ts` | Which addresses mail must skip. |

### Sign-in

| Decorator | Defined in | What a provider gives |
| --- | --- | --- |
| `@AuthenticationOptionsPart(factory)` | `iam/auth/authentication-options.ts` | A part of the authentication options. |
| `@WhoAmIPart(shape)` | `iam/auth/who-am-i.ts` | Keys of who-am-I. |
| `@SignInMethodsPart(shape)` | `iam/auth/who-am-i.ts` | Keys of the sign-in methods. |
| `@SignInGate()` | `iam/auth/sign-in-gate.ts` | Whether a sign-in method may be used (SSO required). |
| `@AuthPolicySource()` | `iam/auth/auth-policy.ts` | The authentication policy in force. |
| `@HostTenantResolver()` | `iam/auth/host-tenant.ts` | The tenant of a custom domain. |
| `@BreakGlassGrantSource()` | `iam/auth/break-glass-session.ts` | The grant a break-glass read uses. |
| `@ReauthenticationMethods()` | `iam/auth/recent-authentication.ts` | Other ways to re-authenticate. |
| `@ImpersonationRules()` | `iam/auth/impersonation.ts` | Who may act as whom. |
| `@DelegatedPrincipals(declaration)` | `iam/auth/delegated-principal.ts` | A principal type of its own. |

### Access, tenants and people

| Decorator | Defined in | What a provider gives |
| --- | --- | --- |
| `@UnitDirectory()` | `iam/access/unit-directory.ts` | Organizational units for access rules. |
| `@ScimMembers()` | `iam/access/scim-members.ts` | Which members SCIM manages. |
| `@MemberAvatars()` | `iam/access/member-avatars.ts` | The members' pictures. |
| `@ClientQuota()` | `iam/api-clients/client-quota.ts` | A new API client's daily quota. |
| `@ScimUnits()` | `iam/organization/scim-units.ts` | Which units SCIM manages. |
| `@AccessRecordFinder(subject)` | `iam/access/access-record-finder.ts` | The record behind an access explanation. |
| `@ActorNameSource()` | `iam/audit/actor-names.ts` | Names for audit actors. |
| `@AuditHoldSource()` | `iam/audit/audit-holds.ts` | What the audit log's retention keeps. |
| `@DomainChangeGuard()` | `iam/tenants/domain-change-guard.ts` | Whether a tenant's domains may change. |
| `@PersonalData(options)` | `iam/personal-data/personal-data.ts` | A section of the personal data export. |
| `@ExternalPersonalData(options)` | `iam/personal-data/personal-data.ts` | Erasure for people who are not accounts. |

### Records and modules

| Decorator | Defined in | What a provider gives |
| --- | --- | --- |
| `@RecordExtension()` | `modules/records/record-extension.ts` | Hooks into a record's writes, views and lists. |
| `@RecordPurge(options)` | `modules/retention/record-purge.ts` | Data to forget when records are deleted for good. |
| `@RealtimeRoom(kind)` | `modules/realtime/realtime-room.ts` | Who may join a kind of realtime room. |
| `@ChoiceSource()` | `modules/choices/choices.registry.ts` | A provider of dropdown choices. |
| `@SearchSource(subject)` | `modules/search/search.source.ts` | A source of `GET /v1/search`. |
| `@CredentialProvider(declaration)` | `modules/provider-credentials/credential-provider.ts` | An outside service whose keys a tenant can keep. |
| `@InboxSourceOf(name)` | `modules/inbox/inbox.source.ts` | A source of the inbox. |
| `@Diagnostic(options)` | `modules/ops/ops.diagnostics.ts` | An integration operators can look at and test. |
| `@AutomationAction(name)` | `modules/automations/automation-actions.ts` | An action of automation rules. |
| `@ApprovalEffect(options)` | `modules/approvals/approvals.registry.ts` | What happens once an action is approved. |
| `@WebhookEvents(events)` | `modules/webhooks/webhook-events.ts` | The webhook events a feature carries. |
| `@OnIncomingWebhook(options)` | `modules/webhooks/incoming-events.ts` | The handler of an incoming webhook type. |
| `@TransferColumns()` | `modules/data-transfer/data-transfer.columns.ts` | Export and import columns of a record. |
| `@ListExport()` | `modules/data-transfer/list-exporters.ts` | An export of rows that are no record's. |
| `@BundleSection(name)` | `modules/config-bundles/config-bundles.sections.ts` | A section of the configuration bundle. |

## Marks on a route

Some modules read a mark on a route instead: `@AllowInMaintenance()`, `@Captcha()`, `@RecentAuthentication()`, `@OperatorOnly()`, `@UserThrottle()`, `@ReadOnlyPerCall()`, `@RequireFlag()`.

## Operator commands

A nest-commander `@Command()` class in your module's providers becomes a command of `pnpm ops` ([iam/ops-cli](../apps/api/src/iam/ops-cli/README.md)).

## When an edit is the only way

Keep it small, and say in its commit why. `pnpm template:check` lists every template file you changed, and what merging a later release would conflict in ([upgrading](upgrading.md)).
