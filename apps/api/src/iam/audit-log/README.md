# Audit log

The tenant's audit log and sign-in log, read only. [audit](../audit/README.md) writes the entries.

## What it does

- **Audit log:** every entry of the tenant, newest first, each with the actor's name now (`actorName`) and the label it stored (`actorLabel`).
- **Sign-in log:** the sign-ins of the tenant's members, successes and wrong passwords. A wrong password to an unknown address is nobody's. Another tenant's administrators never see them.
- **Record changes** are audited by the records engine: `<item>.created`, `.updated` (field by field), `.deleted`, `.restored`.

## Use it

Add `AuditLogModule` in `app.module.ts` (it is there already) and give a role `Access.readAudit`.

```http
GET /v1/access/audit?action.startsWith=invoice.&at.gte=2026-01-01T00:00:00Z
```

`AuditPolicy` is exported. The AI assistant has read-only `list_audit_log` and `list_sign_ins` tools with the same permission.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/access/audit` | `Access.readAudit` | the tenant's log, newest first |
| `GET /v1/access/sign-ins` | `Access.readAudit` | the tenant's members' sign-ins |

Both are for users only, never while impersonating.

`GET /v1/access/audit` filters (also as `filter` groups, with `sort` and `fields`):

| Field | Operators |
| --- | --- |
| `action` | eq, in, notIn, startsWith; sortable |
| `actor` | eq, in |
| `actorLabel` | eq, contains, startsWith: the stored label, a member's current name or address, or a client's name |
| `targetType` | eq, in, isNull |
| `targetId` | eq |
| `runId` | eq, isNull (a bulk run's entries, or none of a run) |
| `at` | gt, gte, lt, lte, between; sortable |

`GET /v1/access/sign-ins` filters by `user` (eq, in), `method` (eq, in, startsWith), `result` (`success`, `failure`), `ip` (eq) and `at`, and sorts by `at`.

## Limits

- Nothing here writes or deletes. Retention is [audit](../audit/README.md)'s.
- Sign-in entries carry `via` and `userAgent` fields that sign-ins do not fill today.

## Remove it

`pnpm module:remove audit-log` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove modules/lists first (modules/mcp, favorites and views go before it), and edit the web app files the command names.
