# IMAP names: namespaces, labels, flattened shares and `/` in names

Status: Accepted (decided 2026-10-25), amended by ADR 0069 and ADR 0071

Decided 2026-10-25, the owner taking each recommendation. RFC text from rfc-editor.org (RFC 2342, RFC 4314, RFC 9208,
RFC 8621 §9.5), read 2026-10-25. Builds the layout [ADR 0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md)
reserved, on [ADR 0034](0034-imap-runs-in-the-worker-holding-the-socket.md)'s session and
[ADR 0033](0033-mailbox-shares-see-an-email-through-its-memberships.md)'s visibility predicate.

## Context

An IMAP session names Mailboxes by path, and a client caches the paths, so every name has to be fixed before a client
sees it and has to stay unique. A User reaches other Accounts by Grants and by Mailbox shares, and:

- Account names are not unique;
- a sharee must not learn the names of Mailboxes not shared with them;
- a JMAP name may hold `/`, IMAP's hierarchy delimiter.

## Decision

- **Three namespaces** (RFC 2342, delimiter `/`):
  - The Personal namespace `""` is the login's Personal Account.
  - `Other Users/<owner>/` holds another User's Personal Account, `<owner>` the owner's ACL identifier (their Primary
    Address, lowercased).
  - `Shared Folders/<label>/` holds a Shared Account.
  - An Account reached by shares is listed while the User is subscribed in it, as the JMAP Session lists it.
  - NAMESPACE names a namespace only while it holds an Account.
  - The namespace's and each Account's own level are `\Noselect`; a Personal top-level Mailbox of the same name gets
    ` (2)` while the namespace is shown.
- **Labels (I1)**: a Shared Account's label is its oldest Address, else its name; when two reachable Accounts would
  render alike, each gets ` (<first six characters of its id>)`. The Directory answers the names
  (`imapAccountNames`), read again only when the caller's Session state moves.
- **Flattened shares (I2)**: with shares alone, the User sees only the shared Mailboxes. Each with a parent they do
  not read is placed at the top of the Account's level, as JMAP shows it with `parentId` null. ` (2)`, ` (3)` on the
  later id tell apart those that would render alike.
- **`/`**: the store refuses `/` in a new Mailbox name (JMAP's M14). A name stored before shows `/` as U+2215
  (DIVISION SLASH). Names resolve only through the session's map of rendered names, never by mapping a name back. So
  a Mailbox whose name holds U+2215 is found by its own rendering, ` (2)` again telling apart two that render alike.
- **One map, one Account per op**: the session lists each reachable Account (one `list` op each, at most six at once)
  into one map from rendered names to (Account, Mailbox). It sends every command to its Mailbox's Account with that
  Account's context, Epoch and letters.
  - Other Accounts' lists are kept while the hub watch is open, until it reports a Mailbox change there or the Session
    state moves.
  - The Personal Account's list is read at every namespace read, as before.
  - An Account that does not answer fails the command `NO [UNAVAILABLE]` rather than vanish from LIST.
  - CREATE and RENAME stay within one Account, never under a namespace's own level, which is reserved for every
    reachable Account.
- **Rights are the Account's**: `list` carries the caller's letters on each Mailbox from the store (`imapMailboxes`).
  Those are a Role's, a role Mailbox without `x`, or a sharee's share letters cut to `lrs`. SELECT, MYRIGHTS and the
  session's checks read them; the store still has the last word on every write.
- **Views of the same letters** (ADR 0031):
  - MYRIGHTS prints them with RFC 4314's virtual `c` and `d`.
  - GETACL prints, for a holder of `a`, a Personal Account's owner with their rights there and each Object share of
    the Mailbox. It never prints a Grant, as `shareWith` leaves Grants out. Amended 2026-12-10 by
    [ADR 0069](0069-grants-are-a-jmap-type-of-their-own.md): GETACL also lists each Grant holder, read only, with the
    letters their MYRIGHTS shows.
  - LISTRIGHTS prints what a Mailbox share may give.
  - QUOTA has one root per Account with STORAGE at the soft limit, and none for a sharee, beside STATUS
    DELETED-STORAGE.
  - Special use is shown in the Personal namespace only. Amended 2026-12-11 by
    [ADR 0071](0071-an-imap-login-may-act-as-a-shared-account.md): an AUTHENTICATE PLAIN authzid naming a Shared
    Account's label makes that Account the session's Personal namespace and its only Account.

## Why not the alternatives

- I1 (b), unique Shared Account names enforced by the Directory: a migration and an admin refusal for a name only IMAP
  shows. I1 (c), the Account id: stable but unreadable.
- I2 (a), the owner's path with `\NonExistent` placeholders: names would match the owner's, but the placeholders name
  Mailboxes the share does not give (RFC 8621 §9.5).
- Escaping `/` reversibly (a `%2F` or modified-UTF-7 scheme): every client would show the escape, and a reverse mapping
  is what makes names collide; resolving by rendered name needs no inverse.
- The labels in `VerifiedCaller`: every credential check would read every reachable Account's Addresses and move the
  Session `state` of every User, for what only an IMAP session uses.
- GETACL listing Grants: a Grant is whole-Account, and SETACL could not change it per Mailbox.

## Consequences

- A User who reaches no other Account pays nothing new: no Directory call and one `list` op per namespace read, as
  before; no pinned flow moved. One who does pays one `list` op per reachable Account at each namespace read, and one
  Directory call per Session state.
- A Primary Address change renames the owner's subtree and an Address removed may rename a Shared Account's; clients
  see a rename, and MAILBOXIDs stay. The Addresses are no part of the Session state, so a session sees such a rename
  only when its Grants or shares next move or it reconnects. Until then the old name still reaches the same Account,
  since names resolve to Account ids. A sharee's flattened names differ from the owner's paths.
- COPY and MOVE across Accounts were `NO [CANNOT]` until [ADR 0040](0040-imap-copy-and-move-across-accounts.md).
- SETACL and DELETEACL were refused `NO [CANNOT]`, shares being set through JMAP, until slice 8 of
  [ADR 0057](0057-mailbox-shares-write-through-their-letters.md) (docs/imap-conformance.md A3).
