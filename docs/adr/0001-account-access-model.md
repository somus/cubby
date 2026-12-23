# Access is a per-Account Role, and keywords are shared

Status: Partly superseded by ADR 0024 and ADR 0031, amended by ADR 0070

Users reach Accounts only through Grants, one per (User, Account), carrying a Role of reader, member or admin. A personal Account's owner holds an implicit admin Grant and shared Accounts have no owner at all.

Rights are never per Mailbox and keywords including `$seen` are one shared state per Email, even on a team inbox, for two reasons:

- JMAP clients read `myRights` and keywords as Account-wide bundles.
- A per-Mailbox or per-User dimension would spread through the store, change tracking and push. Its benefit is one that team-inbox clients get more cheaply from shared custom keywords.

The Grant table may grow a `mailboxId` column and the store may gain a per-User `$seen` overlay later without changing this model. JMAP Sharing (RFC 9670) is deliberately not implemented. Superseded for `$seen` by [ADR 0024](0024-per-user-seen-overlay.md) (2026-10-21): each User has their own `$seen` over the shared one; every other keyword stays shared. Superseded in part by [ADR 0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md) (2026-10-23): JMAP Sharing is being implemented in slices. Object shares give per-collection rights on top of Grants, the effective rights are their union, and the DO still authorizes only from its own data.

Superseded in part by [ADR 0024](0024-per-user-seen-overlay.md) (2026-10-21): `$seen` is each User's own, over the shared Keyword. Superseded in part by [ADR 0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md) (2026-10-23): one Mailbox, Calendar or Address book may be shared on top of Grants.

Amended 2026-12-03: an Account's admins may list its Addresses in the admin API, but only an Operator adds, moves or removes one (`packages/worker/src/admin/service.ts`). Amended by
[ADR 0070](0070-an-accounts-admins-manage-its-addresses.md) (2026-12-10): an Account's admins add and remove its
Addresses, and move one between two Accounts they are admins of.

## Consequences

- The Worker resolves the Grant from the Directory and passes the Role to the Account's Durable Object in an internal header; the DO trusts it and never reads the Directory.
- `urn:ietf:params:jmap:sieve` and `urn:ietf:params:jmap:mail:share` are advertised on an Account only to its admins (`ADMIN_ONLY` in `packages/worker/src/http/session.ts`), and a method of either from a member or reader answers `accountNotSupportedByMethod`. Otherwise only `isReadOnly` and `myRights` vary by Role.
- Admin-only actions (Grants, Identities, Sieve, Addresses, Account settings) are enforced from the Role by the Account DO and the admin API; they do not appear in `myRights`.
- A Personal Account is undeletable while its User exists and always keeps at least one Address. The last admin Grant on a Shared Account may be removed; an Operator can always grant access again.
- A non-Operator's app password cannot mint, list or revoke app passwords: `/account/*` answers 403 and `/admin` answers `self-` resources 404. So a stolen one cannot leave a replacement behind when it is revoked. An Operator's app password can; revoke a stolen one with every app password it created.
