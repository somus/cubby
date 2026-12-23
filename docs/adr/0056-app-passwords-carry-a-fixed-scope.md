# An app password may carry a fixed scope that only takes rights away

Status: Accepted, amended by ADR 0065 and ADR 0072 (decided 2026-11-03)

Decided 2026-11-03 by the owner, from ADR 0055's open consequence.

## Context

An app password acted with every right of its User (ADR 0006): their Grants, their Object shares and, for an
Operator, the admin API. Handing an MCP agent (ADR 0055) or a mail client a person's app password gave it all of
that person's mail.

An Agent with its own Grants narrows that, but costs a User, an Identity and Grants per agent. It also cannot read the
person's own Personal Account read only, since no Grant is ever given on one's own Account.

## Decision

### Two dimensions, fixed at creation

`readOnly` makes the password write nothing; `accountIds`, when set, are the only Accounts it reaches. Both are
columns of `app_passwords` (Directory migration v6).

There is no edit: a different scope is a new password and a revoke. A scope names only Accounts its User reaches when
it is created, at most 100. An unscoped password is exactly what it was.

Amended by [ADR 0065](0065-app-passwords-may-be-restricted-to-named-permissions.md) (2026-12-07): a third dimension,
`allow`, names the only Permissions the password holds (Directory migration v7), which every route enforces.

### The scope is an intersection

The Directory applies it in `verifyCredential` and `resolvePushCaller` (`scopedReach`), so the caller every protocol
builds on already holds the narrowed Roles and Object shares.

The list of Accounts is fixed; the rights within it are read live, as the User's are.

- An Account outside the list is never reached, whatever Grant or share the User is given on it later.
- On an Account in the list, the Role and shares are the User's of the moment:
  - A Grant raised from member to admin raises the password's rights there too. So does a Grant given on an Account
    the list named for its shares.
  - Either raise goes up to a reader's when the password is read only.
  - A Grant or share taken away is gone.
- A reader Grant stays a reader's however the scope reads.

Authorization reads neither the User's kind nor anything beyond the Role, except where a Role cannot express it:

- An Object share's rights come from the Account's own data (ADR 0031). So the edge marks a read-only caller's calls
  (`InternalContext.readOnly`), and the Account cuts its shares to `lr0` (`READ_ONLY_LETTERS`): read and free/busy.
- The admin API authorizes from the User's own Roles in the Directory, which the scope cannot narrow, so a
  scoped password is refused there (403) whatever its User is. It also cannot mint app passwords, as no app
  password can (ADR 0001).

### Read only writes nothing

Owner decision of 2026-11-03.

A read-only password's Roles are a reader's. Beyond that, it is refused the writes a reader may make:

- its own `$seen` and `isSubscribed`;
- a Calendar's own values and alerts;
- the dismissal of a CalendarEventNotification or a ShareNotification.

A reader's exceptions write the owner's real values when the caller owns the Account, so they must not run for one at
all.

Two common points hold it:

- the JMAP edge answers every method that is not a read (`isReadOnlyMethod`) `accountReadOnly` before it reaches an
  Account;
- the Account's IMAP write dispatch (`answerWrite`) answers every write `NO [NOPERM]`.

What each protocol shows:

- An IMAP SELECT answers as EXAMINE does (`[READ-ONLY]`, `PERMANENTFLAGS ()`), so a body FETCH reads as PEEK, and
  a STORE is `NO [NOPERM]`.
- SMTP refuses MAIL with `550 5.7.1`, as for a reader.
- No read marks anything read: JMAP has no implicit `$seen`.
- Push subscriptions are the credential's own configuration, not an Account's data, and may still be made.

### Each protocol keeps its home

- The JMAP Session lists only the scope's Accounts, all `isReadOnly` when read only; a call to another Account is
  `accountNotFound`.
- IMAP's names are rooted at the Personal Account, so a scope without it cannot log in: `NO [AUTHORIZATIONFAILED]`,
  which is not a failed login. Amended by
  [ADR 0072](0072-an-app-password-scoped-to-one-shared-account-logs-in-as-it.md) (2026-12-13): a scope of exactly one
  Shared Account logs in acting as it.
- SMTP authenticates any scope and sends only as an Account where the scope leaves a member or admin Role.

### Push is cut per connection

A User's Push hub registers with every Account of the User and keeps one User-wide caller. A scoped password's caller
is kept for its credential alone and never becomes the User-wide caller.

An EventSource or WebSocket of a scoped password is sent only its Accounts' changes. The scope is stored with the
connection, so it survives hibernation. A Web Push subscription is filtered by its credential's caller as before.

## Consequences

- A person can give an MCP agent their own mail read only, or one team Account, without an Agent.
- The scope is enforced where the caller is built, so a new route built on `VerifiedCaller` is scoped without
  doing anything. A route that authorizes from the Directory by user id, as the admin API does, is not scoped, and
  must refuse scoped callers itself.
- Directory migration v6 adds two columns with constant defaults, a schema change alone: 5 statements and 167 rows
  read at 10,000 app passwords in the Directory bench, recorded in `packages/worker/bench-baseline.json`.
- A Directory dump from before v6 cannot be restored into this build, as for every Directory migration.
- An Operator who wants a CLI profile for administration keeps an unscoped app password for it.
- Principal/getAvailability answers by the Operator's `availability.default` as for any User of the caller's
  Domains (`packages/worker/src/http/principals.ts`, `freeBusyAccess`). So an Account-limited password may still
  read the free/busy, never the events, of a Principal outside its list.
- An IMAP session's watcher hears which of the User's Accounts changed, those outside the scope too. The session
  acts only on Accounts in its scope, so the client sees nothing of those outside it.
