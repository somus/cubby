# An IMAP login may act as a Shared Account

Status: Accepted, amended by ADR 0072 (decided 2026-12-11)

Decided 2026-12-11 by the owner. Amends [ADR 0038](0038-imap-names-namespaces-labels-flattened-shares-and-slashes.md),
whose Personal namespace was always the login's Personal Account.

## Context

IMAP shows special use in the Personal namespace only (`docs/imap-conformance.md` N8). So a client working in a Shared
Account under `Shared Folders/<label>/` finds no `\Sent`, `\Drafts`, `\Trash` or `\Junk` there. It keeps its drafts,
its Sent copy and its deletions in the User's own Account (`docs/parity.md` Part 3, gap 4).

ADR 0038 and again ADR 0068 ruled out showing special use outside the Personal namespace: a client would take a Shared
Account's Sent for its own across Accounts. The owner chose the other route: let a login name the Shared Account it
works in, so that Account is the session's Personal namespace.

AUTHENTICATE PLAIN carries an authorization identity (RFC 4616 §2, the authzid) for exactly this: the authenticating
identity's credentials, used to act as another. The session accepted only an empty authzid or one equal to the
username, and answered any other `BAD`. LOGIN has none.

## Decision

- **AUTHENTICATE PLAIN's authzid may name a Shared Account** the authenticating User holds a Grant on, within their
  app password's scope (ADR 0056). The session then acts as that Account: it is the Personal namespace, its role
  Mailboxes carry special use there (N8 unchanged), and `INBOX` is its Inbox. An empty authzid, or one equal to the
  username, is a login as before.
- **The authzid is the Shared Account's label: its oldest Address**, the one `Shared Folders/<label>/` shows (ADR 0038,
  I1), compared without case. Any other Address of the Account is refused. One identifier per Account, already shown
  to every Grant holder, matches SETACL's rule of a User's Primary Address alone (`docs/imap-conformance.md` A3). The
  login confirms no Address the User was not already shown. A Shared Account with no Address cannot be named, as it
  can be reached in `Shared Folders` by its name only. Reading the label costs one Directory read
  (`imapAccountNames`), only on a login with an authzid; the Grant and scope are checked on the verified caller.
- **The session holds that Account alone.** NAMESPACE answers `(("" "/")) NIL NIL`, and LIST shows neither the User's
  own Account nor any other Grant or Object share. With one Account, no client can file into another Account's Sent,
  and the session stays simple to reason about. A User who wants both runs two client accounts.
- **Rights are the User's Role there**, as through `Shared Folders`: MYRIGHTS, LIST, SELECT and every write read the
  same letters. A restricted app password keeps only what its Permissions give (ADR 0065). A send-only password
  is still refused. GETACL names no owner, as for any Shared Account. The Grant is checked again with the credential
  before every command (ADR 0034): once it is revoked the session ends with `BYE Access revoked`.
- **Refusals.** A wrong password is `NO [AUTHENTICATIONFAILED]`, counted against the rate limits, before the authzid
  is looked at. So the authzid tells nothing to someone without the password.

  With the right password, an authzid naming any of these gets the same
  `NO [AUTHORIZATIONFAILED] Not authorized to act as that account`:
  - no Shared Account;
  - one the User holds no Grant on;
  - another User's Personal Account (Grant or not);
  - an Address other than the label;
  - an Account outside the password's scope.

  That answer is RFC 5530's: the authentication identity may not act as the authorization identity. It is not counted
  as a failed login, as the scope refusals of ADR 0056 and 0065 are not.
- **LOGIN is unchanged.** It has no authzid, and no username form (`team@example.com*you@example.com` and the like)
  is added. Amended by
  [ADR 0072](0072-an-app-password-scoped-to-one-shared-account-logs-in-as-it.md) (2026-12-13):
  a password scoped to exactly one Shared Account acts as it by LOGIN too.
- **The session's log names both.** The `imapSession` log line carries the User's id and the session's Account id.
  The `imapLogins` metric counts the login under the session's Account, the Shared Account here.

## Why not the alternatives

- **Special use outside the Personal namespace** (changing N8): ruled out by ADR 0038 and ADR 0068.
- **Any Address of the Shared Account as the authzid**: friendlier when a team knows the Account by a later Address.
  But a refusal that differs between "an Address of an Account you hold a Grant on" and "the label" is avoided only by
  refusing alike. And then a holder learns which Addresses belong to the Account by trying them. The label is one name
  per Account that every Grant holder already sees.
- **Listing the User's own Account and the other Accounts beside it**: the client would still pick special use only in
  the Personal namespace. But the session would mix two Personal-like views. And a client that searches or files
  across the whole tree could move a message out of the Shared Account into the User's own. One Account per session
  is what a client's account settings expect.
- **A username form for LOGIN**, a separator joining the Shared Account's label and the User's address. It would reach
  clients that cannot set an authzid, which is most of them (Thunderbird, Apple Mail, iOS Mail, aerc). But:
  - it is a grammar of Cubby's own in the username;
  - its separator is a legal local-part character;
  - every rate limit and log keyed by username would have to split it;
  - SMTP would need the same.

  It stays a follow-up for when a target client needs it.
- **Acting as another User's Personal Account by Grant**: a delegate already reaches it under `Other Users`. Gap 4 is
  about team mailboxes, and a delegate's client filing into the owner's Sent is what ADR 0068 declined.

## Consequences

- A client that can send an authzid with AUTHENTICATE PLAIN can be set up as the team's own account: its Sent, Drafts,
  Trash and Junk are the Shared Account's. Of the target clients:
  - neomutt built with Cyrus or GNU SASL passes `imap_user` as the authzid and `imap_login` as the authentication
    identity. Its built-in PLAIN, which it tries first, sends `imap_user` as both, so each connection begins with one
    refused login. This was run in the mutt checklist (2026-12-11, neomutt 20231103 with GNU SASL);
  - mutt as Ubuntu packages it has no SASL library;
  - Thunderbird, Apple Mail, iOS Mail and aerc have no setting for it.
- SMTP files a copy of a send as the Shared Account's Identity in its Sent (ADR 0068). Such a client also APPENDs
  its own copy to the Sent it now finds by special use: two copies. A client set up this way must keep no Sent copy of
  its own (mutt: `record=""`), as `docs/clients.md` says.
- SMTP submission still refuses an authzid other than the username (`docs/smtp-conformance.md`). It needs none: a
  User sends as the Shared Account's Identity with their own login (E1). Accepting the same authzid there is a small,
  separate follow-up if a client insists on sending one. Kept refused on 2026-12-13: no target client sends a
  differing authzid to SMTP, and a password scoped to the Shared Account alone (ADR 0072) sends as it already.
- N8 holds unchanged, and so do ADR 0038's names for every session that logs in as before.
