# Access

Who may do what. A role is a set of permissions (an action on a subject, with conditions and optional fields), and administrators edit roles through the access API.

## What it does

- **Routes and services check permissions** with `@Can()` and `AuthorizationService.authorize()` (`@nestjs/authorization`). The policies ask `AccessService`.
- **A route that declares no check is denied.**
- **Nobody grants more than they hold.** A permission goes into a role, or a role to someone, only from a user who holds it without conditions. Only an administrator gives everything.
- **The built-in Administrator role** is never edited or deleted. Each tenant also starts with the seed roles modules declare (`editor`, `unit-lead`, `viewer`).
- **The last active administrator stays.** A tenant always keeps one whose role has no end date, if it had one.
- **Grants may end.** A role given with an end date stops counting at that moment.
- **Changes apply from the next request.** Abilities are cached for a minute at most, and dropped on every instance when a tenant's roles, grants or units change.
- **Every change is audited:** `role.created`, `role.updated`, `role.deleted`, `role.seed-permissions-added`, `user.updated`, `user.seeded`, `user.onboarding-required`.

## Use it

Declare the module's permissions next to its code and register them in its own imports. Texts go in the module's `i18n/en.json` under `permissions.<subject in kebab case>`.

```ts
// invoices.permissions.ts
import { createdBy, definePermissions } from '../../iam/access/permissions.js';
import { inMyUnits } from '../../iam/organization/unit-conditions.js';
import { invoices } from './invoices.tables.js';

export const INVOICE_PERMISSIONS = definePermissions({
  subjects: {
    Invoice: {
      actions: { read: ['mine', 'inMyUnits'], update: ['mine', 'draft'], create: [] },
      conditions: {
        mine: createdBy(invoices.createdBy),
        inMyUnits: inMyUnits(invoices.unitId),
        draft: { where: () => [[invoices.status, 'draft']] },
      },
      fields: { notes: { sensitive: true } },
    },
  },
  seedRoles: [{ key: 'editor', permissions: [{ subject: 'Invoice', action: 'create', conditions: [] }] }],
});

// invoices.policy.ts
@Policy()
export class InvoicePolicy {
  constructor(private readonly access: AccessService) {}
  read(user: Principal | null, invoice?: Invoice) {
    return this.access.can(user, 'read', 'Invoice', invoice);
  }
}

// invoices.module.ts
@Module({ imports: [AccessModule.forFeature(INVOICE_PERMISSIONS)], providers: [InvoicePolicy] })
export class InvoicesModule {}
```

Then check in the controller and the service:

- **One record:** `access.can(principal, action, subject, row)`, or `@Can(InvoicePolicy, 'read')` on a route.
- **A list:** `and(list.where(q), await access.sqlFilter(principal, subject, action))`.
- **A condition is written once**, as column and value pairs that must all hold. An empty list or `undefined` matches nothing. The check of one record and the SQL filter of a list both come from it.
- **Fields:** `redact()`, `redactAll()` and `forbiddenFields()` hide or refuse the fields a principal may not use. `assertQueryFields()` refuses a list query on them (403 `field_forbidden`).
- **Soft delete:** give the subject a `deletedAt` column. A deleted record can only be restored, and `sqlFilter(…, { deleted: true })` lists the recycle bin.
- **After you change roles, grants or units**, call `access.invalidate(tenantId)`. Inside a transaction it waits for the commit. `invalidate(null)` drops every tenant's.

`MembersService` answers who holds what: `active(ids)`, `withRole(role, among?)` and `permitted(action, subject, record)`. `RolesService` is exported too.

## The system principal

Work without a user runs as `system:<key>`, with only the permissions its job declares.

```ts
const REMINDERS_JOB = defineSystemJob({ key: 'reminders', permissions: [] });
// in definePermissions(): systemJobs: [REMINDERS_JOB]
await this.system.run(REMINDERS_JOB, async (system) => { /* … */ }, { tenantId });
```

`system` is `SystemContext`. An undeclared job throws.

## Other kinds of principal

- **Delegated principals** (a caller with no account, iam/auth) hold no permission here. `can()` is false and `sqlFilter()` matches nothing. Their module's own policies decide.
- **Break-glass** (an operator reading another tenant, [iam/break-glass](../break-glass/README.md)) holds every action of the catalog, unconditional, whatever their roles. This holds only in the grant's tenant and its read-only scope (GET, HEAD, OPTIONS; `READ ONLY` transactions), so nothing is written.
- **A unit-limited API client** ([iam/api-clients](../api-clients/README.md)) reads and writes its unit's rows only, on subjects that declare `inMyUnits`. That includes a client with the Administrator role. It never holds an action a subject lists as `tenantWide` (below). Other subjects follow its roles.

```ts
// What is the whole tenant's: such a client reads it, and never changes it.
Product: {
  actions: { read: [], create: [], update: [], delete: [] },
  tenantWide: ['create', 'update', 'delete'],
},
```

Calendars list `Access.manageCalendars`. A declaration of your own may add `tenantWide` to a shipped subject. The app refuses to start on an action nothing declares.

## Seed roles in existing tenants

A permission a later release adds to a seed role's declaration reaches existing tenants too.

- Each start of a process that runs workers (`APP_ROLE` `worker` or `all`) walks every tenant in the background, as `system:seed`.
- It adds what a seed role lacks, audited `role.seed-permissions-added` per role. It never removes.
- It changes only a seed role no administrator has saved. Once one is saved, even renamed, it is theirs for good.
- It does not create a seed role a tenant lacks, since a deleted one looks the same.

## First start

On a deployment's first start, `AccessSeeder` creates the first tenant with Administrator and the seed roles, and its administrator. With `TENANCY=single` that tenant is `Default`. Later starts only flag an administrator still on the placeholder address, when onboarding is on.

## Extension points

Mark one provider with a decorator. There is no registry to edit.

| Decorator | Gives access | Without it |
| --- | --- | --- |
| `@UnitDirectory()` | a user's units (iam/organization) | nobody is in a unit |
| `@ScimMembers()` | members the identity provider provisions (iam/sso): `managedByScim` | nobody is |
| `@MemberAvatars()` | members' pictures: `avatarUrl` | `null` |
| `@AccessRecordFinder('Invoice')` | a record for the explanation route (`?recordId=`), as its asker may read it | that subject takes no `recordId` |

Events (`access.events.ts`):

- `access.member-deactivated`, inside the change's transaction. The actor is an administrator, or SCIM's API client.
- `access.member-deactivation-committed`, the same after the commit.
- `access.member-reactivated`, inside the transaction.
- `access.abilities-changed` (`{ tenantId }`, `null` for every tenant's), on every instance after the commit.

## Routes

All are for users only (an API key is refused), and never while impersonating. "Any access admin" means you hold one of `Access.manageRoles`, `manageUsers`, `manageOrganizationalUnits`, `manageClients`, `impersonate` or `readAudit`.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/access/catalog` | any access admin | every subject, action and condition, and the system jobs |
| `GET /v1/access/roles` | any access admin, or `Access.manageSso` | roles with permissions and member counts |
| `GET /v1/access/roles/{id}` | any access admin | one role, with an `ETag` |
| `POST /v1/access/roles` | `Access.manageRoles` | create a role (409 `role_name_taken`) |
| `PATCH /v1/access/roles/{id}` | `Access.manageRoles` | replace it (409 `role_name_taken`, 409 for Administrator, 412 `precondition_failed`) |
| `DELETE /v1/access/roles/{id}` | `Access.manageRoles` | delete it (409 for Administrator, 412) |
| `GET /v1/access/users` | any access admin, or `Access.manageSso` | members, filtered and sorted |
| `GET /v1/access/users/{id}` | any access admin | one member, with an `ETag` |
| `PATCH /v1/access/users/{id}` | `Access.manageUsers` | activate, deactivate, set roles and end dates |
| `GET /v1/access/users/{id}/explanation` | `manageRoles` or `manageUsers` | why a member may or may not |
| `GET /v1/access/principals` | any access admin | users and API clients as `user:<id>`, `client:<id>` keys |

- **Recent sign-in** is required to create, change or delete a role, and to set a member's roles or reactivate them.
- **Grant rule:** a 403 refuses a permission or role you don't hold without conditions. A 403 `authority_required` refuses acting on a member who holds more than you.
- **`If-Match`:** send the `ETag` of `GET /v1/access/users/{id}` (it covers `active` and `roles`) with `PATCH`. A membership changed since is a 412, so a stale save gives nothing back.
- **Member changes** refuse `name` and `password`: the account belongs to its owner. 409 for deactivating yourself, or removing the last administrator.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `ADMIN_EMAIL` | `admin@example.com` | First administrator's address. The placeholder must be replaced at first sign-in. |
| `ADMIN_PASSWORD` | generated, logged once | First administrator's password. `ADMIN_PASSWORD_FILE` can name a file instead. |
| `ADMIN_ONBOARDING` | `on` | A placeholder address or generated password must be replaced at first sign-in. |
| `ADMIN_TENANT_NAME` | `Operators` | Name of the first tenant, the operators'. |

## Limits

- A role holds at most 100 permissions, each with at most 10 conditions and 50 fields.
- `permitted()` looks at no more than 2000 holders of the permission by default.
- An instance caches at most `MAX_ENTRIES` (10,000) abilities.
- If an invalidation cannot be published to other instances, they keep old abilities for up to a minute.

## How it works

CASL runs in one file, `access.service.ts`. Everything else asks `AccessService` or a policy that does. Test helpers are in `apps/api/test/access.ts`: `accessModules()`, `member()`, `tenantWithAdmin()`, `seededAdmin()` and `roleIds()`.

## Remove it

Do not plan to. `pnpm module:remove access` is refused because nearly every module uses it ([removing a module](../../../../../docs/removing-a-module.md)).
