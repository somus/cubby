# Mailbox shares write through their letters

Status: Accepted (decided 2026-11-04)

[ADR 0033](0033-mailbox-shares-see-an-email-through-its-memberships.md) shared a Mailbox to read: `l r s`, and a
sharee's one write their own `$seen`. Its second phase lets a share carry the other RFC 4314 letters that RFC 8621 §2's
MailboxRights name.

A Mailbox is still a label on Emails: one Email may be in a shared Mailbox and in others the sharee cannot see. So each
write needs a rule for the Memberships they cannot see. The rules are the owner's answers of 2026-11-04 to five
questions (D1 to D5 below) and the decisions that followed.

Decision: accepted. The owner decided in these rounds:

| Date | Decisions |
|---|---|
| 2026-11-04 | D1 b, D2 a, D3 a, D4 b, D5 a |
| 2026-11-06, on slice 6 | D6, D7, D8 |
| 2026-11-09, on slice 7 | D9 a, D10 b |
| 2026-11-10, on slice 8 | D11 a, with `[LIMIT]` for the caps |
| 2026-11-12 | D12 rejected, D13, D14 |

It was built in eight slices, all shipped:

| Slice | Scope |
|---|---|
| 1 and 2 | the letter `w` and D1 |
| 3 | `i`, `t e` and D2 |
| 4 | Email/set destroy, D3 |
| 5 | creating Emails with `i`, R11 |
| 6 | children with `k`, R8 and D4 |
| 7 | renaming, moving and destroying with `x`, R9 |
| 8 | IMAP SETACL and DELETEACL, D5 |

## The ground rule

- **A Mailbox is a label.** A sharee adds or removes a Membership only in a Mailbox where they hold the letter for it.
  They change an Email's shared Keywords only under `w`. A Mailbox they cannot read (no `l r`) is never written: its
  Memberships stay as they are and are never named to them.
- **Hidden answers `notFound`, never `forbidden`.** An Email, Mailbox or Thread the sharee cannot see is refused exactly
  as one that does not exist (RFC 8621 §9.5, docs/jmap-conformance.md SH6). `forbidden` is for something they see but
  lack the letter to change.
- **Only a caller with shares takes the letter path.** A caller with shares alone (`sharesOnly`) is held to what they
  see. A reader by Grant who also holds Mailbox shares writes Keywords where their Role and shares together give `w`
  (ADR 0031's union). That `w` must cover every Mailbox of the Email, all of which they see. The owner's and other Grant
  holders' calls read no shares table and run the plans they did; their pinned flows move by 0 statements.
- **A sharee's writes never train the owner's Bayes model** ([ADR
  0019](0019-bayes-trains-from-user-labels-in-a-job.md)), for two reasons. The model is the Account's. And a sharee's
  `$junk` is their opinion of mail they were shown, not the owner's label.

## Letters and rights

| Letter | MailboxRights | Slice |
|---|---|---|
| `l r` | `mayReadItems` | ADR 0033 |
| `s` | `maySetSeen` (their own `$seen`, ADR 0024) | ADR 0033 |
| `w` | `maySetKeywords` | 2 (this ADR) |
| `i` | `mayAddItems`, of existing Emails (3) and new ones (5); never on the role Trash or Junk (D2) | 3 and 5, shipped |
| `t e` | `mayRemoveItems`, stored only as a pair | 3, shipped |
| `k` | `mayCreateChild` | 6, shipped |
| `x` | `mayRename`, `mayDelete`; never on a role Mailbox (M3) | 7, shipped |
| `p` | `maySubmit`: never shared (ADR 0031) | none |
| `a` | `mayShare`: never shared (D5) | none (SETACL by its holders: 8) |

`i` without `l r` cannot be stored, as every share reads (ADR 0031). The guard checks that a Mailbox share holds no `p`
or `a`, and holds `t` exactly when it holds `e`.

Take an Account reached by Mailbox shares alone, or by a reader Grant beside them. The Session lists it as `isReadOnly`
false once one of them carries a write letter.

## Owner decisions

### D1, Keywords (slice 2)

A sharee's Keyword write needs `w` on every Mailbox of the Email the sharee sees. Their own `$seen` needs `s` on one of
those (ADR 0033's rule, a departure from RFC 8621's "all", docs/jmap-conformance.md M10).

The hidden Mailboxes do not count, because the sharee cannot see them and a refusal from them would tell them one
exists.

Rejected:

- (a) `w` on every Mailbox, hidden ones included. It refuses for a reason the sharee cannot see, and so names the hidden
  Membership.
- (c) `w` on any one visible Mailbox. It lets a share with `w` on one folder flag mail the owner shared read only
  through another.

### D2, Trash and Junk (slice 3, shipped)

A sharee never holds `i` on the role Trash or Junk. Moving there empties every other Mailbox of the Email
(docs/jmap-conformance.md M5), hidden ones included. So `i` is dropped there, as `x` is on a role Mailbox (M3).

Rejected:

- (b) Empty the hidden Mailboxes too: a write the sharee cannot see.
- (c) Refuse when hidden Memberships exist: a refusal that tells them so.

### D3, Email/set destroy (slice 4, shipped)

A sharee's destroy removes the visible Memberships, and destroys the Email only when none is left. A destroy needs `t e`
on every Mailbox of the Email the sharee sees. They are told it was destroyed.

Rejected:

- (b) Destroy it everywhere, which deletes mail from Mailboxes the sharee was never shown.
- (c) Refuse unless every Membership is removable, which tells them of the hidden ones.

### D4, children of a shared Mailbox (slice 6)

The inherited shares are told. A child a sharee makes copies its parent's shares (ADR 0033, RFC 4314 §4) and tells each
sharee. The owner gets one notice in their Inbox per creating sharee per day, counted against the day's cap.

Rejected:

- (a) Silent inheritance, which hides from the owner who now reads the new folder.
- (c) Today's inheritance, run as the Operator, uncounted and noticed once a share. A sharee making children could use
  it to flood the owner's Inbox.

### D5, who gives new letters

Only a holder of `a` gives new letters. The owner and an admin by Grant give shares. A sharee never holds `a` on a
Mailbox, so cannot share it on.

Rejected: (b) re-sharing by sharees, which lets mail travel further than the owner chose.

### D6, a child's name held by a hidden sibling (slice 6, 2026-11-06)

Such a name is refused without its id, as for a sibling they see. JMAP answers `invalidProperties` on `name`, and IMAP
answers `NO [ALREADYEXISTS]`.

The sharee learns the name is taken and nothing else, as with a card's `uid`. No answer can be the same whether or not
the sibling exists.

### D7, a full share cap (slice 6, 2026-11-06)

The create is `overQuota`. The maker's own share is copied first. With no room for it, the child is not made, so a
sharee never makes a Mailbox they cannot see.

Over IMAP the CREATE is `NO [LIMIT] Too many shares` (owner decision 2026-11-10, D11), as SETACL's caps are. It was `NO
[OVERQUOTA]` until slice 8.

D13 replaced the room for the maker's share alone with room for every copy and a reserve of 100 shares.

### D8, a child counts against the maker's day (slice 6, 2026-11-06)

Each child made through a share counts one of the maker's 100 share changes a day, whatever it copies. So a sharee makes
at most 100 a day, and the notices its copies send other sharees are bounded. Past those 100 share changes, the create
is refused as a share change is.

### D9, what a move shows of hidden Mailboxes (slice 7, 2026-11-09)

Accepted and documented. Two answers to a move tell the sharee that Mailboxes they cannot see exist:

- A move past the nesting depth counts the Mailboxes the sharee cannot see above the new parent and below the Mailbox.
- A move under a Mailbox below it, through one they cannot see, is refused as a move under itself.

No answer can be the same whether or not those Mailboxes exist, as with D6.

Both are checked after the new parent is found visible and giving `k`. So they answer only under a parent the sharee may
make children in. This holds for a create, a move and, since D14, a rename.

Rejected:

- (b) Refusing every move whose subtree or new ancestry holds a hidden Mailbox, which tells them the same.
- (c) Renames without moves, which takes a right the share gives.

### D10, the owner's notices of children and destroys (slice 7, 2026-11-09)

The two are counted apart. A maker gets at most one notice of a child made and one of a Mailbox destroyed a rolling day.
Both count against the day's 20. Past them, at most one line of each goes in the day's digest.

Rejected: (a) one notice a maker a day, whichever they did. It leaves the owner untold of a destroy of their own folder
after a create the same day.

### D11, IMAP SETACL (slice 8, owner decisions 2026-11-10)

The owner chose (a), RFC 4314's answers:

- **Identifier:** the User's Primary Address, as GETACL prints it.
- **Letters:** stored exactly, or refused `NO [CANNOT]`.
- **`c` and `d`:** `c` is `k x` and `d` is `t e` only when the string names none of those members, else nothing. So
  GETACL's string sent back changes no share. This departs from RFC 4314 §2.1.1, which expands them always and so
  grants `x` to an echoed `lrswkc`. After `-` they take every member, as taking more grants nothing.
- **Other refusals:** `anyone`, negative rights and the owner's identifier are `NO [CANNOT]`.
- **Share caps:** `NO [LIMIT]`, for SETACL and for a CREATE through shares alike (D7), while JMAP keeps `overQuota`.

Rejected:

- (b) Any login Address of the User. RFC 4314 §2 reserves these as their identifiers, but they let a SETACL confirm an
  alias as one User's (ADR 0031).
- (c) Widening as `shareWith` does (`w` stored as `l r w`), which grants rights not asked. Or §2's conservative
  narrowing, which turns `-r` into removing the share.
- (d) `NO [OVERQUOTA]` for the caps, where RFC 5530 keeps OVERQUOTA for storage.

### D12, IMAP removal of a sharee the caller does not see (owner decision 2026-11-12)

Considered and rejected. The option was letting DELETEACL or a `-` also name a hidden current sharee. Two reasons count
against it:

- It would serve almost no case. A recorded share edge keeps a sharee visible, and a deleted User's edges go with them.
  So a hidden sharee exists only until an edge job or `forgetSharee` runs.
- The extra call into the Account for a hidden User gave a timing oracle for which addresses are hidden Users.

JMAP `shareWith/<id>: null` removes such a share (docs/imap-conformance.md A3).

### D13, a sharee's children and the share cap (owner decision 2026-11-12)

The last 100 shares are the owner's. Each child copies every share of its parent for one of the maker's 100 share
changes a day (D8). So a sharee holding `k` on a Mailbox with many sharees could fill the Account's 500 shares. After
that, neither the owner nor an admin could share anything.

If a create through shares, with all its copies, would leave the Account fewer than 100 free shares (`SHARE_RESERVE`),
it is now refused. The answer is `overQuota`, and over IMAP `NO [LIMIT] Too many shares` (D11). A create through shares
copies all of its parent's shares or none, never a part. D13 replaces D7's room for the maker's share alone.

A reader by Grant making a child through their Mailbox shares is bound by the reserve too. Only the owner's creates, and
those of Grant holders writing by their Role, are unchanged. They copy what fits, into the reserve and up to the cap.

### D14, a rename in place (owner decision 2026-11-12)

A rename in place needs `k` on a parent the sharee sees, as a move does.

A rename that stayed under its parent needed `x` alone. So its name check answered under a parent the sharee cannot see,
or at the top:

- A name a hidden sibling holds was refused, which probed the owner's folder names there.
- The top level's reserved `Inbox` was refused only at the Account's top. That told whether a Mailbox the sharee sees at
  the top has a hidden parent.

A rename through shares, moving or not, now needs `k` on the parent it ends under, seen by the sharee. It is checked as
a move's is: visible, then `k`, then the cycle, depth and name. A Mailbox they see at the top cannot be renamed by them,
whether at the Account's top or under a parent hidden from them. That is `forbidden` (IMAP `NO [NOPERM]`), as a move to
the top is, before any name is checked.

A reader by Grant holding Mailbox shares is held to the same rule, with the parent's `k` from their Role and shares
together. At the Account's top they are refused as their move there is. The owner's and other Grant holders' renames are
unchanged.

## Consequences

### Keywords and Memberships (`w`, `i`, `t e`)

With `w` a sharee changes an Email's shared Keywords over JMAP and IMAP. The change is a shared Change the owner and
every other User sees, as a Grant holder's is.

With `i` and `t e` (slice 3) a sharee adds an Email they see to a Mailbox they hold `i` on. They remove it from one they
hold `t e` on. Both work over JMAP `mailboxIds` (by path or whole) and IMAP COPY, MOVE, STORE `\Deleted` and EXPUNGE.

The Email's Mailboxes they cannot see are kept, never named:

- A `mailboxIds` patch naming one is answered as one that does not exist: `invalidProperties`, "Mailbox <id> not found",
  as the owner is for a missing id.
- Removing one by path changes nothing.

A JMAP patch that leaves none of the Mailboxes they see is refused with the owner's answer for an Email left in none
(RFC 8621 §4.1.1, docs/jmap-conformance.md M6). This holds whether or not hidden ones remain. Otherwise a success where
hidden Memberships exist and a refusal where none do would tell them which is which. Taking an Email out of everything
they see belongs to Email/set destroy, slice 4 (D3).

IMAP EXPUNGE and MOVE, the protocol's own removals, keep D3's rule already. They remove the selected Mailbox's
Membership alone, and destroy the Email only when no Membership is left. So through IMAP the last visible Membership may
go while hidden ones stay.

Each removal leaves its Tombstone, so a sharee's Email/changes report it (ADR 0033). A reader by Grant holding shares
moves by the same union as for Keywords.

A COPY out of Trash or Junk takes the Email out of it (M5), so it needs `t e` there as a MOVE does. A COPY or MOVE onto
a Membership the target already holds clears its `\Deleted` (IMAP W3) only with `t` there.

D2 is computed where the shares are read (`shareAccessOf`). A share's letters on the role Trash and Junk come without
`i`, so `myRights`, MYRIGHTS, LIST and every write agree. The owner's `shareWith` still shows what they gave.

### Creating Emails with `i` (slice 5, R11)

With slice 5 (R11) a share's `i` creates Emails too, by Email/set create and IMAP APPEND. A create adds the Email to
each of its Mailboxes from none. So it follows a move's and a Keyword write's rules:

- `i` on every Mailbox, never the role Trash or Junk (D2).
- `w` on every one for a Keyword but `$seen` (D1).
- `s` on one for `$seen`, which is the sharee's own and leaves the shared one unset.

IMAP APPEND drops a flag the letters do not write, as it did.

### Answers to a create that would name hidden mail (slice 5, R11)

Four answers would otherwise name what is hidden, so each answers as if it were not there:

- A Mailbox they cannot see in `mailboxIds` is an unknown Mailbox.
- A body part or attachment blobId that names no Email they see, or an Upload, is `blobNotFound`.
- Bytes held only in Mailboxes they cannot see make a new Email on the stored blob, as an APPEND does. Here the owner's
  create answers `alreadyExists`, naming the Email that holds them.
- The Thread (R12, owner decision 2026-11-05) is found only by the own Message-IDs of the Emails they see.

### Threads of a sharee's create (slice 5, R12)

The create's own and cited Message-IDs find the Threads of the visible Emails that carry them as their own. They never
use the `thread_refs` index, whose rows hidden mail writes: a later copy repoints its Message-ID, and an earlier citer
keeps an id's first row.

An id that no visible Email carries, cited by others or never arrived, finds nothing. So a sharee's reply joins no
Thread through it, where the owner's would.

Of those Threads it joins the lowest holding a visible Email of its subject. It merges none, since a merge's survivor
and cap count every Email of each Thread.

Otherwise it gets a new Thread, always. The owner's fallback by subject and participants is not run (owner decision
2026-11-05). It is skipped because its window of the newest Emails of a subject counts hidden mail. That mail could push
a visible match out and so be counted.

A draft saved without reply headers therefore starts its own Thread for a sharee. It links no SMTP Submission's ids,
which only the Account's own Sent copy does.

The new Email's own Message-ID takes no `thread_refs` row another wrote, whether a hidden Email or only a citation wrote
it (owner decision 2026-11-05). Later mail citing that id joins the Thread the row names, never the sharee's, as it
would without their create.

It writes the row only where none is. That is at its create, or when a destroy leaves no owner-origin Email of the
Message-ID and the row went with its Thread. Guard invariant 9 holds the row to the newest owner-origin Email, and to a
live Thread alone for an id only sharees' Emails carry.

### Quota of a sharee's create (slice 5, R11)

The new Email is the Account's. Its size counts against the owner's quota whatever holds its bytes, as if the sharee had
stored them alone (owner decision 2026-11-05).

Each sharee Email of a message references the sharee's shadow of its blob (`share_blobs`, v36). The shadow mirrors the
blob: the same reference count, their live Emails and those a hold keeps, and the same grace period from the last
release.

The first create makes the shadow and charges it the size beyond what the blob itself added:

- nothing for bytes never stored;
- their whole size for bytes a hidden Email, a blob in its grace period, a Submission or a Sieve script holds.

Later creates while the shadow lives, is in its grace or is held add nothing, as a second Email of a stored blob does.

The blob delete job removes the shadow after its grace, and its charge with it. It does not while its blob is
unreferenced and the hash's sole content root (no Submission or Sieve script holds it). That waits for the blob's own
delete, so a create in between revives both, as it would the blob of bytes only the sharee held.

Through a sharee's creates, destroys, re-creates and copies, under a hold or not, the usage then moves as it would for
bytes only they hold, but for what follows. While the shadow is charged, the owner's usage counts those bytes twice,
once for the blob and once for the shadow. The owner accepted this.

### Signals that shared blob accounting leaves (slice 5, R11)

Shared blob accounting leaves these signals, none of which the shadow can close:

- The hidden holders of the bytes changing while the sharee's Emails live. One that arrives after their create keeps new
  bytes' blob after their grace. One present at the create that goes before their last Email does leaves its bytes in
  the usage until the sharee's own grace ends. Either shows a week later in when the usage falls.
- An R2 delete that fails, or a Worker's hold on the object. Either keeps new bytes' blob and its shadow in the usage,
  while a held shadow leaves on time.
- For the moments of one job run, a shadow of held bytes leaving at the pass's start while new bytes' blob leaves on the
  page that reaches it.

### Scratch writes that hide timing (slice 5, R11)

Time is no further signal, for two reasons (owner decision 2026-11-12):

- A sharee's create of bytes a root references puts the same bytes to a fresh scratch key, where the owner's skips the
  put. It deletes the scratch key once it lands.
- An APPEND's preparation streams them there, checked by their SHA-256, and holds them to the soft limit as new bytes.

So neither how long a create takes nor where it is refused tells whether hidden mail holds them.

An object a root references when the create checks is never written from that path. So its metadata stays the first
write's: an inbound message's `envelopeTo`, which a restore reads, or a Sieve script's kind. And no sharee's write meets
R2's limit of about one write a second to its key.

Bytes no root references then are written to their own key, as before. So a hash an uncommitted delivery has just
written can still be written again, as on the owner's path.

A scratch object whose delete fails stays under `up/`, as a fresh put that lands late already can. No row names it, so
it is unreachable and counts in no quota. The weekly reconcile job reports it as an Upload orphan (`blobDrift`) and
deletes it once it is two days old. That is twice an Upload's lifetime, by when no Upload row, a restored one included,
can name its random key.

### Changes, Grant readers and refused creates (slice 5, R11)

The new Email's creation is a Change every User sees, and it trains nothing.

A reader by Grant holding Mailbox shares creates by the same union. Seeing every Mailbox, they thread, take rows and are
charged as the owner.

Email/import, Email/copy, blob upload and the target side of a cross-Account COPY or MOVE stay refused to a sharee
(`createsIn` in the store, `#creates` in the IMAP session). They stay refused because they are uploads or copies into
the Account (docs/jmap-conformance.md SH12).

The owner's and other Grant holders' creates and APPENDs read and write what they did.

### Children with `k` (slice 6, R8)

With slice 6 (R8) a share's `k` makes a child of a Mailbox the sharee sees, by Mailbox/set create and IMAP CREATE. An
IMAP CREATE makes its missing levels each under the last. The child is the Account's.

**Where a child may go.** A create is answered as follows:

- The Account's top is the owner's: a create there is `forbidden` (`NO [NOPERM]`).
- A parent they cannot see answers as one that does not exist.
- A visible parent without `k` is `forbidden`.
- A sibling's name is unique. So a create with the name of one they cannot see is refused, as `invalidProperties` on
  `name` without its id (an IMAP `NO [ALREADYEXISTS]`, as for one they see). No answer can be the same whether or not
  that sibling exists. So the sharee learns the name is taken and nothing else, as with a card's `uid`
  (docs/jmap-conformance.md SH6).
- The nesting depth likewise counts the Mailboxes above the parent they cannot see.

**Copied shares.** The child copies its parent's shares (ADR 0033), the maker's first, ahead of sharing switched off. So
the maker always sees what they made. A create whose copies would leave the Account fewer than 100 free shares is
`overQuota`, and over IMAP `NO [LIMIT]` (D11). This is D13, which replaces D7's room for the maker's share alone.

**Share-change count.** The child counts one of the maker's 100 share changes of the UTC day, whatever it copies (D8).
An IMAP CREATE counts one a level it makes (D8). Past them the create is `rateLimit`, as a `shareWith` change past them
is, and over IMAP `NO [LIMIT]` (RFC 5530).

**Notices.** The copies are made as the Operator's are, and each sharee is told. The owner is told once (D4): one
`share child alarm` a create, in place of a notice a share. The alarm stores one notice in Inbox a maker a rolling day,
counted against the day's 20 single notices; past them it goes in the day's digest. Its subject names no one as the
maker of the changes (D4). The audit log lists every share.

**Undoing an IMAP CREATE.** An IMAP CREATE refused at a later level undoes the levels it made, and their child alarms
with them (`undoMailboxCreate`). So neither the maker's notice of the day nor one of the owner's 20 is spent on them.
Their D8 count stays spent, and the other sharees keep the notices of the share given and taken back.

**Roles.** A create through shares names no role. One that does is `invalidProperties` on `role` before any role Mailbox
is looked up, so role `all` names no hidden Archive (M2).

**Subscription and rights.** The maker's `isSubscribed` is written after their copied share, which subscribes them, so a
create asking for false keeps it. The maker's own `myRights` on the child are their share's on the parent. A later
create in the same JMAP call or IMAP CREATE is checked against them.

**Other callers.** A reader by Grant holding Mailbox shares makes children by the same union, seeing every Mailbox. The
owner's and other Grant holders' creates copy and tell as before; their pinned flows moved by 0 statements.

### Renaming, moving and destroying with `x` (slice 7, R9)

With slice 7 (R9) a share's `x` renames, moves and destroys a Mailbox the sharee sees. It does so by Mailbox/set update
(`name`, `parentId`) and destroy, and by IMAP RENAME and DELETE.

**Role Mailboxes.** A role Mailbox is never renamed, moved or destroyed this way, as `x` drops there (M3). IMAP answers
`NO [CANNOT]`, as it does the owner: the store's policy, not a letter the share lacks. The sharee sees the Mailbox and
its role, so `[CANNOT]` and `[NOPERM]` tell apart nothing hidden.

**Moves.** A move needs `k` on the new parent as a create does, and is answered as one:

- The top is `forbidden` (`NO [NOPERM]`).
- A parent they cannot see answers as one that does not exist.
- A name a sibling they cannot see holds is refused without its id (D6).

**Renames.** A Mailbox under a parent they cannot see shows at the top, so a rename naming no parent leaves it where it
is. A rename that stays needs `k` on the parent as a move there would (D14). So one they see at the top is `forbidden`
(`NO [NOPERM]`) before its name is checked.

**Hidden Mailboxes in a move.** The nesting depth of a move counts the Mailboxes they cannot see above and below. A move
under a Mailbox below it through one they cannot see is refused as a move under itself. As with D6, no answer can be the
same whether or not those Mailboxes exist (D9). Both are checked only after the parent is found visible and giving `k`,
which is `forbidden` first.

**Destroys.** Two destroys are answered as the owner is answered. A destroy with a child is `mailboxHasChild` (`NO
[HASCHILDREN]`) whether or not they see the child. With Emails, all of which they see, it is `mailboxHasEmail` without
`onDestroyRemoveEmails`.

With `onDestroyRemoveEmails`, and with IMAP DELETE, which always removes, emptying the Mailbox needs `t e` there. Every
removal of theirs does (the ground rule). Without `t e` there the destroy is `forbidden` (`NO [NOPERM]`). That tells
nothing hidden, since every Membership of a Mailbox they read is one they see. An empty Mailbox needs `x` alone.

**Emails of a destroyed Mailbox.** Each Email then leaves the Mailbox with its Tombstone and goes only with its last
Membership. This is D3's rule, which the owner's destroy kept already. So one also in a Mailbox they cannot see stays
there. Each removal spends the destroy budget, as a sharee's Email/set destroy does, so no later `rateLimit` in the
request counts the Emails that stayed.

**Shares.** The Mailbox's shares go as at the owner's destroy, each sharee told and floored. A move keeps the Mailbox's
own shares, as the owner's does. Shares are copied only at create, so a move changes no one's reach and tells no one.

A rename, move or destroy is no share change and counts none of the maker's 100 a day (D8). That needs no count, as a
destroy's notices to other sharees are bounded by the Mailboxes the sharee could destroy. Their creates, which are
counted, add to those Mailboxes.

**Owner notices.** The owner is told of a destroy by the same `share child alarm` as of a child made (D4), counted apart
from them. There is one notice of each a sharee a rolling day (D10), counted against the day's cap, and past it one
digest line of each.

A retry of the job tells nothing twice, as it stores its notice in its payload. The child alarm now tells from its
payload. So a child the sharee made and destroyed before the job ran is told as made; only the server's undo of an IMAP
CREATE drops it.

**IMAP RENAME.** An IMAP RENAME through shares checks `x` on the Mailbox before it makes the levels above the new name.
So a refused one makes none and spends no share change. The move under the last level is checked against the maker's
copy of the share there.

**Other callers and cost.** A reader by Grant holding Mailbox shares renames and destroys by the same union. The owner's
and other Grant holders' renames, moves and destroys read and write what they did; their pinned flows moved by 0
statements.

A sharee's rename reads one statement more than the owner's (23 and 22). Their destroy of 50 Emails, half with
Memberships they cannot see, reads two more (500 and 498): their shares, and the owner's notice.

### Email/set destroy (slice 4)

With slice 4 a sharee's Email/set destroy follows IMAP EXPUNGE's rule. It needs `t e` on every Mailbox of the Email they
see, else `forbidden`. It takes the Email out of each of those with its Tombstone. It destroys the Email, its blob
reference released, only when no Membership is left.

They get it in `destroyed` either way, and their Email/changes report it destroyed from the Tombstones (ADR 0033). The
owner's Email/changes report an Email that kept a Membership `updated`.

A removal spends one of the call's destroy budget (docs/jmap-conformance.md E11), as a destroy does. A protected notice
stays as it does from the owner. So neither an answer nor a later `rateLimit` tells the sharee a hidden Membership
exists. An Email in none they see is `notFound`, as one that does not exist.

A reader by Grant holding Mailbox shares destroys by the same union. They see every Mailbox of the Email, so they
destroy it outright. The owner's and other Grant holders' destroys run `destroyEmailBatch` as before. A reader by Grant
whose shares are of other types alone, or who holds none, stays `accountReadOnly`.

### IMAP STORE

IMAP STORE holds a sharee to D1 as JMAP does. Past `w` on the selected Mailbox (`heldMailbox`), a STORE that changes
shared flags needs more. It needs `w` on every Mailbox the sharee sees of each message it changes them on, or it is `NO
[NOPERM]`, naming nothing hidden.

An Email in two shared Mailboxes, `w` on one, is refused through either protocol. FLAGS, which replaces, counts only the
messages whose shared flags it changes, as a whole `keywords` in Email/set does.

The check is per page of a STORE (2,000 messages, `FETCH_META_PAGE`). A STORE over more is refused at the first page
holding such a message, and the pages before it stay written. Checking every UID first would read a large Mailbox's
Memberships whole before writing anything. Nothing without `w` is written either way.

### IMAP for a reader by Grant

IMAP gives a reader by Grant who holds Mailbox shares the same union as JMAP (ADR 0031):

- LIST and MYRIGHTS show the share's letters beside the Role's.
- SELECT and PERMANENTFLAGS follow them.
- Their STORE of shared flags needs `w` on every Mailbox of the message, all of which they see.

Their session reads their shares on each operation, as a sharee's does; other Grant holders' read none.

### IMAP SELECT and PERMANENTFLAGS

IMAP SELECT is read-write with `s` or `w`. PERMANENTFLAGS lists only the flags the letters write: `\Seen` with `s`,
`\Deleted` with `t`, the others with `w`. So a share of `l r w` flags but never marks read.

### Training, statement costs and read-only app passwords

**Training.** Keyword writes through a share, a sharee's or a Grant reader's, are marked (`ChangeOrigin` `sharee`) and
train nothing. IMAP STORE trains nothing for anyone (ADR 0020).

**Statement costs.** A sharee's Email/set reads no statement more than the owner's beyond their shares. That holds
because what they see of an Email is its Mailboxes, which the update reads anyway, kept to those they read. Their
STORE reads each page's Mailboxes in one statement.

A Grant reader's Email/set reads nothing more, as they see every Mailbox, and their STORE reads each page's Mailboxes in
one statement.

For either caller, reading the shares looks up the role of each shared Mailbox in the same statement, for D2.

**Read-only app passwords.** A read-only app password (ADR 0056) still cuts every share to `l r 0`, so `w`, `i` and `t
e` write nothing through it.

### IMAP SETACL and DELETEACL (slice 8)

With slice 8 a holder of `a` on a Mailbox sets and removes a User's Mailbox share by IMAP SETACL and DELETEACL. That
holder is the Personal Account's owner, or an admin by Grant. The commands go through the store path of `shareWith`
(`setMailboxShares`), which brings (docs/imap-conformance.md A3, D11):

- the guard;
- the ceiling;
- the caps;
- the 100 share changes of the day;
- the jobs that tell the Directory, the sharee, the audit log and the owner.

The session asks the Directory for the identifier's Principal and User (`aclTarget`). The Account applies `+` or `-` to
the share it holds, and refuses a set a share does not store exactly.

A sharee never holds `a` (D5): `NO [NOPERM]` on a Mailbox they see, `NO [NONEXISTENT]` on one they cannot.

The owner's SETACL adding `w` to one of a Mailbox's 50 shares runs 29 statements in the Account (a new pin). Every other
pinned flow moved by 0 statements.
