# Invitations

How people join a tenant. An administrator invites an address, or prepares a member to invite later, with the roles and units the membership will have.

## What it does

- **Invite or prepare.** An invitation mails a link now. A prepared member has no link until you send it, and its address may come later.
- **One record for the lifecycle:** prepared, sent (a link until `expiresAt`), expired (send again), accepted. A withdrawn one is deleted.
- **One pending invitation per address:** a new one replaces the older.
- **The link** is `inv_<tenant id>_<secret>` (256 random bits). Only its SHA-256 is stored, and it works once.
- **A new link stops the old one.** Changing the address withdraws the link.
- **Every refusal of a link** is the same 400 `invitation_invalid`.
- **No account is revealed.** Inviting answers the same for any address, and nobody sets another person's password.
- **A new address chooses its password** with the link, which proves the mailbox. An existing account accepts while signed in as itself.
- **Acceptance is one transaction.** The invitation's roles are added to the member's: a role held already stays as it is, none is removed. Units are added.
- **A deactivated membership stays off:** acceptance is refused (403 `membership_inactive`).
- **You can only grant what you hold.** The inviter must be able to grant every role and place people in every unit: `Access.manageOrganizationalUnits`, or membership of the unit or one above it.
- **Sending and changing check this again.** Sending makes the sender the inviter.
- **Acceptance checks the inviter once more.** If they are deactivated, removed or demoted since, the link is refused and the invitation stays pending. An inviter who is no member (an operator who made the tenant) needs only an active account.
- **SCIM units** (managed by the tenant's identity provider) are refused (409 `unit_managed_by_scim`). One that became the provider's later is left out at acceptance, as are deleted roles and units.
- **Audit:** `user.invited`, `invitation.prepared`, `.updated`, `.sent`, `.resent`, `.revoked`, then `user.joined`.

## Use it

```http
POST /v1/access/users
{ "email": "ana@acme.com", "roleIds": [], "send": true }
```

The person opens `WEB_URL/accept-invitation?token=…`, which posts to `POST /v1/auth/invitations/accept`. A new account then signs in; a signed-in one switches tenant with `POST /v1/auth/tenant`.

From another module, as iam/tenants does for a new tenant's first administrator: call `InvitationsService.create()` in your transaction, then `deliver()` after the commit.

## Routes

| Route | Who | Does |
|---|---|---|
| `POST /v1/access/users` | `Access.manageUsers`; recent sign-in when roles are sent | Invite (`send: true`, default) or prepare. 202. 400 `email_required`, 403 `unit_authority_required`, 409 `unit_managed_by_scim`, 429 `rate_limited`. |
| `GET /v1/access/invitations` | `Access.manageUsers` | Invitations not accepted yet. |
| `PATCH /v1/access/invitations/{id}` | the same; recent sign-in to change roles or address | Changes what you send. 404 not pending, 409 `unit_managed_by_scim`. |
| `POST /v1/access/invitations/{id}/send` | the same, recent sign-in | A new link and expiry. 400 `email_required`, 404, 429. |
| `POST /v1/access/invitations/{id}/resend` | the same, recent sign-in | Deprecated name of `send`. |
| `DELETE /v1/access/invitations/{id}` | `Access.manageUsers` | Withdraws it; the link stops. |
| `POST /v1/auth/invitations/accept` | public, or signed in | Accepts. 400 `invitation_invalid`, `password_required`, `password_breached`, `password_too_short`; 401 `sign_in_required`; 403 `invitation_other_account`, `membership_inactive`, `not_while_impersonating`. |

The `/v1/access` routes take user sessions only. A new password meets the tenant's minimum length and the breach check.

## Settings

| Variable | Default | Does |
|---|---|---|
| `INVITATION_TTL_HOURS` | `168` | How long a link works (1 to 720). |

It also reads `WEB_URL` (core/http) and `SERVICE_NAME` (core/observability).

## Limits

- **30 mailed links per person in 15 minutes**, new and sent again together. Preparing does not count.

## Remove it

`pnpm module:remove invitations` is a dry run. iam/tenants and modules/ai use it and go first. The command also names web files to edit by hand. See [removing a module](../../../../../docs/removing-a-module.md).
