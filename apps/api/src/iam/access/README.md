# iam/access

Who may do what. Roles of permissions (an action on a subject, with
conditions and optional fields) that administrators edit through the access
API; routes and services check them through @nestjs/authorization
(`@Can()`, `AuthorizationService.authorize()`), whose policies ask
AccessService. CASL runs in one file, `access.service.ts`.

## In a module

Declare the module's permissions next to its code and register them in its
own imports. Texts go in the module's `i18n/<locale>.json` under
`permissions.<subject in kebab case>`.

```ts
// notes.permissions.ts
export const NOTE_PERMISSIONS = definePermissions({
  subjects: {
    Note: {
      actions: { read: ['mine', 'inMyUnits'], update: ['mine'], create: [] },
      conditions: {
        mine: createdBy(notes.createdBy),
        inMyUnits: inMyUnits(notes.unitId), // iam/organization/unit-conditions.ts
        draft: { where: () => [[notes.status, 'draft']] },
      },
      fields: { body: { sensitive: true } },
    },
  },
  seedRoles: [{ key: 'editor', permissions: [{ subject: 'Note', action: 'create', conditions: [] }] }],
});

// notes.policy.ts
@Policy()
export class NotePolicy {
  constructor(private readonly access: AccessService) {}
  read(user: Principal | null, note?: Note) {
    return this.access.can(user, 'read', 'Note', note);
  }
}

// notes.module.ts
@Module({ imports: [AccessModule.forFeature(NOTE_PERMISSIONS)], providers: [NotePolicy, …] })
```

- **A condition is written once**, as column/value data: `where()` returns
  `[column, value | values]` pairs that must all hold (an empty list or
  `undefined` matches nothing). The CASL condition of one record and the
  SQL filter of a list are both derived from it.
- **One record:** `access.can(principal, action, subject, row)`. **A list:**
  `and(list.where(q), await access.sqlFilter(principal, subject, action))`.
- **A unit-limited API client** (iam/api-clients): its context is its
  one unit, and the subject's own `inMyUnits` is added to each of its
  permissions on a subject that declares it (`comparisons()`; an
  administrator role's ALL is first spread to every action), so it reads
  and writes that unit's rows only. Subjects without units are as its
  roles say. `unitContext(principal)` gives the units a principal is in.
- **Fields:** `redact()`, `redactAll()`, `forbiddenFields()`,
  `assertQueryFields()` (403 `field_forbidden`).
- **Soft delete:** `deletedAt` on the subject: a deleted record can only be
  restored; `sqlFilter(…, { deleted: true })` for the recycle bin.
- **After a change to grants or units**, `access.invalidate(tenantId)`
  with the tenant whose roles, grants or memberships changed: once the
  transaction it is called in (if any) commits, that tenant's
  cached abilities go, here and on every instance (Redis pub/sub, the
  message names the tenant); other tenants' stay. `invalidate(null)` drops
  every tenant's, for a change that is not one tenant's. Abilities are
  cached for a minute at most (at most `MAX_ENTRIES` per instance), never
  past a grant's end or a unit membership's start or end.

## Routes

Under `/v1/access` (reading: `AccessPolicy.open`, any permission of access
administration): `GET catalog`; `GET|POST roles`, `GET|PATCH|DELETE
roles/:id` (`Access.manageRoles` to change); `GET users`, `GET|PATCH
users/:id` (`Access.manageUsers` to change); `GET users/:id/explanation`
(why a member may or may not: `manageRoles` or `manageUsers`); `GET principals` (users
and API clients as principal keys).

`GET users/:id` has an `ETag` over the membership (`active`, `roles`): sent as
`If-Match` with `PATCH`, a membership changed since is a 412
`precondition_failed`, so a stale save gives back nothing another
administrator took away. The web app sends it when saving roles.

## First start

`AccessSeeder`, on a deployment's first start: the first tenant
(ADMIN_TENANT_NAME, `Operators`) with Administrator and the declared seed
roles, and its administrator from ADMIN_EMAIL and ADMIN_PASSWORD (generated
and logged once when unset). ADMIN_ONBOARDING (on): a placeholder address or
a generated password must be replaced at the first sign-in.

## Seed roles in existing tenants

A tenant gets the seed roles when it is made; a permission a later release
adds to a seed role's declaration reaches the tenants that already exist
too. Each start of a process that runs workers (APP_ROLE `worker` or
`all`), in the background, walks every tenant as `system:seed`
(`AccessSeeder.reconcileSeedRoles()`, `RolesService.reconcileSeedRoles()`)
and adds to each seed role what its declarations hold and it lacks,
audited `role.seed-permissions-added` per role. It only adds, never
removes, and only to a seed role no administrator has saved: a seed role
whose row was never rewritten (`updated_at` still `created_at`; every save
through the access API rewrites it). Once an administrator saves a seed
role, even only to rename it, the role is theirs and a release never
changes it again, so a permission they took away stays away. A seed role a
tenant lacks is not made: one an administrator deleted looks the same.
Idempotent; two processes at once wait on the roles' lock.

## The system principal

Work without a user runs through `SystemContext.run(JOB, work, { tenantId })`
as `system:<key>`, with only the permissions its `defineSystemJob()`
declares (listed in `systemJobs` of a `forFeature()` declaration).

## Delegated principals

A delegated principal (iam/auth, a caller with no account) holds no
permission here: no role, nothing built in, so `can()` is false and
`sqlFilter()` matches nothing for it. Its module's own policies decide for
it, on the routes that name its type.

## Break-glass

A principal with `breakGlass` set (an operator reading another tenant,
iam/break-glass) holds every action of the catalog
(`catalog.breakGlassPermissions()`), unconditional, whatever its roles, so it
reads every route an administrator may read; only in the grant's tenant, in
its read-only scope (GET, HEAD and OPTIONS; READ ONLY transactions), so
nothing is written.

## Extending it (no registry)

- `@UnitDirectory()`: the provider that tells access a user's units
  (iam/organization). Without one, nobody is in a unit.
- `@ScimMembers()`: the provider that tells which members the tenant's IdP
  provisions (iam/sso): the users routes show `managedByScim`. Without
  one, nobody is.
- `@MemberAvatars()`: the provider that gives the members' pictures
  (modules/attachments/avatars): the users routes show `avatarUrl`.
  Without one, nobody has one (null).
- `@AccessRecordFinder('Note')`: finds a record for the explanation route
  (`?recordId=`), as its asker may read it.
- Events (`access.events.ts`): `access.member-deactivated` (its actor an
  administrator or SCIM's API client), `access.member-reactivated` (iam/sso
  reactivates an account its deprovisioning deactivated),
  `access.abilities-changed` (`{ tenantId }`, null for every tenant's;
  `emit()` on every instance when `invalidate()` drops the cache there:
  modules/realtime re-checks the open sockets and the module rooms they joined).
- `GET /v1/access/roles` and `GET /v1/access/users` also answer whoever
  holds `Access.manageSso` (`openForSso`: the SSO page's pickers).

## Who holds what

`MembersService` answers for other modules: `active(ids)`, `withRole(role, among?)` (the active members holding a role, by key or id) and `permitted(action, subject, record)` (the active members who may do it to that record). modules/approvals resolves its approvers with them.

## Tests

`seed-roles.e2e-spec.ts` (seed roles in existing tenants). `test/access.ts`: `accessModules()`, `member(app, tenantId, ['editor'])`,
`tenantWithAdmin(app)`, `seededAdmin(app)`, `roleIds()`.
