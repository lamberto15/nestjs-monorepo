# Organization

A tenant's organizational units: one tree of divisions, departments and teams, with dated memberships. Permissions can then depend on a record's unit.

## What it does

- **One tree per tenant.** A unit's type (`division`, `department`, `team`) is a label and grants nothing.
- **Memberships are dated.** A member or lead, with `validFrom` and `validTo`. Ended ones are kept as history.
- **Unit conditions** limit what a permission reaches to the user's units (see [Use it](#use-it)).
- **Impact previews** run a change with its checks in a transaction that is rolled back, so nothing changes and nothing is audited.
- **Units the identity provider manages** (SCIM groups, iam/sso) show `managedByScim`. An update, delete, member change or invitation to one is 409 `unit_managed_by_scim`.
- **Changing the tree** takes `Access.manageOrganizationalUnits`.
- **Placing people** takes `Access.manageUsers`, authority over the person, and authority over the unit. You may manage the tree, or belong to the unit or one above it. Making or unmaking a lead takes leading it.
- **Nobody changes their own units** (403).
- **Audit:** `organizationalUnit.created`, `.updated`, `.deleted`, `.member-added`, `.member-role-changed`, `.member-removed`.

## Use it

Give a feature's records a unit with the generator:

```bash
pnpm feature:add invoices --unit
```

Records then carry their creator's unit, and the conditions below can be granted. `--unit fromRequest` lets a create name the unit.

By hand, in a subject's `conditions`:

```ts
import { inMyUnits } from '../../iam/organization/unit-conditions.js';

conditions: { inMyUnits: inMyUnits(invoices.unitId) }
```

| Condition | Reaches records of |
|---|---|
| `inMyUnits` | Your current units only. |
| `inMyUnitsAndBelow` | Your units and every unit below. |
| `inMyUnitsAndAbove` | Your units and every unit above (a pool kept at "Sales" reaches "Sales / North"). |
| `inUnitsILeadAndBelow` | Units you lead, and below. |

`unitConditions(column)` gives all four.

- **System jobs** have no units, so these match nothing for them.
- **API clients** have none either, unless limited to one (iam/api-clients). Such a client is in that unit alone, and each of its permissions on a subject with units holds there only.

`OrganizationService` (exported) answers:

- `unitsOf(userId, { below, role })`: "my units".
- `ancestry(unitIds)`: the units above, level by level.
- `currentMembers(unitIds)`: who is in them (modules/approvals uses it for "the lead of my unit").

To mark units as managed by an identity provider, put `@ScimUnits()` (`scim-units.ts`) on one provider. iam/access reads units through `OrganizationUnitDirectory`, so access never imports this module.

## Routes

All take user sessions. "Open" means any permission of access administration.

| Route | Who | Does |
|---|---|---|
| `GET /v1/access/organizational-units` | open | Every unit, top first, with depth and member count. |
| `POST /v1/access/organizational-units` | `Access.manageOrganizationalUnits` | Creates a unit. 409 `unit_name_taken`. |
| `PATCH /v1/access/organizational-units/{id}` | the same | Renames, retypes or moves it with its subtree. 409 `unit_name_taken`, `unit_managed_by_scim`, or a move under itself. |
| `POST /v1/access/organizational-units/{id}/impact` | the same | Who would gain or lose reach if it changed like that. |
| `DELETE /v1/access/organizational-units/{id}` | the same | Deletes an empty unit. 409 `unit_not_empty`, `unit_managed_by_scim`. |
| `GET /v1/access/organizational-units/{id}/members` | open | Current and ended memberships. |
| `POST /v1/access/organizational-units/{id}/members` | `Access.manageUsers` | Adds a member or lead. 403 (yourself, `authority_required`, `unit_authority_required`), 409 already a member or `unit_managed_by_scim`. |
| `PATCH /v1/access/organizational-units/{id}/members/{userId}` | the same | Changes the role: ends the membership and starts a new one. |
| `POST /v1/access/organizational-units/{id}/members/{userId}/impact` | the same | What that role change would do. |
| `DELETE /v1/access/organizational-units/{id}/members/{userId}` | the same | Ends the membership now; history stays. |

## Limits

- **Names are unique among siblings**, ignoring case, up to 120 characters.
- **One open membership** per unit and person.
- **A unit is empty** when it has no child unit, no current or future membership and no record referring to it.
- **An impact preview** compares at most 500 users and says `truncated`.

## Remove it

`pnpm module:remove organization` is a dry run. iam/api-clients, iam/auth-policy, iam/invitations, iam/personal-data, iam/sso and modules/approvals, choices, data-transfer, people, records, retention, settings, shares, templates and views use it and go first. It also names app code and web files to edit. See [removing a module](../../../../../docs/removing-a-module.md).
