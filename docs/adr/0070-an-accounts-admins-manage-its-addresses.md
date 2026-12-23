# An Account's admins add, move and remove its Addresses

Status: Accepted (decided 2026-12-10)

Decided 2026-12-10 by the owner. Amends [ADR 0001](0001-account-access-model.md), whose amendment of 2026-12-03 left
Address changes to the Operator.

## Context

CONTEXT.md's Role and ADR 0001 say an Account's admins manage its Addresses. But the admin API answered an admin's
`POST /admin/addresses`, its move and its `DELETE` with 403: only the Operator could.

A team that runs a Shared Account had to ask the Operator for every Address, and so for its first Identity (ADR 0067).
That kept Shared Accounts the Operator's to set up (`docs/parity.md`, Part 3, gap 3).

Addresses share one namespace per Domain, and a Domain is the Operator's: they set it up in Cloudflare and choose its
routing (ADR 0017).

## Decision

- **An admin of an Account adds an Address to it and removes one of its Addresses**, through the same admin routes
  and CLI commands as the Operator. `authorize` in `packages/worker/src/admin/service.ts` checks it. The Account is
  the body's `accountId` for a create and the Address's own Account for a delete, never one the caller names.
- **A move needs an admin of both Accounts**: the one that holds the Address and the one it goes to. An admin of one
  side alone is refused, so no admin can take another Account's Address or hand one to an Account they do not run.
- **Only on Domains the Operator already set up.** An admin cannot add, change or remove a Domain, nor set its
  Catch-all. An Address on an unknown or not yet routed Domain gets the refusal the Operator gets.
- **The Operator's rules hold unchanged for an admin**:
  - an Address is unique on the server;
  - a Personal Account keeps its last Address;
  - a Primary Address that is not the last one may be removed or moved away, when the User's Primary Address becomes
    the Account's earliest remaining one.
- **A Personal Account's Primary Address is moved or removed only by its owner or the Operator.** It is the owner's
  sign-in name (CONTEXT.md). So another User holding an admin Grant on that Account is refused (403 `forbidden`),
  though they may move or remove its other Addresses.
- Creating and deleting a Shared Account stays the Operator's.

## Why not the alternatives

- **Keeping Addresses the Operator's**: every team change goes through one person, against the Role as CONTEXT.md
  defines it.
- **Letting an admin of the target alone move an Address in**: it would take an Address from an Account whose admins
  never agreed.
- **Letting any admin move or remove a Primary Address, as the Operator may**:
  - an admin by Grant of another User's Personal Account, admin of a second Account too, could take the owner's
    sign-in name away and change how they sign in;
  - the last-Address rule does not stop that once the Account has an alias.

## Consequences

- Any admin of any Account may claim a free local part on any of the Operator's Domains (`postmaster@`, `billing@`)
  first. The Operator sees it in the audit log, which names the admin as actor, and can move or remove it.
- On a Domain routed by Address rules, an admin's Addresses count toward the zone's Cloudflare rule cap like the
  Operator's (`routingRuleLimit`).
- A restricted or scoped app password still cannot use the admin API (ADR 0056, ADR 0065).
