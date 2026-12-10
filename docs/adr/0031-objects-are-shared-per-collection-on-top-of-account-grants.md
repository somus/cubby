# Objects are shared per collection on top of Account Grants

Status: Accepted (decided 2026-10-23), amended by ADR 0069

JMAP Sharing (RFC 9670) lets a User give other Principals rights on one Mailbox, Calendar or Address book of their
Account (`shareWith`), and names Users as Principals. ADR 0001 gave access only by Grants, a Role over a whole Account,
and left RFC 9670 out. The owner approved sharing and calendar scheduling on 2026-10-23; this ADR records the sharing
model. It amends [ADR 0001](0001-account-access-model.md), which it supersedes in part, the "Sharing is by Account"
section of [ADR 0025](0025-contacts-live-in-the-account-store.md) and the sharing bullet of [ADR
0027](0027-calendars-store-jscalendar-and-expand-on-read.md). It is built in slices; slice 1, read-only Principals,
slice 3, Address book shares, and slice 4, Calendar shares, are in the code; slice 8, Mailbox shares to read, is [ADR
0033](0033-mailbox-shares-see-an-email-through-its-memberships.md).

## Decision

- **Grants stay, Object shares are added.** A Grant is still the whole-Account mechanism and the only route to
  Account-level powers (Identities, Sieve, Addresses, vacation, submission, settings). An Object share gives one
  Principal one collection's rights, set through JMAP `shareWith` by anyone holding `mayShare` there. A User's rights on
  a collection are the union of their Role's and their Object share's. Grants are not listed in `shareWith`; since
  [ADR 0069](0069-grants-are-a-jmap-type-of-their-own.md) they are a JMAP type of their own, and IMAP GETACL lists
  their holders.
- **The Account store is the source of Object shares**, keyed by Principal id; the Directory keeps a derived index of
  who reaches which Account, for routing, the Session and push. The Account DO still never reads the Directory for
  authorization: it reads its own table, so a revocation takes effect at once.
- **Rights are RFC 4314 ACL letters in `packages/store`.** A Role is a letter set, an Object share is a letter set, the
  effective rights are their union, and the grant ceiling is `(new - old) ⊆ held`. JMAP `myRights` and `shareWith` and
  IMAP MYRIGHTS, GETACL, SETACL and LISTRIGHTS are views of the same letters; no rights rule lives only in
  `packages/jmap`. An Object share never carries `p`: sharees cannot send or schedule as the owner.
- **Principals are Users**, `type: "individual"`, each named by their Personal Account id: Bulwark assumes it, it
  survives moves, and it dies with the User. Shared Accounts are no Principals. Principal methods are answered at the
  edge from the Directory (`listPrincipals`, cached per isolate for 60 s), only on the caller's Personal Account, which
  carries the `principals` account capability; every reachable Personal Account carries `principals:owner`.
  Principal/set is `forbidden`, but for a User's own `timeZone` (conformance item SH1): names are the Operator's.
- **Who sees whom** is the Operator setting `principals.visibility`: `all`, `domain` (default: Users whose Primary
  Address is on a Domain where the viewer's Personal Account has an Address) or `none`. Under every value a viewer sees
  each Principal they already reach: themselves, the owner of every Personal Account they hold a Grant on, and (once
  Object shares exist) the owner of every Account shared with them and every Principal in a `shareWith` they can read.
- **One mapping between Principals and IMAP ACL identifiers**, in the Directory: `aclIdentifierOf` gives a Principal's
  Primary Address, lowercased; `principalOfAclIdentifier` takes any Address of a Personal Account that Basic accepts as
  a login (after SASLprep's NFKC) to its owner's Principal. Both answer a Principal the viewer may not see as unknown.
  `anyone`, negative rights (`-`) and group identifiers are refused. Because any login Address names its User, an
  alias or `+tag` of a visible User maps back to them, so an IMAP SETACL could confirm which Addresses are one User's;
  whether to accept only the Primary Address there is a decision for the IMAP phase. ADR 0057's slice 8 accepts only
  the Primary Address (`aclTarget`, D11).
- **IMAP NAMESPACE is reserved now** (RFC 2342, delimiter `/`), so the names IMAP clients cache are fixed before any
  client sees a shared Mailbox: Personal `""` (the login's Personal Account); Other Users `Other Users/<owner login>/`
  for each other User's Personal Account reached by Grant or Object share, `<owner login>` being the owner's ACL
  identifier; Shared `Shared Folders/<Account label>/` for each Shared Account reached. A User reaching an Account both
  ways sees one subtree with the union of rights.
- **The Session lists a shares-only Account only while the sharee is subscribed to a shared record in it** (RFC 9670
  §1.4); sharees are subscribed when a share is made. Grant Accounts stay listed: a Grant is read as a subscription to
  the Account.
- **A new or widened Object share delivers a notice Email into the owner's Inbox**, inserted locally past Sieve and
  protected from destroy and move for 7 days, so a stolen credential cannot share data out unseen (RFC 9670 §6.2).
- **Grant changes respect Object shares**: creating or revoking a Grant forgets a User's own state only when no Object
  share remains, and the reverse.

## Why not the alternatives

- Object shares kept in the Directory and passed in each call: every `shareWith` write would be a synchronous call from
  the DO to the Directory inside a JMAP set, revocation would wait out the 60 s caller cache, and an Account would no
  longer back up, move and restore whole.
- Grants extended with an object column: Grants would become per object everywhere and lose their Account-level
  meaning, which Identities, Sieve and submission rely on.
- Principal ids as User ids: Bulwark's share picker would list the caller, since it drops only the Principal whose id is
  its mail Account's.
- A Principal list of every User: a server for several families or companies would show each everyone; the Operator
  chooses, and `domain` is the default.

## Address book shares (slice 3, 2026-10-23)

Built with these choices made in the code:

- `object_shares` keeps the sharee's User id beside their Principal id: their own state here (their `isSubscribed` of
  a shared book, their state floors) is keyed by User, as ADR 0015 and 0024 key it, and the owner's Account knows no
  User otherwise. The edge resolves the keys of a `shareWith` write against what the caller may see, with their User
  ids, in one Directory call made only for a Request that writes `shareWith`.
- A share always reads (`l r`, or `0` for a Calendar later): a right given alone brings it. `p` is never stored.
- A caller with shares alone reaches the Account with no Role (`InternalContext.access`); the Account then serves only
  the shared types' capabilities (Contacts), so every other method is `accountNotSupportedByMethod`, and posts their
  hub only those types' states and no delivered Email ids. A Grant holder with a share gets the union; the Account
  reads the shares table for them only when the Directory knows of the share.
- A sharee's AddressBook and ContactCard states are Own states with a floor that each share change for them sets. They
  still move, and are pushed, with every change of the type in the Account, and their change ids count every Change
  there; the ids, object counts and contents of what they cannot see do not leave it (docs/jmap-conformance.md SH6,
  SH7).
- A ShareNotification's rights are the sharee's effective ones, Grant included, computed when the `share notice` job
  runs, so a share that changes nothing of them makes none. A Personal Account never used gets none; the Directory
  records the drop.
- The Directory's effects of a User leaving an Account by shares (their hub dropping it, the Account forgetting their
  own state) go through its outbox and never run inside the `setShareEdge` call: the calling Account is inside its own
  job then. Each checks for a Grant first, and the Grant handlers check for a share edge.
- A deleted User's shares are forgotten by every Account they reached (`forgetSharee`); unlike their Grants, an
  undelete does not bring them back.
- After a move, a restore or a point-in-time recovery the Account queues a `share reconcile` job, which tells the
  Directory the Principals its shares name; edges to it from any other are dropped.
- The owner's notice is stored past delivery and the soft limit, kept from destroy and move by `protected_emails`
  (one read of that table for a whole destroy or move batch), and copied to a differing External identity through the
  alert mail, which needs the Operator's `alerts.from`.

## Calendar shares (slice 4, 2026-10-24)

Built on slice 3's shares table, jobs and views, with these choices made in the code:

- CalendarRights are letters with the digits `0` to `3`; `lr` implies `0` and `wite` implies `1 2 3`, and the grant
  ceiling counts an implied right as held, so the owner may give `mayReadFreeBusy`. A Calendar share always carries
  `0`; one with `0` alone is free/busy only: the Calendar is not returned to the sharee, subscribes them to nothing,
  and serves them no Calendars method, while the Directory keeps its edge, marked `Calendar:0` beside `Calendar`, for
  free/busy; the Session, the push hub and `Principal.accounts` leave such an edge out.
- A sharee's value in `shareWith` is the rights as granted, `mayDelete` on the default Calendar included, where their
  `myRights` and ShareNotifications show it false: Bulwark Lite 1.17.1 matches a value to its presets on all eight keys,
  and its "manager" preset would otherwise never match on the default Calendar (docs/jmap-conformance.md CAL1).
- The event rules (who owns an event, which change `mayRSVP` allows) are in `@cubby/calendar`; the store decides with
  them for a caller whose rights are per Calendar: a sharee, or a reader who also holds shares. Their Participant
  identities are their own Addresses, passed by the edge with their display name and Primary Address.
- A sharee is never told of a secret event: removal records say whether the event was secret, and an event made secret
  sets a floor on the CalendarEvent state of the Calendar's sharees instead of reporting it destroyed. A reader whose
  Grant reads every Calendar is told of it destroyed, as any Grant holder is, shares or not.
- CalendarEventNotifications are written by the event write itself, for every change of the shared event by a User
  other than the owner, Grant holders included: one row each, `authorKey` naming who never sees it
  and `ownerOnly` one of a private event; each reader's dismissal is their own Change. Past 1,000 the oldest go, each
  leaving a removal record of who could see it, kept as long as the Changes, so a reader is told of it as destroyed
  only if they could have seen it. An event the owner makes private or secret makes its notifications the owner's
  alone, and sets a floor that refuses a non-owner's earlier notification states. A notification stays with the
  Calendar the event was in when it changed. Grant holders' event writes therefore cost one statement more an event.
- Revoking a Calendar share keeps the sharee's own Calendar and event values only while another share or a Grant on
  the Account remains: the same rows are a Grant holder's own values. They stay under the floor the revocation sets.
  Revoking the last share, with no Grant, runs `forgetUser`, which deletes them; a deleted User's go
  with `forgetSharee`.
- A sharee's CalendarEvent/parse reads no blob, and `sendSchedulingMessages` is `forbidden` for any caller whose
  rights are per Calendar (docs/jmap-conformance.md SH14).

## Consequences

- Principal ids and Account ids share a namespace; RFC 9670 allows it (both are opaque Ids).
- Principal/changes and /queryChanges answer only from the current state; any other is `cannotCalculateChanges`.
- ShareNotifications live in the sharee's Personal Account, which answers their methods for its owner only; Bulwark
  fetches them whenever the Session has `principals`.
- Each Account's state snapshot reads one more state, ShareNotification's, so every write reads one more row.
- An Address added on a new Domain widens whom its Account's owner sees under `domain`; visibility follows the other
  User's Primary Address, so it need not be mutual.
- The calendars Principal capability says `mayGetAvailability` as who may read the Principal's free/busy (ADR
  0027's amendment of 2026-10-24), and `mayShareWith` while the Operator lets Users share.
