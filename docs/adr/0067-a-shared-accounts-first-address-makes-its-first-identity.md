# A Shared Account's first Address makes its first Identity

Status: Accepted (decided 2026-12-10)

Decided 2026-12-10 by the owner. Amends [ADR 0059](0059-a-personal-account-starts-with-its-owners-identity.md),
under which a Shared Account starts with no Identity.

## Context

Sending needs an Identity (ADR 0036). A Shared Account is made with no Address and no Identity
(`POST /admin/accounts`), and only an admin of it can make an Identity. So its members could not send from it, by any
route, until an admin also ran Identity/set or `cubby identity create`.

A Personal Account solved this at its first use (ADR 0059) because its owner's Primary Address is known when the User
is made. A Shared Account has no Address to use until one is added.

The Identities live in the Account's Durable Object, which the Directory reaches only through its outbox and only once
the Account is placed (ADR 0013). The Directory does not know which Identities an Account has.

## Decision

- **Adding an Address to a Shared Account that has no Identity also makes one.** The Identity has that Address as its
  email. It is named with the Shared Account's display name (its `name` unless one was set), the name clients show for
  the Account.
  `POST /admin/addresses` and an Address moved into a Shared Account (`POST /admin/addresses/:address/move`) both
  count. A Shared Account that has any Identity gets nothing. Personal Accounts keep ADR 0059's behaviour.
- **The Account decides, at apply time.** The admin write enqueues a `startIdentity` outbox row with the Account and
  the Address in its transaction. When the row drains, the Account makes the Identity only if it has none, in one
  operation on its queue. A row retried after the Account committed it, or a second Address, finds an Identity and adds
  none.
- **An unused Account takes it at its first use.** The row reaches no object while the Account is unplaced, as every
  outbox call. `accountPlaced` then returns, for a Shared Account with an Address, its earliest Address under its
  display name. The Account writes it in the transaction that records its placement, as ADR 0059 does for a Personal
  Account. That write too is skipped when the Account already has an Identity. So a row that reached the object
  between the Directory recording the placement and the Account committing it does not give it a second.

## Why not the alternatives

- **Checking in the Directory**: it would need to know the Account's Identities, which only the Account holds. A flag
  on the Account row ("first Identity made") would go stale when an admin deletes or makes Identities.
- **Making the Identity when the Shared Account is made**: it has no Address then.
- **Only on the Account's first Address**: a Shared Account whose Identities were all deleted would need an admin
  again; checking for none at apply time covers both with one rule.

## Consequences

- An admin may rename or delete the Identity like any other. Nothing makes it again on its own; an Address added
  while the Account has no Identity does make one, by the rule above.
- An Address removed or moved away before its row drains is followed in the outbox by its `removeIdentities` row,
  which deletes the Identity the earlier row made.
- A Shared Account first used after this change gets the Identity, whenever its Addresses were added. One already used
  with Addresses and no Identity gets none until an Address is added; its admin can make one with Identity/set.
