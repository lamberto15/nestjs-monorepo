# iam/invitations

How people join a tenant. An administrator invites an address (the link is
mailed now) or prepares a member (no link yet), with the roles and units
the membership will have; the person accepts with the link. Routes under
`/v1/access` (`Access.manageUsers`): `POST users` (202), `GET
invitations`, `PATCH invitations/{id}`, `POST invitations/{id}/send` (and its deprecated alias `…/resend`),
`DELETE invitations/{id}`; and `POST /v1/auth/invitations/accept` for the
person (no sign-in needed for a new address).

- **One record** (`invitations`) for the lifecycle: prepared (no link),
  sent (a link until `expiresAt`), expired (send again), accepted; a
  withdrawn one is deleted. A new address for a pending invitation replaces
  an older one to it.
- **The link:** `inv_<tenant id>_<secret>` (256 random bits), only its
  SHA-256 stored; it works once, until `INVITATION_TTL_HOURS`; sending
  again makes a new one and the old stops; a new address withdraws it.
  Every refusal of a link is the same 400 `invitation_invalid`.
- **Limit:** one person mails at most 30 links in 15 minutes, new
  invitations and those sent again counted together (429 `rate_limited`).
  Preparing a member mails nobody and isn't counted.
- **No account is revealed:** inviting reads nothing of accounts and answers
  the same for any address; nobody sets another person's password. A new
  address chooses its password with the link (the link proves the mailbox:
  `emailVerified`); an existing account accepts while signed in as itself
  (401 `sign_in_required`, 403 `invitation_other_account`).
- **Acceptance** is one transaction under the account's and the
  membership's row locks: the membership (never turning a deactivated one
  back on: 403 `membership_inactive`), the invitation's roles (as they
  are now, added to the member's: a role already held is kept as it is,
  and none is taken away) and its units (added).
- **Grant rules:** the inviter must be able to grant every role and place
  people in every unit (`Access.manageOrganizationalUnits`, or a unit of
  theirs or above); sending and changing check it again, and sending makes
  the sender its inviter (`invitedBy`). Acceptance checks the inviter once
  more: one deactivated, removed or demoted since gets the link refused
  (`invitation_invalid`, the invitation left pending to send again); an
  inviter who is no member (an operator who made the tenant) needs an active
  account only. Roles want a recent sign-in. A unit the tenant's IdP manages
  over SCIM is refused (409 `unit_managed_by_scim`), and left out at the
  acceptance when it became the IdP's since.
- **Audit:** `user.invited`, `invitation.prepared`, `.updated`,
  `.sent`, `.resent`, `.revoked`, then `user.joined`.
- **Other modules:** iam/tenants creates an operator's new tenant's first
  administrator's invitation with `InvitationsService.create()` in its
  transaction and `deliver()` after the commit. A new password meets the tenant's
  minimum length (`AuthPolicy.assertPasswordLength`), then goes through
  `BreachedPasswordsService` (iam/account), found at run time.

Variables (invitations.config.ts): `INVITATION_TTL_HOURS`; it reads
`WEB_URL` from core/http and `SERVICE_NAME` from core/observability. Remove: `pnpm module:remove invitations` ([removing-a-module](../../../../../docs/removing-a-module.md)).
