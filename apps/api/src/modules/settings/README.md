# Settings and feature flags

Typed values with defaults in code, which administrators change while the app runs. A feature flag is a boolean setting that can also roll out to a share of users, or switch by rule.

## What it does

- **Scopes.** A value can be set for the tenant, a unit or a person. Users set their own preferences, and operators set values for every tenant.
- **Each module declares its own.** `GET /v1/settings` lists what was registered. There is no central list.
- **One system.** Flags and settings share one catalog, one set of routes and one cache.
- **Secrets** are stored encrypted and never shown by the API.
- **Changes apply on the next request** and are audited (`setting.updated`, `setting.reset`, with from and to).
- **Two settings of its own.** `dashboard.layout` is each person's dashboard preference. `money.currency` is the currency a new amount starts in (`EUR` by default), for the tenant or a unit. It changes no stored amount.

## Use it

Declare next to your code and register in your module's imports.

```ts
import { z } from 'zod';
import { defineSettings, flag, setting } from '../../modules/settings/settings.types.js';
import { SettingsModule } from '../../modules/settings/settings.module.js';

export const INVOICE_DUE_DAYS = setting({ key: 'invoices.dueDays', label: 'Days to pay', schema: z.int().min(0), default: 30 });
export const INVOICE_REMINDERS = flag({ key: 'invoices.reminders', label: 'Payment reminders', default: false });
export const INVOICE_SETTINGS = defineSettings([INVOICE_DUE_DAYS, INVOICE_REMINDERS]);

@Module({ imports: [SettingsModule.forFeature(INVOICE_SETTINGS)] })
export class InvoicesModule {}
```

Read the value with `SettingsService`, which that import gives you:

```ts
const days = await this.settings.get(INVOICE_DUE_DAYS);           // for the tenant
const on = await this.settings.enabled(INVOICE_REMINDERS, user);  // for this principal
```

A route can exist only while a flag is on for the caller. Otherwise it is a 404.

```ts
import { RequireFlag } from '../../modules/settings/flag.guard.js';

@Get('beta')
@Can.Anyone()
@RequireFlag(INVOICE_REMINDERS)
beta() {}
```

The options of a declaration:

| Option | Means |
| --- | --- |
| `key` | Dotted, the module first. |
| `schema` | A Zod type the value must pass. The default is checked at start. |
| `scopes` | Where it may be set: `['tenant']` by default. Add `unit` or `user` (a preference). `[]`: only operators set it. `flag()` has all three. |
| `public: false` | Hides it from callers who may not read settings. |
| `secret: true` | A string kept encrypted. Needs `DATA_ENCRYPTION_KEYS`, or the app refuses to start. |
| `permission` | `{ subject, action }` of your own, checked in place of `Setting.update`. |

### A permission of its own

```ts
export const INVOICE_LIMIT = setting({ key: 'invoices.limit', label: 'Limit', schema: z.int(), default: 100, permission: { subject: 'Invoice', action: 'setLimit' } });
// in definePermissions(): Invoice: { actions: { setLimit: [] } }
```

Who holds it writes the setting, users (never while impersonating) and API clients alike; `Setting.update` alone does not.

- It covers every write: `PUT` and `DELETE` at every scope, a person's own preference (`/mine`, so a preference can't step around it) and `set()` called by another module, such as a configuration bundle.
- A unit-limited API client never writes it: a setting is the tenant's.
- The action takes no conditions. The app refuses to start on one that does, or that nothing declares.
- Reading does not change: `Setting.read` still shows non-public settings and the stored values, and the web's settings page asks for it.
- The platform value keeps its own rule, and the operators' CLI is not asked.

A secret is never returned by the API (`value: null`; `source` says whether one is set) and never audited. `settings.get()` returns it. A key rotation re-encrypts it.

Other hooks of `SettingsService`:

- `restrict(SETTING, check)` puts a deployment ceiling on values (400 `setting_not_allowed`). What is already stored stays, so apply the ceiling when you read too.
- `guardWrite(SETTING, check)` refuses a write by a caller with your own `code` (409), such as one that would lock the writer out.
- `anyOn(FLAG, principal)` is true when a stored value of the platform, the tenant, the person or one of their units is true. Rollouts, rules and the default don't count. Use it for policies where `true` is the strict side.
- In a workflow, read a setting inside a step, so a replay sees the value the instance started with.

## Precedence

For a principal, the first of these that holds wins:

1. The operators' **enforced** platform value.
2. The principal's own value.
3. A value of one of their units. An API client limited to a unit is in that one.
4. The tenant's targeting rules.
5. The tenant's value.
6. The tenant's rollout.
7. The operators' platform rules.
8. The operators' platform value or rollout.
9. The default.

`settings.resolve()` also says which one applied (`source`). Stored tenant values are under row-level security. Outside a tenant, a setting is its platform value or default.

A rollout is stable: it draws `sha256(key:tenantId:principalKey)`. Growing it never switches anyone off, and each tenant is drawn apart.

## Targeting rules

A flag can carry up to 20 rules, in order. Each has conditions and an outcome (`value`, or a `rollout` inside the matched group). The first rule whose conditions all hold decides.

| Condition | Params | Holds when |
| --- | --- | --- |
| `principalKind` | `kinds` | The caller is a `user` or a `client`. |
| `role` | `roleIds` | They hold one of these roles. Tenant rules only. |
| `emailDomain` | `domains` | A user's verified email is at exactly that domain (no subdomains). |
| `locale` | `locales` | The user's language matches (`en` covers `en-GB`). |
| `tenantSlug` | `slugs` | They act in one of these tenants. |
| `tenantOperator` | `operator` | The tenant is, or is not, the operators' tenant. |

A rule has up to 10 conditions, each with up to 50 values. A condition that cannot be evaluated does not hold, so it never switches anything on. Nothing stored is executed.

## The settings page

The web app groups settings by the key's prefix. Name your group with `settingsGroup` in your web feature's texts: `apps/web/src/locales/en/phone-numbers.json` for `phoneNumbers.*`. Without it, the heading is the prefix.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/settings` | Anyone signed in | Every setting with your value, its `source`, its type and limits, and what you may do. |
| `GET /v1/settings/{key}` | Anyone signed in | One setting. |
| `PUT /v1/settings/{key}/mine` | Anyone signed in (with a `permission`: its holders) | Sets your preference (`user` scope). |
| `DELETE /v1/settings/{key}/mine` | Anyone signed in (the same) | Drops it. |
| `PUT /v1/settings/{key}` | `Setting.update`, or the setting's `permission` | Sets the value of the tenant, a unit or a principal; a flag may take `rollout` and `rules` at tenant scope. |
| `DELETE /v1/settings/{key}` | `Setting.update`, or the setting's `permission` | Removes a scope's value (`?scope=&scopeId=`). |
| `GET /v1/settings/{key}/overrides` | `Setting.read` | The stored values of every scope. |
| `PUT /v1/settings/{key}/platform` | Operators | `{ value?, enforced?, rollout?, rules? }` for every tenant. `enforced` is a kill switch. |
| `DELETE /v1/settings/{key}/platform` | Operators | Removes it. |

- `Setting.read` and `Setting.update` are for users, never while impersonating.
- Operators hold `Setting.update` in the operators' tenant. The platform routes work in maintenance mode.
- Errors: 400 `validation_failed` or `setting_not_allowed`, 409 with the module's `code`.

`pnpm ops setting:delete <key> --tenant <id|slug>` (or `--platform`) removes a stored value that keeps the app from working. It is audited as `ops.setting-deleted` ([CLI](../../cli/README.md)).

## Limits

- A value is cached in each instance for a minute at most. A change clears this instance at once and the others through Redis.
- A unit value covers the unit's current members, not those of units below it.

## How it works

`SettingsCache` keeps each tenant's overrides and the platform values in memory. A change calls `invalidate()` after its commit, and a Redis message tells the other instances. A read never waits for Redis.

`@RequireFlag()` is custom: NestJS has no first-party flags package ([decisions](../../../../../docs/decisions.md)).

## Remove it

`pnpm module:remove settings` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
It refuses while a module declares settings (`mode`, `forms` and others), so remove those first. The dry run also names the web files to change.
