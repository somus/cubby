# A Personal Account starts with its owner's Identity, made at its first use

Status: Accepted, amended by ADR 0067 (decided 2026-11-27)

Decided 2026-11-27 by the owner.

## Context

Sending needs an Identity: JMAP EmailSubmission and SMTP submission both refuse a From that matches none (ADR 0036).

No Identity was made with an Account. So a User who only set up a mail client (Apple Mail, Thunderbird) could never
send, and an agent had to run `cubby identity create` first (ADR 0055).

The Identity lives in the Account's Durable Object, which nothing the Directory does creates (ADR 0013), so it cannot
be written when the User is.

## Decision

- **Every Personal Account starts with one Identity**: the owner's Primary Address, named with their display name
  (empty when they have none, as Identity/set leaves it). Every User kind, agents included. A Shared Account starts
  with none. Amended 2026-12-10 by [ADR 0067](0067-a-shared-accounts-first-address-makes-its-first-identity.md): an
  Address added to a Shared Account with no Identity makes one, and a Shared Account first used with an Address starts
  with its earliest.
- **It is made at the Account's first use.** `accountPlaced` returns it with the settings snapshot, from the
  Directory as it is then. The Account writes it in the transaction that applies those settings and records its
  placement. That record is what marks the first use done:
  - a first use that fails before it commits runs again whole;
  - a first use that committed never runs again.

  So there is exactly one Identity, whatever is retried. A replayed idempotent `POST /admin/users` does not reach the
  Account at all.

## Why not the alternatives

- **An outbox row at User creation**: an outbox call reaches only a placed Account (ADR 0013), so the row would wait
  for the first use anyway. And a first SMTP submission could arrive before it drains.
- **A settings field read on every push**: it would cost the Directory a User lookup on every snapshot for a value
  used once.

## Consequences

- An Account first used after this change gets the Identity, whenever its User was created; one already used does
  not.
- A display name or Primary Address changed before the first use is the one the Identity takes.
- The owner can rename or delete it like any other; nothing makes it again.
- One sequence leaves an Account without the Identity:
  1. a settings push reaches the object between the Directory recording the placement and the Account committing it;
  2. the object is then evicted before the commit.

  The Account then keeps that push's settings and starts without the Identity; its owner creates one with
  Identity/set.
