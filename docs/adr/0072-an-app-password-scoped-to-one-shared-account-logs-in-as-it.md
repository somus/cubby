# An app password scoped to one Shared Account logs in as it

Status: Accepted (decided 2026-12-13)

Decided 2026-12-13 by the owner, option A below. Amends
[ADR 0071](0071-an-imap-login-may-act-as-a-shared-account.md), whose route needs an authzid, and
[ADR 0056](0056-app-passwords-carry-a-fixed-scope.md), whose IMAP login refused a scope without the Personal Account.

## Context

ADR 0071 lets a session act as a Shared Account, so the client finds its Sent, Drafts, Trash and Junk by special use,
but only through AUTHENTICATE PLAIN's authzid. Of the target clients only neomutt with a SASL library sends one
(run in the mutt checklist, 2026-12-11).

Thunderbird, Apple Mail, iOS Mail and aerc log in with a username and a password and nothing else. So for them
`docs/parity.md` Part 3 gap 4 is still open: in `Shared Folders/<label>/` they keep drafts, Sent copies and deletions
in the User's own Account.

ADR 0071 left "a username form for LOGIN" as the follow-up for when a target client needs it; this is that follow-up,
with the options compared.

Two facts shape them:

- An app password may already be scoped to a list of Accounts (ADR 0056). The scope is set by the User at creation
  (`POST /account/app-passwords`, `accountIds`) or by an Operator (`cubby app-password create --account <id>`). Today
  IMAP refuses a scope that leaves out the Personal Account with `NO [AUTHORIZATIONFAILED] This app password does not
  reach the Personal Account`, because IMAP's names are rooted there. So no password that reaches one Shared Account
  alone logs in to IMAP now; giving that case a meaning changes no working login.
- A login is verified by username first: the Directory finds the User, then checks the password against that User's
  app passwords. Every rate limit and log line is keyed by that username.

## Options

### A. A password scoped to exactly one Shared Account logs in as it (chosen)

When all of these hold, the session acts as the scope's Account exactly as ADR 0071 sets out:

- the verified caller's scope lists exactly one Account;
- that Account is a Shared Account the User holds a Grant on;
- no authzid is sent.

What ADR 0071 sets out for that session:

- it holds that Account alone;
- NAMESPACE answers `(("" "/")) NIL NIL`;
- special use is in its Personal namespace (N8 unchanged);
- rights are the User's Role there;
- the Grant is checked again before every command.

The username stays the User's own address.

- Works for every client, LOGIN or PLAIN, with no setting beyond a password: the User makes one password per team
  mailbox and enters it as that client account's password.
- No new grammar, column or migration: the scope already exists and is fixed at creation, so a password's meaning never
  changes under a client. Rate limits and logs stay keyed by the User's address.
- The change is one branch in the session's choice of Account (`sessionAccount`), where ADR 0071's route already ends.
- An authzid sent with such a password must name the same Account, as the scope already makes any other refused.
- A scope of several Accounts without the Personal Account is still refused; its message says to scope a password to
  one Shared Account, or to include the Personal Account.
- The intent is implicit in the scope. A password made only to give an agent one team mailbox over JMAP also opens it
  over IMAP, which it could not before. It reaches nothing it did not already reach, so this is a change of view, not
  of rights.

### B. A username form for LOGIN

The username joins the label and the User's address with a separator, as Dovecot's master users do
(`team@example.com*you@example.com`).

- Also works for every client, with the User's existing password.
- A grammar of Cubby's own: the separator is a legal local-part character, so some address needs escaping or is
  misread. Every limiter and log keyed by username must split it, and SMTP needs the same parse.
- A client that derives the IMAP or SMTP server from the username's domain, or shows it as the account name, sees an
  odd address.
- ADR 0071 declined it for these reasons, and nothing about them has changed.

### C. The Shared Account's label as the username

The client logs in as `team@example.com` with the User's password.

- The most natural setup for the person.
- Not possible as login works: the label names no User, so the Directory has no app passwords to check. Finding
  the User by trying every Grant holder's passwords costs a hash per holder and keys the limits by a shared name. It
  would need passwords that carry their owner's id, a change to every credential. Ruled out.

### D. Keep the authzid route only

Document that LOGIN-only clients use `Shared Folders` with their own Sent, and close gap 4 as partly by design.

- No work and no new behaviour.
- The clients most people use never get a team mailbox's own Sent and Drafts.

## Decision

Option A. It reaches every client, adds no grammar and no schema, reuses ADR 0071's session whole, and turns a refusal
that helps nobody into a working login. Option B would be worth revisiting only if a password per team mailbox proves
too awkward for the people using it.

## Consequences

- `docs/imap-conformance.md` (X3, X5, N1) and `docs/parity.md` (Part 2 item 3; Part 3 gap 4 removed) record that a
  scoped password reaches the Shared Account from any client. `docs/clients.md` gives the setup.
- The double Sent copy of ADR 0071 applies to every such client. SMTP files a copy in the Shared Account's Sent (ADR
  0068), and the client APPENDs its own to the Sent it finds by special use. The client must be set to keep no Sent
  copy: Thunderbird's "Place a copy in" off. Whether Apple Mail and iOS Mail can be set so is to be checked in their
  checklists before `docs/clients.md` recommends them.
- SMTP needs no change: such a password already authenticates. It sends as the Shared Account's Identity where the
  User's Role there allows it, and as no other Account (`docs/smtp-conformance.md` A3, tested in the SMTP session
  suite). The SMTP authzid follow-up of ADR 0071 stays separate.
- JMAP and MCP are unchanged: their Session already lists only the scope's Accounts.
- Tests:
  - a password scoped to one Shared Account logs in by LOGIN and by PLAIN and holds that Account alone;
  - a password is refused `AUTHORIZATIONFAILED`, not counted as a failed login, when it is scoped to one of:
    - a Shared Account without a Grant;
    - another User's Personal Account;
    - two Accounts without the Personal Account;
  - revoking the Grant ends the session.
