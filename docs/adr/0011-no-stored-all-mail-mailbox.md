# There is no stored All Mail Mailbox

Status: Accepted (decided 2026-10-14)

Labels stay Mailboxes (`maxMailboxesPerEmail` null), but the store keeps no All Mail Mailbox (role `all`, IMAP `\All`) and adds no automatic Membership. An Email is in exactly the Mailboxes it was placed in, at least one (RFC 8621 §2), with Trash or Junk still taking the place of every other.

We chose this on 2026-10-14, over the inherited decision that an `\All` Mailbox exists, because real clients collide with a stored one:

- aerc's label mode adds its own virtual "All mail" and hides Archive, so it is listed twice.
- Bulwark's virtual All-mail view double-counts it, and its "Empty folder" can empty it.
- Every client shows two unread badges for each new message.
- meli 0.8.13 never lists new mail live. Its UI drops any Email/changes poll that yields more than one refresh event (meli/src/state.rs), and a new Email in two Mailboxes always yields two.
- 16 of the 29 Fastmail JMAP-TestSuite failures per mode were pinned to it.

Gmail is the only major provider with a stored All Mail. Fastmail and Stalwart have none, and JMAP clients build an All-mail view by query (everything outside Trash and Junk).

This supersedes the `all` Mailbox consequence of [ADR 0004](0004-store-indexes-at-delivery-and-bounds-history.md).

## Consequences

- An archived Email is in Archive. Store migration v8 moves each Email whose only Mailbox was `all` into Archive, removes every `all` Membership with a Tombstone and destroys the Mailbox, writing Changes as normal operations would.
- Imports map Gmail's `[Gmail]/All Mail` (`\All`) to Archive.
- The IMAP layer offers no `\All` folder. A virtual one computed by query stays possible; it is never stored.
