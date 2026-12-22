# IMAP COPY and MOVE across Accounts: a new Email that keeps the source's EMAILID and THREADID

Status: Accepted (decided 2026-10-25)

A User's IMAP session reaches several Accounts (ADR 0038): their Personal Account, Shared Accounts by Grant and other
Users' Mailboxes by share. Each Account is its own Durable Object with its own database and R2 prefix. So a COPY or
MOVE between two of them cannot add a Membership to the source's Email, which is how a COPY works within an Account
(ADR 0035).

[ADR 0020](0020-imap-object-ids-threadid-and-tombstone-retention.md) left the choice open: refuse with `NO [CANNOT]`,
or copy and carry the source's EMAILID and THREADID (RFC 8474 §5.1, §5.2) on the copy. The owner chose the second on
2026-10-25. RFC 6851 §3.3 and RFC 8474 §5 read on rfc-editor.org, 2026-10-26.

Amended 2026-10-26 after the independent review: the owner chose to dedupe a repeated copy, and the target checks a
capability the source signs.

## Decision

### Override columns

`emails.objectEmailId` and `objectThreadId` (v34) hold the object ids as IMAP reported them in the source, null on
every other Email.

- FETCH EMAILID and THREADID show these ids in place of the ids derived from the Email's own (ADR 0020).
- SEARCH EMAILID and THREADID match these ids on a copy and the derived id elsewhere.

A copy of a copy keeps the first source's ids, so a message moved out and back shows the same EMAILID.

The columns hold whole object ids, not an Account id beside numbers. That is because the source is any Account, and
the string is what a client compares.

A partial index (`emails_object_email`, in v34) finds a copy by the id it keeps. The index does so for the dedupe
below and for a top-level SEARCH EMAILID, whose statement starts from the index instead of the Mailbox.

### JMAP ids are unchanged

JMAP never reads the columns: the copy has its own Email id, Thread and `blobId` in the target, and Email/get shows it
as any other Email (docs/jmap-conformance.md E1).

### A new Email, as APPEND makes one

The copy is made as APPEND makes an Email (ADR 0035):

- a fresh UID;
- a new Email also when the target holds the same bytes;
- the source's Keywords as the caller sees them (their own `\Seen`), cut to the letters the caller holds on the
  target;
- the source's INTERNALDATE;
- never `\Deleted` (a copy within an Account is never `\Deleted` either);
- no Sieve;
- none of the source's Authentication-Results trusted (parsed as an import is, `trustAuth` false).

### A repeated copy is the copy already there

The owner chose this on 2026-10-26. It applies when the target Mailbox holds a live copy with the same kept EMAILID and
the same bytes. A COPY or MOVE then answers that copy's UID, `\Deleted` cleared, and makes nothing, as W3 does within an
Account.

So a client that retries after an unknown outcome, or moves again after a `NO`, ends with one copy. Other bytes under
the same EMAILID, which only a source's own bug could give, are another copy.

### The session orders three calls; no Account calls another

The session works per page of 2,000 UIDs (W6). It reads the messages in the source (`fetchMeta` with `forCopy`, which
checks the viewer reads the Mailbox). It then sends their hashes, sizes, dates, Keywords and object ids to the
target's `copyIn` op with the source's capability.

The target checks the capability. Then, in its queue, it checks the Mailbox and `i` and which messages it holds a live
copy of (`copiesHeld`). The target makes all of these checks before it reads a byte.

The target then takes the import lease. It streams each other message from the source's R2 prefix into its own, or
only parses the message when it holds the hash. It then commits the messages in its queue with `appendCopies`, one
transaction, retaining what it wrote as Email/import does.

A call stops at the preparation's 20 s deadline or 16 MiB record budget. It commits what it has and answers the UIDs
made. The session reads the rest in the source again, for a fresh capability, and sends the rest.

For MOVE, each call's copies then leave the source by `expunge` with `moved`, which removes the listed UIDs
`\Deleted` or not. Only then does the session send the copies' COPYUID and expunges.

### The source signs what the caller may copy

`fetchMeta` with `forCopy` answers a capability. The capability is an HMAC over the source Account, the Mailbox, the
User, the page's sorted hashes and an expiry a minute away. Its key is derived with HKDF (SHA-256, info
`cubby imap copy capability v1`) from the internal marker every Account object holds.

The target refuses a `copyIn` with `NO [NOPERM]`, before any R2 read, when its capability:

- does not verify for that source, Mailbox and the target's own caller's User;
- has expired; or
- does not name every hash the target is sent.

So a session can copy only messages the source showed that User in that Mailbox.

### Rights

COPY needs `r` on the source and `i` on the target; MOVE needs `t` and `e` on the source as well. The session checks
them from its LIST letters before it starts, and each store checks them again. A sharee reads a Mailbox share
(`lrs`), so they may copy out of it but neither move out of it nor copy into it.

### Quota and storage are the target's

The bytes are written under the target's prefix and counted in the target's usage. Past the target's soft limit the
copy is `NO [OVERQUOTA]`. The source's blob keeps its own refcount. A MOVE that destroys the source's last Membership
destroys the source Email, and the source Email's blob is collected as any other.

### Failure: duplicate, never lose

The copy commits before the source lets go. So a failure leaves each message in the target, the source or both, never
neither (RFC 6851 §3.3's MUST).

A `copyIn` whose outcome is unknown ends the session with `BYE` (ADR 0034); the source is untouched.

A source removal whose outcome is unknown is idempotent by UID, so it is tried up to three times. An attempt counts
the listed UIDs already gone from the source as removed (the moved expunge answers them in `gone`). So a removal
whose answer was lost still ends the MOVE with OK and its expunges.

After three unknown outcomes the answer is `NO [UNAVAILABLE]`. The messages then stay in both, which RFC 6851 asks a
server not to do (a SHOULD NOT, docs/imap-conformance.md W8). After that `NO`, a removal that did happen reaches the
client at its next sync point, since the removal's UIDs are still in the session's map. A MOVE again then finds the
copies (the dedupe).

A UID still in the source after the removal (a protected share notice) is `NO [CANNOT]`.

## Why not the alternatives

- `NO [CANNOT]`: Thunderbird shows a failed COPY as an error rather than falling back to FETCH and APPEND, and a Shared
  Account's members file its mail into their own folders.
- A target Account that calls the source (as JMAP's Email/copy does with `readForCopy` and `destroyForCopy`): a MOVE
  would then be session → target → source, a two-hop chain. The target would have to answer that chain's failures for
  the session. The session already holds the source's view and the selected Mailbox's map, and it alone reports the
  expunges.
- The session copying the bytes itself into an Upload and APPENDing: two R2 writes and one Account call per message.
- Removing from the source first: a failure between the two calls loses the message.
- Override ids as a separate table: a lookup on every FETCH of EMAILID for what two nullable columns of the row carry.
- No dedupe, every COPY a new Email. Then a client's retry after a lost answer, or a MOVE again after a `NO`, would
  leave a second copy the client never asked for.
- The target calling the source to check each hash: an Account to Account call per `copyIn`. The capability replaces
  that call with one HMAC the source makes while it answers the read it makes anyway.

## Consequences

- The target reads under the source's prefix only hashes the source signed for the caller. The op takes only an
  Account id that is a key prefix of its own (`ACCOUNT_ID`). A leak of the internal marker would let the holder forge a
  capability, as it already lets them forge any internal call.
- Delivery, APPEND and the pinned flows are unchanged: the override write is an UPDATE made only for a copy. No pinned
  perf flow moved (perf-budgets, 2026-10-26). The new pins are:
  - a session MOVE of 500 into a Shared Account (3 calls; 9,091 statements in the source, 14,095 and 1,000 R2
    operations in the target);
  - `appendCopies` of 500 (11,573 statements; 9,070 of bytes held);
  - SEARCH EMAILID in a 10k Mailbox (2 statements, 10 rows read).
- A cross-Account copy is two Emails in two Accounts for JMAP, each with its own Keywords from then on, where a COPY
  within an Account shares one Email's Keywords (W1).
- Within one Account an EMAILID no longer means one Email's Keywords. A copy and the Email it came from, or two copies
  in two Mailboxes, share the EMAILID but not their Keywords. A THREADID splits too: the copy keeps its source's, while
  a reply delivered to the target joins the copy's Thread there and shows that Thread's own THREADID
  (docs/imap-conformance.md W8).
