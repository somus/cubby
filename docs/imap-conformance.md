# Where Cubby departs from the IMAP specs, and why conformance checks fail

Part 1 lists every place where Cubby's IMAP server departs from an IMAP RFC, narrows it, extends it or picks one reading of it, with the reason. Part 2 says how the ImapTest runs are judged and what they found; the reason for each failing or skipped test is in its pinned table, `packages/conformance/expected/imaptest.json`. Update an item here in the same commit as a change to the behaviour it describes. The JMAP counterpart is [jmap-conformance.md](jmap-conformance.md); where an IMAP rule comes from the store the two protocols share, the JMAP item is named.

This document describes the code. RFC quotes are from the rfc-editor.org text. Cubby advertises IMAP4rev1 and IMAP4rev2 (RFC 9051 Appendix A): a session is IMAP4rev1, under RFC 3501, until the client sends `ENABLE IMAP4rev2`, and RFC 9051 after it. Items cite RFC 3501 where both revisions say the same.

Kinds used below:

| Kind | Meaning |
|---|---|
| Deviation | The code does something an RFC MUST or SHOULD rules out. |
| Narrowing | The RFC allows it, but Cubby accepts or offers less than most servers. |
| Interpretation | The RFC leaves the choice to the server; this is the choice Cubby made. |
| Extension | Not in any RFC; Cubby's own. |

# Part 1. How and why Cubby differs from the specs

## Summary

| # | Item | Spec | Kind |
|---|---|---|---|
| X1 | IMAP4rev1 and IMAP4rev2 are both advertised; IMAP4rev2's forms come only after `ENABLE IMAP4rev2`; UTF8=ACCEPT, BINARY's APPEND and SEARCHRES for IMAP4rev1 are not offered | RFC 9051 Appendix A, RFC 6855, RFC 3516 | Interpretation |
| X2 | Extensions not offered: NOTIFY, SEARCHRES, CONTEXT, CATENATE, MULTIAPPEND, URLAUTH, METADATA, QUOTASET | various | Narrowing |
| X3 | Logins only over TLS, with an app password, by LOGIN or AUTHENTICATE PLAIN; PLAIN's authzid, or a password scoped to one Shared Account, may name a Shared Account to act as | RFC 3501 §6.2, RFC 9051 §11.2, RFC 4616 §2 | Narrowing |
| X4 | Limits: input caps, 24 connections per User, idle and renewal ends with BYE | RFC 3501 §5.4, RFC 7888 | Interpretation |
| X5 | A scoped app password reaches only its Accounts; a read-only one selects as EXAMINE and writes nothing; a restricted one writes what its Permissions allow, and MOVE within an Account needs only `mail:organise`; one without the Personal Account, or holding `mail:send` alone, is `NO [AUTHORIZATIONFAILED]` | RFC 5530 §3 | Extension |
| X6 | COMPRESS=DEFLATE after login: level 1 with a 2^13 window out, a sync flush per response batch | RFC 4978 | Interpretation |
| N1 | Three namespaces: Personal, Other Users and Shared; a sharee's Mailbox under a hidden parent sits at the top of its Account; a login acting as a Shared Account has that Account alone | RFC 2342, RFC 4314 | Interpretation |
| N2 | A `/` inside a Mailbox name is shown as U+2215; two names shown alike get ` (2)` | RFC 3501 §5.1 | Interpretation |
| N3 | Special-use roles are fixed: CREATE with USE is `NO [USEATTR]`, a role Mailbox is never renamed or deleted | RFC 6154 §3 | Narrowing |
| N4 | `RENAME INBOX` is `NO [CANNOT]` | RFC 3501 §6.3.5 | Narrowing |
| N5 | DELETE of a Mailbox with children is `NO [HASCHILDREN]` | RFC 3501 §6.3.4, RFC 9051 §6.3.5 | Interpretation |
| N6 | CREATE subscribes, and a subscription belongs to its Mailbox: it goes with a DELETE, and a missing name cannot be subscribed | RFC 3501 §6.3.6 | Deviation |
| N7 | Under IMAP4rev2 names are UTF-8 only: `&` is itself, control characters show as U+FFFD, and a new name that is not Net-Unicode is BAD | RFC 9051 §5.1 | Interpretation |
| N8 | Special use is shown in the Personal namespace only | RFC 6154 §2 | Interpretation |
| N9 | DELETE removes a large Mailbox's messages after the answer, 250 at a time | RFC 3501 §6.3.4 | Interpretation |
| F1 | No `\Recent`: RECENT is 0 under IMAP4rev1, SEARCH RECENT and NEW match nothing, OLD matches everything | RFC 3501 §2.3.2 | Narrowing |
| F2 | FLAGS lists the system flags and a fixed table; a Keyword outside it is announced with a new FLAGS before it is shown | RFC 3501 §7.2.6 | Interpretation |
| F3 | `\Deleted` is per Mailbox, but setting it moves the Email's MODSEQ in every Mailbox | RFC 7162 §3.1 | Interpretation |
| F4 | STATUS UNSEEN counts drafts, unlike JMAP's `unreadEmails` | RFC 3501 §6.3.10 | Interpretation |
| F5 | Message bytes are served as stored: a bare LF is not rewritten and RFC822.SIZE is exact | RFC 3501 §2.3.4 | Interpretation |
| F6 | ENVELOPE addresses as written: a source route is the at-domain-list, groups are marked, encoded words are left encoded | RFC 3501 §7.4.2 | Interpretation |
| F7 | SELECT always answers HIGHESTMODSEQ, with CONDSTORE on or not; under QRESYNC every FETCH answer carries UID | RFC 7162 §3.1.2, §3.2.4 | Interpretation |
| F8 | BINARY sends decoded bytes with their line ends as decoded, and always as a literal8 | RFC 9051 §6.4.5 | Deviation |
| F9 | PREVIEW is the stored preview JMAP's `preview` reads, never NIL, LAZY or not | RFC 8970 §3 | Interpretation |
| W1 | COPY and MOVE keep the Email: the same EMAILID and Keywords shared with the source; across Accounts a new Email with the source's EMAILID and THREADID (W8) | RFC 3501 §6.4.7, RFC 8474 §5.1 | Interpretation |
| W2 | Trash and Junk hold an Email alone: a COPY into or out of them takes it out of the other Mailboxes | RFC 3501 §6.4.7 | Deviation |
| W3 | A COPY or MOVE into a Mailbox that already holds the Email adds nothing, and COPYUID names the UID it has there | RFC 4315 §3 | Interpretation |
| W4 | APPEND always makes its own Email, also of bytes the Account already holds | RFC 3501 §6.3.11 | Interpretation |
| W5 | EXPUNGE of an Email's last Membership destroys the Email; a protected share notice stays | RFC 3501 §6.4.3 | Interpretation |
| W6 | Writes go in pages of 2,000 messages: a COPY or MOVE whose later page fails leaves the earlier pages applied | RFC 3501 §6.4.7 | Deviation |
| W7 | MOVE reports only the session's own removals; another session's come at the next NOOP, CHECK, EXPUNGE or IDLE | RFC 3501 §7.4.1 | Interpretation |
| W8 | COPY and MOVE across Accounts make a new Email in the target that keeps the source's EMAILID and THREADID, or answer the copy already there; a MOVE whose source removal fails leaves the message in both Mailboxes | RFC 3501 §6.4.7, RFC 6851 §3.3, RFC 8474 §5 | Deviation |
| W9 | A body FETCH without PEEK answers FLAGS whether they changed or not | RFC 3501 §6.4.5 | Interpretation |
| A1 | GETACL lists a Personal Account's owner, each Grant holder with their Role's rights, and the Mailbox's Object shares | RFC 4314 §3.3 | Interpretation |
| A2 | LISTRIGHTS offers what a Mailbox share gives: `lr`, `s`, `w`, `i`, `k`, `x` and `te` | RFC 4314 §3.7 | Narrowing |
| A3 | SETACL and DELETEACL write a User's Mailbox share as `shareWith` does, its letters stored exactly or refused; `c` and `d` expand only alone | RFC 4314 §2, §2.1.1, §3.1, §3.2 | Deviation |
| Q1 | One quota root per Account, with STORAGE at the soft limit; a sharee is shown none | RFC 9208 §4.1 | Interpretation |
| Q2 | STATUS DELETED-STORAGE is the size of the `\Deleted` messages, in KiB | RFC 9208 §4.1.4 | Interpretation |
| S1 | BODY and TEXT match words and phrases, the last word as a prefix, not substrings | RFC 3501 §6.4.4 | Interpretation |
| S2 | TEXT covers the subject, the addresses, the body text and attachment names, no other header field | RFC 3501 §6.4.4 | Narrowing |
| S3 | SENTBEFORE, SENTON and SENTSINCE compare the Date header's day in UTC | RFC 3501 §6.4.4 | Deviation |
| S4 | HEADER reads the stored header block, which ends at 256 KiB | RFC 3501 §6.4.4 | Narrowing |
| S5 | FROM, TO, CC and BCC match addresses and display names, not group names | RFC 3501 §6.4.4 | Narrowing |
| S6 | SEARCH limits: `NO [LIMIT]` past the search budget, 64 keys, 32 substring and HEADER keys, a 998-character field name, a 1,024-character string or 64 words, US-ASCII and UTF-8 only, new UIDs held back until a sync point; HEADER Message-ID of a whole id finds the stored id only | RFC 3501 §6.4.4 | Deviation |
| T1 | SORT and THREAD compare strings by i;unicode-casemap, without advertising I18NLEVEL=1 | RFC 5256 §7 | Deviation |
| T2 | FROM, TO, CC, DISPLAYFROM and DISPLAYTO read the stored address lists: a group sorts by its first member, an empty group as no address | RFC 5256 §3, RFC 5957 §3 | Deviation |
| T3 | The sent date is the Date header as JMAP's `sentAt` parses it, else INTERNALDATE | RFC 5256 §2.2 | Interpretation |
| T4 | REFERENCES reads the last 50 References ids and the first Message-ID id the store keeps | RFC 5256 §3 | Deviation |
| T5 | SORT and THREAD limits: SEARCH's, and `NO [LIMIT]` past 16 Mi characters of fields; ESORT's RETURN takes MIN, MAX, COUNT and ALL only | RFC 5256 §3, RFC 5267 §3.1 | Narrowing |
| D1 | IDLE keepalives, revalidation and its 30-minute end | RFC 2177 | Interpretation |
| D2 | iOS Mail gets no background push: it fetches at its own interval | RFC 2177 | Narrowing |

## Capabilities and the session

### X1. IMAP4rev1 and IMAP4rev2

- RFC 9051 Appendix A: a server may advertise both revisions. A client that wants IMAP4rev2 "MUST issue an "ENABLE
  IMAP4rev2" command", and the server "MUST NOT generate UTF-8-quoted strings" before it. Appendix E lists what
  IMAP4rev2 changed; Appendix B leaves BINARY's APPEND to the BINARY capability.
- Cubby:
  - CAPABILITY names `IMAP4rev1` and `IMAP4rev2` with:
    - LITERAL+, ID, ENABLE, NAMESPACE, UNSELECT, CONDSTORE, QRESYNC, LIST-EXTENDED, LIST-STATUS, SPECIAL-USE, CHILDREN,
      STATUS=SIZE, OBJECTID, PREVIEW, ESEARCH, SORT, SORT=DISPLAY, ESORT, THREAD=ORDEREDSUBJECT, THREAD=REFERENCES,
      UIDPLUS, MOVE, IDLE, ACL, RIGHTS=texk, QUOTA and QUOTA=RES-STORAGE;
    - after login also `APPENDLIMIT=<maxSizeUpload, at most 26214400>` and `COMPRESS=DEFLATE` (X6);
    - before login `SASL-IR AUTH=PLAIN` over TLS or `LOGINDISABLED` without it.
  - `ENABLE IMAP4rev2` answers `* ENABLED IMAP4rev2`, and from then on:
    - SELECT and EXAMINE send the Mailbox's LIST response and no RECENT.
    - A SELECT with a Mailbox selected sends `[CLOSED]`.
    - SEARCH answers ESEARCH with RETURN or without. RETURN (SAVE) keeps the matches for `$` (SEARCHRES), and SAVE alone
      answers no ESEARCH.
    - Mailbox names are UTF-8 (N7) and quoted strings may carry UTF-8.
    - STATUS DELETED counts the `\Deleted` messages.
    - BINARY, BINARY.PEEK and BINARY.SIZE decode base64 and quoted-printable (F8). A part with any other written
      transfer encoding but `binary` is `NO [UNKNOWN-CTE]`.
  - CHECK, LSUB, the RFC822 items and STATUS RECENT (always 0), which IMAP4rev2 deprecates, are still answered.
  - Every unsolicited FETCH carries UID in both revisions.
  - Without the ENABLE the session is IMAP4rev1: SEARCH answers `* SEARCH`, `$` names nothing, and STATUS DELETED and a
    BINARY fetch are BAD.
  - `ENABLE UTF8=ACCEPT` enables nothing.
- LITERAL+ is advertised, so a non-synchronizing literal may be as large as the caps allow (X4): IMAP4rev2's 4096-octet bound for LITERAL- (RFC 7888 §4) does not apply. BINARY is not advertised, so APPEND takes no literal8.
- Why: the owner chose to build IMAP4rev2 before going live (ADR 0034); every target client works with IMAP4rev1 and extensions, and the ENABLE keeps them exactly as they were.
- Effect on clients: none for IMAP4rev1 clients; aerc and others that prefer IMAP4rev2 enable it.
- Code: `packages/worker/src/imap/session.ts` (`CAPABILITIES`, `#enable`, `#selectResponses`, `#search`, `#fetch`), `packages/worker/src/imap/fetch.ts` (`writeBinaryItem`), `packages/imap/src/fetch.ts` (`binarySection`).

### X2. Extensions not offered

- Cubby: NOTIFY, SEARCHRES (`$` names no messages before `ENABLE IMAP4rev2`, X1), CONTEXT=SEARCH and CONTEXT=SORT, CATENATE, MULTIAPPEND, URLAUTH, METADATA, UIDBATCHES, CREATE-SPECIAL-USE and QUOTASET are not advertised. SETQUOTA is `NO [NOPERM]`, quotas being the Operator's.
- Why: no target client needs them.
- Effect on clients: none for the target clients. ImapTest skips the tests of these extensions.
- Code: `packages/worker/src/imap/session.ts` (`CAPABILITIES`, `#setQuota`).

### X3. Logins only over TLS

- RFC 9051 §11.2 makes implicit TLS on port 993 the MUST and the cleartext port a SHOULD; RFC 3501 §6.2.3 lets a server refuse LOGIN without TLS (`LOGINDISABLED`).
- Cubby:
  - A connection the transport does not assert as TLS is offered `LOGINDISABLED`, and LOGIN or AUTHENTICATE is
    `NO [PRIVACYREQUIRED]`.
  - The only SASL mechanism is PLAIN, with or without SASL-IR; others are `NO [CANNOT]`.
  - The password is an app password of the User (ADR 0006), and the username one of their Personal Addresses.
  - PLAIN's authzid is one of:
    - empty;
    - the username;
    - the label of a Shared Account the User holds a Grant on within the password's scope. The label is its oldest
      Address, as `Shared Folders/<label>/` shows it, in any case. The session then acts as that Account (N1,
      [ADR 0071](adr/0071-an-imap-login-may-act-as-a-shared-account.md)).
  - With the right password, any other authzid is `NO [AUTHORIZATIONFAILED] Not authorized to act as that account` (RFC
    5530). That covers no such Account, no Grant, another User's Personal Account and another Address of the Account.
    The answer is alike for each and is not counted as a failed login.
  - A wrong password is `NO [AUTHENTICATIONFAILED]` before the authzid is read.
  - LOGIN has no authzid and logs in as the User, with one exception
    ([ADR 0072](adr/0072-an-app-password-scoped-to-one-shared-account-logs-in-as-it.md)). A password whose scope (ADR 0056) is
    exactly one Shared Account the User holds a Grant on acts as that Account. It does so by LOGIN, or by PLAIN with an
    empty authzid or one naming it.
  - Three failed logins close the connection.
  - Failures are rate limited per client address and username, after the password is verified, so a correct password
    always passes ([ADR 0034](adr/0034-imap-runs-in-the-worker-holding-the-socket.md)).
- Why: TLS ends before the Worker, at the relay ([ADR 0058](adr/0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md)) or at Spectrum's edge ([ADR 0064](adr/0064-public-imap-and-smtp-may-reach-the-worker-through-spectrum-enterprise.md)); humans log in through Access, never with a password.
- Effect on clients: configure the account with implicit TLS and an app password. No STARTTLS. To work in a Shared
  Account with its own Sent, Drafts and Trash, a client has two ways ([clients.md](clients.md)). It sends the authzid,
  or it logs in with an app password scoped to that Account alone, which any client can.
- Code: `packages/worker/src/imap/session.ts` (`#loginWith`, `#authenticate`), `packages/worker/src/imap/login.ts`.

### X4. Limits and how a session ends

- Cubby:
  - A command line is at most 64 KiB, and nesting is at most 16 deep.
  - Before login a literal is at most 1 KiB and a command 2 KiB.
  - After login a literal is at most 64 KiB and a command 256 KiB, APPEND's message aside.
  - APPEND's message streams up to APPENDLIMIT, at most 25 MiB. That is the inbound limit, and as much as the Account
    parses in one request ([ADR 0047](adr/0047-a-request-parses-within-an-allowance.md)).
  - An over-cap non-synchronizing literal is answered `* BYE [TOOBIG]` without being read.
  - Each User has at most `imap.maxConnections` sessions (24); past it the oldest ends with `* BYE [LIMIT]`.
  - A connection has 60 s to log in; a session ends after 30 minutes without a command (RFC 3501 §5.4's floor).
  - A session also ends with `* BYE [UNAVAILABLE]`:
    - at a renewal before the Worker's subrequest cap;
    - at a deploy (within 20 minutes);
    - when the Account is restored or the contract version changes;
    - when a write fails without a definite answer;
    - when `imap.enabled` is turned off.
- Why: the Workers platform bounds an invocation (ADR 0034, "Consequences"); a client resyncs with QRESYNC after a reconnect.
- Effect on clients: reconnects are ordinary; clients with QRESYNC resync with one SELECT.
- Code: `packages/imap/src/limits.ts`, `packages/worker/src/imap/session.ts`.

### X5. A scoped app password

- RFC 5530 §3: `AUTHORIZATIONFAILED` is for an authentication that succeeded whose identity may not act as asked.
- Cubby: an app password may be read only, limited to some Accounts, or both
  ([ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md)).
  - **Limited to some Accounts.** It lists, selects and copies across only its Accounts.
  - **Read only.** It writes nothing:
    - MYRIGHTS shows `l r`, as for a password restricted to `read`.
    - SELECT answers as EXAMINE does (`[READ-ONLY]`, `PERMANENTFLAGS ()`), so a body FETCH sets no `\Seen`.
    - STORE of any flag, `\Seen` included, is `NO [NOPERM]`. So are SUBSCRIBE, UNSUBSCRIBE, APPEND, COPY, MOVE, EXPUNGE,
      CREATE, DELETE and RENAME.
  - **Restricted to named Permissions** ([ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)).
    It holds its User's letters (Role and Mailbox shares) cut to what its Permissions give:
    - `read` gives `l r`;
    - `mail:organise` gives `s w i`;
    - `mail:compose` gives `i`;
    - `mail:destroy` gives `t e`;
    - `manage` gives `k x a`.
  - What a restricted password shows and may do:
    - LIST, MYRIGHTS, SELECT's `[READ-WRITE]` (any of `s w t e` left) and PERMANENTFLAGS show the letters left. A
      reader's Role stays a reader's whatever it names.
    - A body FETCH sets `\Seen` only with `s`.
    - STORE writes the flags its letters allow (`\Seen` `s`, `\Deleted` `t`, the rest `w`), refusing a STORE none of
      whose flags it may write.
    - EXPUNGE and UID EXPUNGE need `mail:destroy`, and CLOSE skips its expunge without it.
    - Two splits letters cannot show are checked beside them:
      - APPEND needs `mail:compose`, its flags written with the message as a JMAP create writes its keywords.
      - COPY within an Account needs `mail:organise`.
      - COPY into another Account needs `mail:compose`, and MOVE into one `mail:destroy` on the source too.
    - SUBSCRIBE and UNSUBSCRIBE need `mail:organise`; CREATE and RENAME `manage`; DELETE `manage`, and `mail:destroy`
      when the Mailbox holds Emails; SETACL and DELETEACL `manage` and an admin Role.
    - Each refusal is `NO [NOPERM]`.
    - MOVE (and COPY) within an Account, to Trash or Junk included, needs `mail:organise` alone. That is a recorded
      deviation, since MYRIGHTS then shows no `t e` and PERMANENTFLAGS no `\Deleted`. It is for parity with JMAP, where
      a move is an update. The `t e` of the source are taken from the Role or share as they are before the Permissions,
      never beyond them.
  - **A scope without the Personal Account.** The Personal namespace is the Personal Account's. So a scope that leaves
    it out logs in only when it is exactly one Shared Account the User holds a Grant on. It then acts as that Account
    (X3, [ADR 0072](adr/0072-an-app-password-scoped-to-one-shared-account-logs-in-as-it.md)).
    - Any other such scope is answered
      `NO [AUTHORIZATIONFAILED] This app password reaches neither the Personal Account nor exactly one Shared Account`,
      which does not count as a failed login.
    - An authzid naming a Shared Account in the scope acts as it too (X3).
  - **`mail:send` alone.** A password holding `mail:send` alone, the one set without `read`, sends over SMTP submission
    only. LOGIN and AUTHENTICATE answer it `NO [AUTHORIZATIONFAILED] This app password may only send mail`, again no
    failed login.
- Effect on clients: a client given a read-only password reads mail and changes nothing, not even what it has read. A client that reads MYRIGHTS before it offers Move may hide it from an organise-only password (not tested against any client). A full mail client editing drafts appends each new version and expunges the old, which needs `mail:compose` and `mail:destroy`: restricted passwords suit agents and single-purpose clients.
- Code: `packages/worker/src/imap/session.ts` (`#loginWith`, `#op`), `packages/worker/src/imap/ops.ts` (`OP_NEEDS`), `packages/worker/src/account/imap.ts` (`cappedViewer`, `liftedRights`), `packages/directory/src/directory.ts` (`scopedReach`).

### X6. COMPRESS=DEFLATE

- RFC 4978 §3: COMPRESS is valid once authenticated. The server "MUST compress starting immediately after the CRLF which
  ends the tagged OK response", and answers `NO [COMPRESSIONACTIVE]` when compression is already on. Also, "the client
  and server are both free to pick the best reasonable rate of compression for the data they send". The grammar names
  DEFLATE as the only algorithm.
- Cubby:
  - `COMPRESS=DEFLATE` is advertised after login only; before it COMPRESS is BAD as a command of the wrong state.
  - `COMPRESS DEFLATE` answers `OK DEFLATE active`, uncompressed, and from then on both directions are raw DEFLATE (RFC 1951)
    through `node:zlib`, which is native zlib in workerd.
  - The session deflates at level 1 with a 2^13 window and memLevel 7, and ends each response batch with a Z_SYNC_FLUSH.
    The sync flush comes at every flush of the session's writer and at the end of each body literal piped from R2, never
    at each line. The writer's flushes are a command's responses, a `+` continuation, an IDLE push or keepalive, and a
    BYE.
  - It inflates with a 2^15 window, since the client picks its own.
  - Bytes the client sent behind the COMPRESS line, in the same packet, are inflated with the rest of its input.
  - A second COMPRESS is `NO [COMPRESSIONACTIVE]`, any other mechanism BAD.
  - Corrupt compressed input ends the session with `* BYE [CLIENTBUG]`.
  - Every limit of X4 counts the inflated bytes:
    - zlib stops at a full 64 KiB buffer until the parser reads it;
    - so a compression bomb meets the 64 KiB line cap or the literal caps as plain input would.
  - Each compressing session holds about 102 KiB of native memory for the deflate and 40 KiB for the inflate, beside
    those buffers. That was measured 2026-12-01, with Node 26 as an estimate of workerd's zlib.
  - Level 1 costs about 7 ms of CPU per MB sent in 16 KiB writes and 25 ms per MB in 1 KiB writes.
- Why: mobile and slow links fetch less over the wire. Level 1 and the small window keep a session's CPU and memory
  within ADR 0034's budget, and a sync flush per batch keeps the session interactive.
- Effect on clients: a client that offers COMPRESS turns it on after login and fetches fewer bytes. ImapTest's scripted tests do not exercise it; its stress run sends COMPRESS DEFLATE only when given the `compress` state, which Cubby's runs do not pass.
- Code: `packages/worker/src/imap/compress.ts`, `packages/worker/src/imap/session.ts` (`#compress`, `#input`, `#send`, `pipe`), `packages/imap/src/parser.ts` (`compress`, `takeQueued`).

## Mailboxes

### N1. Three namespaces

- RFC 2342 leaves the namespaces and their prefixes to the server; RFC 4314 §4 lets a Mailbox be listed only with `l`.
- Cubby ([ADR 0038](adr/0038-imap-names-namespaces-labels-flattened-shares-and-slashes.md)):
  - **The three namespaces.**
    - The Personal namespace `""` is the login's Personal Account.
    - Another User's Personal Account the User reaches by a Grant or by Mailbox shares is listed under
      `Other Users/<owner>/`. `<owner>` is the owner's ACL identifier (their Primary Address, lowercased).
    - A Shared Account is listed under `Shared Folders/<label>/`. The label is its oldest Address, else its name, with
      ` (<first six characters of the Account id>)` on each of two labels that would render alike.
  - **What is listed.**
    - An Account reached by shares is listed while the User is subscribed in it, as in the JMAP Session.
    - NAMESPACE names `Other Users/` and `Shared Folders/` only while the User reaches an Account placed there, else
      NIL. Such a namespace is listed and reserved even when its Accounts list no Mailbox.
    - The namespace's and the Account's levels are `\Noselect` and never SELECTed.
    - A Personal top-level Mailbox named `Other Users` or `Shared Folders` gets ` (2)` while that namespace is shown.
    - With a Grant every Mailbox of the Account is listed, with the Role's letters.
    - With Mailbox shares alone, only the shared ones are listed. One whose parent is not shared with the User sits at
      the top of the Account's level (I2: ancestor names are data the share does not give). There ` (2)`, ` (3)` tell
      apart those that would render alike.
  - **An Account that does not answer.** While a reachable Account does not answer, a LIST, LSUB or any command that
    reads the names again is `NO [UNAVAILABLE]`. It is never answered without that Account's Mailboxes, since a client
    takes a folder missing from LIST for deleted. An Account that refuses the caller (the Grant or share is gone) lists
    nothing.
  - **CREATE and RENAME.** CREATE under a namespace's own level is `NO [CANNOT]`. CREATE and RENAME stay within one
    Account: a new name under a namespace's own level, or a RENAME into another Account, is `NO [CANNOT]`.
  - **Revocation.** A Grant or share revoked on the selected Mailbox's Account ends the session within the minute
    (`* BYE Access revoked`).
  - **A login acting as a Shared Account** (X3, [ADR 0071](adr/0071-an-imap-login-may-act-as-a-shared-account.md),
    [ADR 0072](adr/0072-an-app-password-scoped-to-one-shared-account-logs-in-as-it.md)). It has that Account as its
    Personal namespace and no other. NAMESPACE is `(("" "/")) NIL NIL`, and neither the User's own Account nor another
    Account they reach is listed. Its rights are their Role's there, and the Grant revoked ends the session as above.
- Why: ADR 0031 reserved the layout before any client cached a name; flattening follows RFC 8621 §9.5 and JMAP's `parentId` null for the same Mailboxes.
- Effect on clients: Thunderbird and Apple Mail show the shared Accounts as folder trees under the two levels. A sharee's flattened folder names differ from the owner's paths. A Primary Address change renames the owner's subtree; MAILBOXIDs stay.
- Code: `packages/worker/src/imap/mailboxes.ts` (`accountPrefixes`, `listMailboxes`), `packages/worker/src/imap/session.ts` (`#refreshNames`, `#namespace`), `packages/store/src/imap/imap-read-store.ts` (`imapMailboxes`).

### N2. `/` inside a name

- Cubby: `/` is the hierarchy delimiter. A JMAP Mailbox name that holds `/` is shown with U+2215 (DIVISION SLASH) in its
  place. When two Mailboxes are shown alike, the one with the later id gets ` (2)`, ` (3)`. Names are resolved through
  the rendered names, never by mapping a name back. New names with `/` are refused by the store (JMAP's M14). A `/` in a
  Shared Account's label renders as U+2215 too.
- Code: `packages/worker/src/imap/mailboxes.ts` (`listMailboxes`).

### N3. Roles are fixed

- RFC 6154 §3 lets a server accept CREATE with a USE list (CREATE-SPECIAL-USE) and change roles.
- Cubby: the six role Mailboxes (Inbox, Drafts, Sent, Trash, Junk, Archive) carry their special-use attribute. CREATE
  with USE is `NO [USEATTR]`. RENAME or DELETE of a role Mailbox is `NO [CANNOT]`, for a sharee too, who sees the
  Mailbox and its role (ADR 0057 R9). A share's missing letter is `NO [NOPERM]`. The same rule as JMAP's M3.
- Code: `packages/worker/src/imap/session.ts` (`#create`), `packages/store/src/mail/mailbox-rules.ts`.

### N4. RENAME INBOX

- RFC 3501 §6.3.5: renaming INBOX moves its messages to a new Mailbox and leaves INBOX empty.
- Cubby: `NO [CANNOT] RENAME INBOX is not supported`. A RENAME under the Mailbox itself is `NO [CANNOT]` too.
- Why: not offered; clients do not use it.
- Code: `packages/worker/src/imap/session.ts` (`#rename`).

### N5. DELETE with children

- RFC 9051 §6.3.5: a server that does not permit deleting a name with inferiors "SHOULD disallow the DELETE command by returning a tagged NO response".
- Cubby: `NO [HASCHILDREN]`, as JMAP's Mailbox/set destroy answers `mailboxHasChild`, for a sharee too when only children they cannot see are there.
- Code: `packages/worker/src/imap/session.ts` (`#delete`).

### N6. Subscriptions belong to Mailboxes

- RFC 3501 §6.3.6: "The server MUST NOT unilaterally remove an existing mailbox name from the subscription list even if
  a mailbox by that name no longer exists."
- RFC 9051 §6.3.7 softens it to SHOULD NOT. Neither says CREATE subscribes.
- Cubby:
  - A subscription is the Mailbox's per-User `isSubscribed` (JMAP's M8). It is true by default for:
    - the Personal Account's owner, so a Mailbox made by CREATE is subscribed;
    - a Grant holder on a Shared Account, who sees every Mailbox of it in LSUB and LIST (SUBSCRIBED) until they
      unsubscribe from it, those made later by anyone included.
  - A sharee is subscribed to a Mailbox when it is shared with them.
  - Without a value of their own a sharee, and a Grant holder on another User's Personal Account, are not subscribed.
    They see a Mailbox in LIST but not in LSUB or LIST (SUBSCRIBED) until they subscribe to it. One they CREATE is
    subscribed.
  - DELETE takes its subscription with it.
  - SUBSCRIBE and UNSUBSCRIBE of a missing name are `NO [NONEXISTENT]`, as is a sharee's of a Mailbox whose share was
    revoked since the session listed it.
  - A sharee's subscription moves whether the Account is listed for them, as JMAP's `isSubscribed` does (JMAP's SH4).
  - LIST (SUBSCRIBED) never shows `\NonExistent`.
  - LSUB lists an unsubscribed parent of a subscribed name `\Noselect` when `%` stops at it (RFC 3501 §6.3.9).
- Why: JMAP and IMAP share one subscription flag, and JMAP has no subscription without a Mailbox. The owner confirmed it as a departure from RFC 3501 §6.3.6 on 2026-10-25.
- Effect on clients: a client that unsubscribes by default after CREATE sees nothing different; one that keeps subscriptions to names it deletes and creates again loses them. ImapTest's `listext` and `subscribe` fail on it.
- Code: `packages/worker/src/imap/session.ts` (`#subscribe`, `#lsub`), `packages/worker/src/imap/mailboxes.ts`.

### N7. UTF-8 names under IMAP4rev2

- RFC 9051 §5.1 and Appendix E item 16: Mailbox names are UTF-8, and modified UTF-7 is needed only for IMAP4rev1 compatibility (Appendix A.1).
- Cubby:
  - Before `ENABLE IMAP4rev2` names go out and come in as modified UTF-7, as today.
  - After it they are UTF-8 both ways. `&` stands for itself, so a name a client sends in modified UTF-7 is taken
    literally. A name that holds a control character (U+0000 to U+001F, U+007F to U+009F) shows U+FFFD in its place.
  - The ` (2)` rule of N2 applies to the UTF-8 renderings.
  - One Mailbox reads the same in both: `Größe` is `Gr&APYA3w-e` to an IMAP4rev1 session.
  - CREATE and RENAME refuse a new level that is not Net-Unicode with `BAD Invalid mailbox name`. Such a level holds a
    control character or U+FFFD (the parser's reading of invalid UTF-8), or is not in NFC.
  - Names are not normalized: an NFD name a client sends is refused, not stored as its NFC form. So the name the client
    chose and the one LIST shows never differ.
- Why: a client that enabled IMAP4rev2 decodes no modified UTF-7; the store's names are UTF-8 already.
- Effect on clients: none; a name with a control character cannot be opened under IMAP4rev2 by the name the store holds, only by its rendering.
- Code: `packages/worker/src/imap/mailboxes.ts` (`listMailboxes`), `packages/worker/src/imap/session.ts` (`placeOf`).

### N8. Special use in the Personal namespace only

- RFC 6154 §2 lets a server mark any Mailbox with a special-use attribute.
- Cubby: the role Mailboxes of another Account (a Shared Account's Sent, another User's Drafts) are listed without `\Sent`, `\Drafts` and the rest. A login acting as a Shared Account (X3, N1) has that Account in the Personal namespace, so its role Mailboxes carry special use there.
- Why: clients pick their Sent, Drafts and Trash folders from these attributes across the namespaces they list. Acting as the Shared Account gives a client that Account's folders without showing special use in another Account ([ADR 0071](adr/0071-an-imap-login-may-act-as-a-shared-account.md)).
- Code: `packages/worker/src/imap/mailboxes.ts` (`listSubtree`).

### N9. DELETE removes a large Mailbox's messages after the answer

- RFC 3501 §6.3.4: "The DELETE command permanently removes the mailbox with the given name."
- Cubby: DELETE is JMAP's Mailbox/set destroy with `onDestroyRemoveEmails` (jmap-conformance.md M15). The Mailbox is
  gone when DELETE answers OK, with its first 250 messages; an Account job removes the rest, 250 a run, about every
  second. Until it reaches a message that is also in another Mailbox, that message keeps its place there unchanged;
  the job then moves its MODSEQ there. A message only in the deleted Mailbox is out of reach meanwhile, but its
  bytes count in QUOTA until the job destroys it. A session that had the Mailbox selected gets `NO [NONEXISTENT]`
  for a STORE, EXPUNGE, COPY or MOVE there (a COPY or MOVE into it, `NO [TRYCREATE]`), and nothing is written.
- Why: one request for a 250k-message Mailbox ran 46 s, past the platform's CPU limit for a request
  ([ADR 0044](adr/0044-bounded-work-per-account-request.md)).
- Code: `packages/worker/src/account/imap.ts` (`mailboxWrite`), `packages/store/src/mail/mailbox-store.ts` (`destroyMailbox`).

## Messages and flags

### F1. No `\Recent`

- RFC 3501 §2.3.2 defines `\Recent` for the first session to see a message; RFC 9051 removes it.
- Cubby: no message is ever `\Recent`. SELECT and EXAMINE answer `* 0 RECENT` under IMAP4rev1 and no RECENT under IMAP4rev2, STATUS RECENT is 0, SEARCH RECENT and NEW match nothing, and OLD matches every message.
- Why: a per-session "first to see" bit needs a write at every SELECT, and IMAP4rev2 dropped it. The fallback, if a client checklist shows it hurts, is RECENT for the UIDs at or above the `uidNext` the User's previous SELECT saw.
- Effect on clients: neomutt reports new mail from UNSEEN only with `mail_check_recent` unset (its checklist says so). ImapTest's `select`, `copy` and `search-flags` fail on it.
- Code: `packages/worker/src/imap/session.ts` (`#selectResponses`), `packages/worker/src/imap/search.ts`.

### F2. The FLAGS list and Keyword case

- RFC 3501 §7.2.6: FLAGS "identifies the flags (at a minimum, the system-defined flags) that are applicable for this mailbox".
- Cubby: SELECT's FLAGS lists the system flags and a fixed table of common Keywords in their usual case (`$Forwarded`,
  `$Junk`, `$NotJunk`, `$MDNSent`, `$MailFlagBit0` to `2`, ...). It does not list the Keywords the Mailbox holds.
  PERMANENTFLAGS ends with `\*` for a caller holding `w` (A2). Before a FETCH, STORE or sync point shows a Keyword the
  session's FLAGS list lacks, the session sends a new `* FLAGS` with it added. Keywords are stored in lower case and
  shown in the table's case, or as stored.
- Why: listing a Mailbox's Keywords at SELECT reads every message; announcing them as they appear costs nothing.
- Code: `packages/imap/src/flags.ts` (`MAILBOX_FLAGS`, `displayFlags`), `packages/worker/src/imap/session.ts` (`announce`).

### F3. `\Deleted` and MODSEQ

- Cubby: `\Deleted` is a flag of the message in one Mailbox (a Membership's), never a Keyword, so the same Email can be
  `\Deleted` in one Mailbox and not another. Setting or clearing it records an Email change every User sees, so the
  Email's MODSEQ moves in every Mailbox it is in. A JMAP client then sees a state change with no visible difference
  ([ADR 0035](adr/0035-imap-mailbox-state.md)).
- Code: `packages/store/src/imap/imap-write-store.ts` (`updateByUids`).

### F4. STATUS UNSEEN counts drafts

- Cubby: STATUS UNSEEN and LIST-STATUS UNSEEN count the messages without the viewer's `\Seen`, drafts included; JMAP's `unreadEmails` leaves drafts out (RFC 8621 §2). `\Seen` is per User (JMAP's E9).
- Code: `packages/store/src/imap/imap-read-store.ts` (`mailboxStates`).

### F5. Bytes as stored

- Cubby: FETCH serves the message bytes as delivered or appended. A message with bare LF line ends is sent that way inside its literal, and RFC822.SIZE is its stored size. BINARY does not convert them either (F8).
- Code: `packages/worker/src/imap/fetch.ts`.

### F6. ENVELOPE and source routes

- RFC 3501 §7.4.2 names the address structure's second field the "at-domain-list (source route)".
- Cubby: an obsolete source route (`<@r1,@r2:user@host>`, RFC 5322 obs-route) is that field, without its colon or white
  space (`"@r1,@r2"`), as Dovecot sends it; an address without one has NIL. A group is a start marker with the group
  name, its addresses, and an end marker; a comment alone is not an address. Encoded words are left for the client to
  decode. The ENVELOPE of a message/rfc822 part in BODYSTRUCTURE is the one delivery stored, so a message stored before
  the route was kept shows NIL there. A message's own ENVELOPE is read from its header at each FETCH.
- Code: `packages/mime/src/envelope.ts`, `packages/imap/src/fetch.ts` (`writeAddresses`).

### F7. HIGHESTMODSEQ at every SELECT, UID under QRESYNC

- Cubby: SELECT and EXAMINE answer `OK [HIGHESTMODSEQ n]` whether or not CONDSTORE is on, which RFC 7162 §3.1.2 requires
  once it is. The first CONDSTORE-enabling command with a Mailbox selected (FETCH MODSEQ, SEARCH MODSEQ, STORE
  UNCHANGEDSINCE, STATUS HIGHESTMODSEQ) answers `* OK [HIGHESTMODSEQ n]` with the highest MODSEQ the session has
  reported (§3.1). Once QRESYNC is on, every FETCH answer carries UID, a FETCH that did not ask for it included. RFC
  7162 §3.2.4 asks it of the answers a STORE or an implicit `\Seen` causes, and clients that track a Mailbox by UID,
  ImapTest among them, expect it on all.
- Code: `packages/worker/src/imap/session.ts` (`#selectResponses`, `#enableCondstore`).

### F8. BINARY's bytes as decoded

- RFC 9051 §6.4.5: servers "MUST ensure that textual line-oriented sections are always transmitted using the IMAP CRLF
  line termination syntax". They also "SHOULD return the data in a <string> instead of a <literal8>" when the decoded
  domain is 8bit and holds no NUL.
- Cubby:
  - BINARY[part] streams the part from R2 and undoes base64 or quoted-printable as it goes. Partial ranges count decoded
    bytes. BINARY.SIZE is the decoded size delivery recorded (`BodyPart.size`).
  - Decoded bytes keep their line ends, bare CR and LF included. Every BINARY value goes in a literal8 whatever it
    holds, since an 8bit part, or a message, may hold a NUL a plain literal may not carry.
  - BINARY[] is the whole message as stored.
  - A part that does not exist is NIL, and its BINARY.SIZE 0.
  - A multipart or message part is `NO [CLIENTBUG]`, as BINARY may name leaf parts only (RFC 9051 §6.4.5). A part with
    another written transfer encoding is `NO [UNKNOWN-CTE]`. Either is decided from the structures before a non-PEEK
    BINARY sets `\Seen`, so a refused FETCH changes nothing.
  - A quoted-printable part may hold a run of more than 4 KiB of white space, CRs and `=` and no line break
    (`QP_HELD_MAX` in `packages/mime/src/part.ts`). Such a part is decoded, streamed, with that run kept as text, where
    the size delivery recorded drops the run's trailing white space. BINARY then sends the decoded bytes cut at
    BINARY.SIZE, so the literal stays the size it announced and its last bytes are not the part's.
  - RFC 2045 lines are at most 76 characters, so only a malformed part has such a run. Mirroring the cut in the size
    counter would make it depend on how R2 splits the stream.
- Why: converting line ends would make BINARY.SIZE depend on a second pass over the decoded bytes; Dovecot sends them as decoded too (ImapTest's `fetch-binary-mime-base64` expects a bare CR). Choosing between a literal and a literal8 needs the decoded bytes before the literal's header, which streaming does not have.
- Effect on clients: a client reads text parts through BODY[n] and decodes them itself, as all target clients do; one that reads text through BINARY may see bare LF.
- Code: `packages/worker/src/imap/fetch.ts` (`writeBinary`, `decoded`), `packages/imap/src/fetch.ts` (`binarySection`).

### F9. PREVIEW from the stored preview

- RFC 8970 §3:
  - the preview is at most 256 characters of UTF-8 text/plain, and the server "SHOULD limit" it to 200;
  - a message with no meaningful preview is a zero-length string;
  - NIL comes only with LAZY, when the preview cannot be had "without undue delay", and never without it.
- Cubby: `PREVIEW` is advertised. FETCH PREVIEW, with `(LAZY)` or without, answers the preview delivery stored for the
  Email, the one JMAP's `preview` returns. That is the body text's first 256 characters with white space collapsed, `""`
  when there is none. It is never NIL, since every Email has it stored, and a FETCH of it reads no body and sets no
  `\Seen`. Non-ASCII text goes in a literal until UTF-8 is enabled (IMAP4rev2), as any string does. A PREVIEW modifier
  other than LAZY is BAD.
- Why: the stored preview costs one column of the metadata row, and keeps IMAP and JMAP clients showing the same text.
- Effect on clients: a client that lists messages with previews gets up to 256 characters, past RFC 8970's suggested 200 and within its limit.
- Code: `packages/imap/src/parser.ts` (`fetchItems`, `fetchModifier`), `packages/imap/src/fetch.ts` (`writeFetchItem`), `packages/store/src/imap/mailbox-imap.ts` (`metaColumns`), `packages/mime/src/parse.ts` (`preview`).

## Writes

### W1. COPY and MOVE keep the Email

- RFC 8474 §5.1 lets EMAILID stay the same across COPY and MOVE.
- Cubby: within an Account a COPY gives the same Email a Membership in the target. So the copy has the same EMAILID and
  THREADID and shares the original's Keywords: a flag set on the copy shows on the original, as in Gmail. Only
  `\Deleted` (F3) and `\Seen` per User differ by Mailbox or User. MOVE drops the source Membership (RFC 6851). Both send
  COPYUID. Into another Account the copy is a new Email that keeps the source's EMAILID and THREADID (W8).
- Why: Keywords belong to the Email (CONTEXT.md); a second Email would double-count it in JMAP.
- Code: `packages/store/src/imap/imap-write-store.ts` (`copyByUids`, `moveByUids`).

### W2. Trash and Junk hold an Email alone

- RFC 3501 §6.4.7: COPY "copies the specified message(s) to the end of the specified destination mailbox"; it does not change the source.
- Cubby:
  - A COPY into Trash or Junk leaves the Email in that one Mailbox.
  - A COPY out of Trash or Junk takes it out of them, as the label rules keep Trash and Junk exclusive (JMAP's M5).
  - The source session sees the message's EXPUNGE at its next NOOP.
  - The owner confirmed the copy out of them on 2026-10-25.
  - Since each is a removal, a caller whose letters come from a Mailbox share needs these (A2):
    - `i` on Trash or Junk to copy into them, which no share gives;
    - `t e` on Trash or Junk to copy out of them.
- Why: one Email in Trash and in the Inbox would be both deleted and not.
- Effect on clients: Thunderbird and Apple Mail move to Trash rather than copy; a client that copies to Trash and then expunges the source gets the same end state.
- Code: `packages/store/src/imap/imap-write-store.ts` (`copyByUids`), `packages/store/src/mail/mailbox-rules.ts`.

### W3. A target that already holds the Email

- Cubby: a COPY or MOVE into a Mailbox that already holds the Email adds no Membership, and COPYUID names the UID it
  already has there. A MOVE of a message into its own Mailbox leaves it with its UID. A copy is never `\Deleted`: a
  target that held the Email `\Deleted` loses the flag, so the next EXPUNGE does not take the UID COPYUID named. For a
  caller without `t` on the target (a Mailbox share of `i` alone, ADR 0057), which may not clear it, the flag stays.
- Why: an Email has at most one Membership per Mailbox (W1).
- Effect on clients: ImapTest's `move` expects a new UID for a MOVE to the same Mailbox.
- Code: `packages/store/src/imap/imap-write-store.ts` (`copyByUids`, `moveByUids`).

### W4. APPEND makes its own Email

- Cubby:
  - APPEND always makes a new Email with a fresh UID and exactly the flags asked. It does so also when the Account
    already holds the same bytes (a second Email on the same blob).
  - It needs `i` on the Mailbox, from the caller's Role or a Mailbox share (A2, ADR 0057 R11), else `NO [NOPERM]` before
    the literal.
  - A Mailbox they no longer read, its share revoked since the session listed it, is answered as one that does not
    exist, before the literal and at the commit alike.
  - Through a share `\Seen` is the caller's own (JMAP's E9), and the other flags need `w` and `\Deleted` `t` there. A
    flag the letters do not write is dropped, as PERMANENTFLAGS shows.
  - The bytes count against the Account's quota, the owner's for a sharee (`NO [OVERQUOTA]`).
  - A sharee's bytes are written to storage and held to the soft limit as new bytes whatever holds them. Bytes stored
    when the APPEND checks are written to a scratch key deleted once they land, the stored object untouched. So the
    APPEND's time tells nothing of mail they cannot see (ADR 0057).
  - Delivery, Email/import and Email/copy answer the existing Email instead: the exception to JMAP's E1.
  - The message streams to R2 before the Account records it (ADR 0005).
- Why: a draft save (APPEND the new draft, STORE `\Deleted` the old, UID EXPUNGE it) must not lose the new draft when the bytes match.
- Code: `packages/store/src/imap/imap-write-store.ts` (`appendIn`), `packages/worker/src/imap/session.ts` (`#append`).

### W5. EXPUNGE of the last Membership

- Cubby: EXPUNGE, UID EXPUNGE and CLOSE remove each `\Deleted` Membership of the selected Mailbox with its Tombstone; an
  Email left in no Mailbox is destroyed, as Email/set destroy would. A sharee's removes only that Membership too: one in
  a Mailbox they cannot see keeps the Email (ADR 0057 D3). JMAP's Email/set destroy by a sharee follows the same rule,
  taking every Membership they see. A `mailboxIds` patch that leaves none of the Mailboxes they see is refused, hidden
  ones or not (docs/jmap-conformance.md M10). A protected share notice stays, still `\Deleted`. CLOSE expunges silently,
  never in EXAMINE or without the `e` right, and UNSELECT never expunges.
- Why: RFC 8621 §4.1.1 keeps every Email in at least one Mailbox, and IMAP's expunge means gone.
- Code: `packages/store/src/imap/imap-write-store.ts` (`expunge`).

### W6. Writes go in pages

- RFC 3501 §6.4.7: "If the COPY command is unsuccessful for any reason, server implementations MUST restore the
  destination mailbox to its state before the COPY attempt."
- RFC 6851 §3.3 asks only that a MOVE never lose a message.
- Cubby:
  - **Pages.** STORE, COPY, MOVE, EXPUNGE and a non-PEEK FETCH's `\Seen` go to the Account in pages of 2,000 UIDs, each
    page one transaction. A MOVE sends each page's `* OK [COPYUID ...]` and expunges as it goes.
  - **A page that fails.** It ends the command, with `* BYE [UNAVAILABLE]` when the Account gave no definite answer and
    with its NO when it refused. The pages before it stay done: a COPY or MOVE of more than 2,000 messages can be left
    partly done, its earlier pages applied. The owner confirmed it as a departure on 2026-10-25.
  - **A STORE refused at a later page.** It still reports what its earlier pages left alone:
    1. their `NO [LIMIT]`;
    2. the refusal's own code in an untagged NO (a warning, RFC 9051 §7.1.2);
    3. `[MODIFIED]` in the tagged NO, which RFC 7162 §3.1.3 requires in the tagged response and shows in a NO (its
       Example 10).
  - With nothing modified the tagged NO carries the refusal's code as before.
  - The tagged `[MODIFIED]` covers only the pages before the refusal; the refused page wrote nothing and later pages
    were not attempted. The refusal's code (`NOPERM`, or `NONEXISTENT` for a Mailbox destroyed mid-STORE) is in the
    untagged NO before it.
  - **Removals in calls.** An EXPUNGE, UID EXPUNGE, CLOSE or a cross-Account MOVE's source removal takes a page in as
    many calls as destroying its Emails needs. A call destroys at most 500 messages (one only in this Mailbox) and the
    next goes on from the first UID it left.
  - Each call's removals are reported as it answers; a MOVE's, once all its calls have, after the page's one COPYUID.
  - A cross-Account MOVE whose source refuses a later call of a page answers that NO without the page's COPYUID. The
    copies stay in the target, the messages the earlier calls removed are gone from the source, and the session reports
    their EXPUNGE at its next sync point.
- Why: no call into the Account does more than a page's work, so one command never holds the Account for long (ADR
  0034). Destroying an Email, its full-text rows deleted then, cost about 0.33 ms, so a call of 2,000 took 0.77 s, and
  4.8 s with 128 bodies of 256 KiB. The rows are now deleted by a job, and 500 destroys take about 80 ms (ADR 0046).
- Effect on clients: a client resyncs after the reconnect; a partial COPY shows up as messages already in the target.
- Code: `packages/worker/src/imap/session.ts` (`#store`, `#copyMove`, `#copyAcross`, `#expunge`).

### W7. Whose expunges MOVE reports

- RFC 3501 §7.4.1 lets a server send EXPUNGE responses during any command but FETCH, STORE and SEARCH, and requires none at a particular one.
- Cubby: EXPUNGE, UID EXPUNGE and MOVE report what they removed at once. EXPUNGE and UID EXPUNGE are then sync points, as NOOP is: removals and flag changes by other sessions come before their tagged OK. MOVE is not one; other sessions' changes come at NOOP, CHECK, EXPUNGE, an APPEND to the selected Mailbox, inside IDLE, and at SELECT.
- Code: `packages/worker/src/imap/session.ts` (`#expunge`, `#sync`).

### W8. COPY and MOVE across Accounts

- RFC 8474 §5.1: "the EMAILID SHOULD remain the same" when a message is copied or moved, and §5.2 gives an EMAILID one
  THREADID.
- RFC 6851 §3.3 asks two things of a server, "even if the server returns a tagged NO response":
  - it "MUST leave each message in a state where it is in at least one of the source or target mailboxes";
  - it "SHOULD NOT leave any message in both mailboxes".
- Cubby:
  - **The copy.** A COPY or MOVE between the User's Personal Account, a Shared Account and a Mailbox shared with them
    ([ADR 0040](adr/0040-imap-copy-and-move-across-accounts.md)) makes a new Email in the target. The new Email has a
    fresh UID and is never `\Deleted`. It takes from the source:
    - the Keywords as the caller has them (those the target letters write);
    - the INTERNALDATE;
    - the EMAILID and THREADID, which FETCH shows and SEARCH EMAILID and THREADID match.
  - JMAP shows the copy under its own ids.
  - **A copy the target already holds.** It is a new Email also when the target holds the same bytes (as W4). The
    exception is a message whose live copy the target Mailbox already holds (the same kept EMAILID and bytes). A COPY or
    MOVE of it answers that copy's UID, `\Deleted` cleared, as W3: a retry never doubles it.
  - **Ids within one Account.** Within one Account an EMAILID can then name Emails with separate Keywords (the copy and
    its original moved back, or copies in two Mailboxes). A THREADID splits: the copy keeps its source's, while a reply
    delivered to the target joins the copy's Thread there and shows that Thread's own THREADID.
  - **Rights.**
    - The target copies only messages the source signed for the caller in that Mailbox (ADR 0040).
    - COPY needs `r` on the source and `i` on the target from the caller's Role. So a COPY out of a Mailbox share is
      allowed. Into one it is `NO [NOPERM]`, also when the share gives `i` (A2), as JMAP's Email/copy stays refused to a
      sharee (docs/jmap-conformance.md SH12).
    - MOVE needs `t` and `e` on the source too, which a Mailbox share may give.
  - **Quota and pages.** The bytes are copied into the target's storage and count against its quota (`NO [OVERQUOTA]`).
    The pages of W6 apply, and the target may take a page in several calls.
  - **A MOVE's source removal.** A MOVE removes each call's copies from the source once they are in the target, then
    sends their COPYUID and expunges.
    - A removal that fails is tried three times, then answered `NO [UNAVAILABLE]`, and those messages stay in both
      Mailboxes, the Deviation.
    - One that happened after all is reported at the next sync point.
    - A removal whose answer was lost is found done by the next attempt.
  - A protected share notice stays in the source, answered `NO [CANNOT]`.
  - **Over 25 MiB.** A message over 25 MiB, the import limit and APPENDLIMIT
    ([ADR 0047](adr/0047-a-request-parses-within-an-allowance.md)), is not copied: the command answers
    `NO [TOOBIG] Message too large` unread. The messages before it are already copied (and, for MOVE, gone from the
    source), as for any refusal of a later page. Such a message can arrive only by an import from before the limit.
- Why: Team-inbox Grant holders drag mail to their own folders, and Thunderbird shows a COPY failure as an error rather than falling back (ADR 0040). Two Accounts are two databases, so no transaction spans the copy and the removal; a duplicate is the safe side of the two that can be left.
- Effect on clients: a failed MOVE across Accounts leaves a copy in the target the client did not ask to keep; it shows at the target's next sync.
- Code: `packages/worker/src/imap/session.ts` (`#copyAcross`, `#moveOut`), `packages/worker/src/account/account-do.ts` (`#imapCopyIn`), `packages/worker/src/account/import/prepare.ts` (`prepareCopies`, `commitCopies`), `packages/store/src/imap/imap-write-store.ts` (`appendCopies`, `expunge`).

### W9. A non-PEEK body FETCH answers FLAGS

- Cubby: a FETCH of BODY[...] without PEEK, RFC822 or RFC822.TEXT sets `\Seen` on each page before reading it and always answers FLAGS, whether or not they changed; never in EXAMINE.
- Code: `packages/worker/src/imap/session.ts` (`#fetch`).

## ACL and QUOTA

### A1. GETACL lists the owner, the Grant holders and the Object shares

- RFC 4314 §3.3: GETACL "returns the access control list for mailbox"; §4 requires `a`.
- Cubby:
  - MYRIGHTS prints the caller's letters on the Mailbox, with the virtual `c` beside `k` or `x` and `d` beside `t` or
    `e` (§2.1.1). The letters are one of:
    - Their Role's. A role Mailbox lacks `x`. Every Mailbox lacks `a` while the Operator has sharing switched off, as
      JMAP's `mayShare` is then false.
    - A sharee's share letters: at most `lrswikxte`, never `i` on the role Trash or Junk (ADR 0057 D2), nor `x` on a
      role Mailbox.
  - GETACL is for a caller holding `a` (an admin while sharing is on; no share gives it); others are `NO [NOPERM]`. It
    lists, in this order:
    1. A Personal Account's owner with their rights on the Mailbox: every right, but `x` on a role Mailbox, as MYRIGHTS
       shows them. A Shared Account has no owner.
    2. Each Grant holder on the Account by their ACL identifier, in identifier order, with the letters their MYRIGHTS
       would show there. Those are their Role's, with any Mailbox share of theirs, never `x` on a role Mailbox. They are
       listed under any `principals.visibility`, as JMAP's Grant/get lists them.
    3. Each other Object share of the Mailbox by the sharee's ACL identifier, leaving out a Principal the caller may not
       see.
  - A Grant holder's entry is read only. SETACL and DELETEACL on their identifier write their Mailbox share (A3), never
    the Grant, which JMAP's Grant/set and the admin API change
    ([ADR 0069](adr/0069-grants-are-a-jmap-type-of-their-own.md)).
  - MYRIGHTS and LISTRIGHTS read the rights of the session's last LIST. So after sharing is switched off they may show
    `a` until the next LIST, while GETACL and SETACL are refused at once.
- Why: who reaches the Mailbox is what a client's sharing dialog shows, and a Grant reaches every Mailbox of the Account
  (ADR 0069). Grants are whole-Account and are not set per Mailbox, so no ACL command writes one, as JMAP's `shareWith`
  leaves them out (ADR 0031). Identifiers come from the Directory's one mapping, as `Principal.email`. GETACL asks the
  Directory for the Grant holders each time.
- Code: `packages/worker/src/imap/session.ts` (`#myRights`, `#getAcl`, `#aclEntries`), `packages/worker/src/imap/acl.ts` (`grantRights`), `packages/worker/src/account/imap.ts` (`mailboxAcl`), `packages/directory/src/directory.ts` (`grantHolders`).

### A2. LISTRIGHTS offers a share's letters

- RFC 4314 §3.7: the rights "the identifier will always be granted", then each set that may be granted.
- Cubby: for a caller holding `a`:
  - The Account's owner always holds every right.
  - Any other identifier holds none always. It may be given `lr` (together), `s`, `w`, `i`, `k`, `x` and `te`
    (together), what a Mailbox share gives (ADR 0057).
  - `anyone` and a negative identifier may be given nothing.
  - The identifier's own Grant is not looked up.
  - An empty identifier is BAD, as SETACL's is (A3).
- Why: a Mailbox share gives its letters one slice at a time (ADR 0057):
  - reading;
  - the sharee's own `\Seen`;
  - with `w` the other flags but `\Deleted`, which needs `t`;
  - with `i` adding existing messages and new ones;
  - with `t e` removing them;
  - with `k` making children;
  - with `x` renaming, moving and deleting.
- What those letters let a sharee do:
  - **CREATE.**
    - A sharee's CREATE under a Mailbox they see needs `k` there. Its missing levels are made each under the last, which
      holds the sharee's copy of the share (ADR 0057 R8).
    - The child is the Account's and shared as its parent is (JMAP's M10).
    - CREATE at the top of the Account is `NO [NOPERM]`.
    - A name a sibling the sharee cannot see holds is `NO [ALREADYEXISTS]`, as one they see is.
    - Each level made counts one of the sharee's 100 share changes of the day. Past them the CREATE is `NO [LIMIT]` (RFC
      5530), the levels it made undone.
    - The level's copies of its parent's shares must leave at least 100 of the Account's 500 shares free, a reserve for
      the owner and admins. Otherwise the CREATE is `NO [LIMIT] Too many shares`, as SETACL's caps are (A3); JMAP
      answers `overQuota` (ADR 0057 D7, D13).
    - A level undone still spends its count and its sharees' share notices, but tells the Account's owner nothing. One
      the sharee DELETEs themself is still told.
  - **RENAME.**
    - A sharee's RENAME needs `x` on the Mailbox and `k` on the parent it ends under, whether it moves the Mailbox or
      not, else `NO [NOPERM]`.
    - The top of the Account is included (ADR 0057 D14). A Mailbox they see at the top, at the Account's top or under a
      parent they cannot see, is not renamed by them, before its name is checked.
    - A new name, or a level above it, that a sibling they cannot see holds is `NO [ALREADYEXISTS]`, as at CREATE (ADR
      0057 R9).
    - A RENAME refused for want of `x`, or of a role Mailbox, is refused before it makes any level above the new name.
  - **DELETE.**
    - DELETE needs `x`, and `t e` too when the Mailbox holds messages, else `NO [NOPERM]`.
    - A Mailbox with a child is `NO [HASCHILDREN]` whether or not the sharee sees it (N5).
    - A deleted Mailbox's messages leave as N9 says, each one also in a Mailbox the sharee cannot see staying there (ADR
      0057 D3).
    - The owner is told of a sharee's DELETE as of a child made, counted apart: one notice of each a sharee a day (ADR
      0057 D10).
  - Neither RENAME nor DELETE counts a share change of the day.
  - **Removing and copying messages.**
    - A sharee's STORE of `\Deleted` needs `t` on the selected Mailbox, EXPUNGE and UID EXPUNGE `e`, COPY `i` on the
      target and MOVE `t e` on the source too.
    - A COPY out of Trash or Junk takes the message out of them (W2), so it needs `t e` there as a MOVE does.
    - No share gives `i` on Trash or Junk (ADR 0057 D2). The reason is that a COPY or MOVE into them takes the message
      out of every other Mailbox, those the sharee cannot see included. MYRIGHTS and LIST show it missing there and the
      COPY is `NO [NOPERM]`.
    - A share's `i` lets a sharee APPEND there (W4, ADR 0057's slice 5). The target side of a COPY or MOVE across
      Accounts (W8) still takes `i` from the caller's Role.
  - **STORE.**
    - A sharee's STORE changing flags but `\Seen` needs `w` on every Mailbox they see of each message it changes, not
      only the selected one. JMAP asks the same (ADR 0057 D1, docs/jmap-conformance.md M10).
    - FLAGS counts only the messages whose flags but `\Seen` it changes. No STORE counts a message UNCHANGEDSINCE or the
      Keyword cap leaves alone, which `[MODIFIED]` or `NO [LIMIT]` names instead (RFC 7162 §3.1.3).
    - Otherwise the STORE is `NO [NOPERM]` at the page of 2,000 messages holding such a message, and the pages before it
      stay written.
    - A reader by Grant holding Mailbox shares has the union of their Role's and the shares' letters (ADR 0031), and
      needs `w` on every Mailbox of the message.
  - **SELECT.** SELECT is `[READ-WRITE]` with `s`, `w`, `t` or `e`. PERMANENTFLAGS lists only what the letters write:
    `\Seen` with `s`, `\Deleted` with `t`, the others with `w` (RFC 3501 §7.1).
- Code: `packages/worker/src/imap/acl.ts` (`listRights`), `packages/worker/src/imap/session.ts` (`#appendTarget`, `#creates`), `packages/worker/src/account/imap.ts` (`creatorOf`, `createLevels`), `packages/store/src/imap/imap-read-store.ts` (`heldMailbox`), `packages/store/src/imap/imap-write-store.ts` (`imapAppendTarget`, `createsIn`, `placeIn`), `packages/store/src/mail/mailbox-store.ts` (`creatorRefusal`), `packages/store/src/sharing/object-shares.ts` (`shareAccessOf`, `inheritSharesIn`).

### A3. SETACL and DELETEACL write a Mailbox share

- RFC 4314:
  - §3.1: SETACL replaces an identifier's rights, or adds them with `+` and removes them with `-`; "an unrecognized
    right MUST cause the command to return the BAD response".
  - §3.2: DELETEACL removes the identifier's entry.
  - §2: login names are identifiers of their Users, `anyone` is everyone, a leading `-` a negative right, which a server
    need not support. A server may tie rights, and then grants none of a tied set unless all of it is asked.
  - §2.1.1: `c` and `d` stand for their member rights.
- Cubby:
  - **The write.** For a holder of `a` on the Mailbox (a Personal Account's owner, or an admin by Grant; ADR 0057 D5),
    both write one User's Mailbox share. They go through the store path of JMAP's `shareWith` (`setMailboxShares`),
    which brings:
    - the same guard, ceiling, caps and count of the User's 100 share changes a day;
    - the same jobs telling the Directory, the sharee (a ShareNotification), the audit log and the owner.
  - DELETEACL is a SETACL of no rights.
  - On a Grant holder's identifier both write that User's Mailbox share, which adds to their Role's letters, and never
    the Grant. GETACL still shows them at least their Role's letters (A1), and a Grant is changed through JMAP's
    Grant/set or the admin API (ADR 0069).
  - **The identifier.** It is what GETACL prints: a User's Primary Address in any case (after NFKC, the owner's too), of
    a User the caller may see (`principals.visibility`).
    - Any other, an alias or `+tag` of a visible User's included, is `NO [NONEXISTENT] No such user`.
    - `anyone`, a negative identifier and the Account owner's are `NO [CANNOT]`, as no share holds them.
    - An empty one is BAD.
  - **`c` and `d`.**
    - `c` stands for `k x` and `d` for `t e`, the members MYRIGHTS prints them beside, but only in a string that names
      none of those members.
    - Beside one they add nothing: the Deviation from §2.1.1, which expands them always.
    - The exception is after `-`, where they take every member, since taking more than was held grants nothing.
    - So GETACL's `lrswkc` sent back stores `lrswk`, not `lrswkx`, while an RFC 2086 client's `lrsc` stores `lrskx`.
  - Any character but `lrswipkxteacd`, uppercase and digits included, is BAD.
  - **The set stored.** The rights after the modifier must be a set a Mailbox share stores exactly:
    - none, which removes the share;
    - or `l r` with any of `s`, `w`, `i`, `k`, `x` and `t e` together, never `p` or `a`.
  - Any other set is `NO [CANNOT]` and the share stays as it was. So `w` alone, `lrst` and `-r` on a share are refused,
    where `shareWith` would add `l r` and drop `p`.
  - `i` on the role Trash or Junk and `x` on a role Mailbox are stored as given and dropped where the share is read (ADR
    0057 D2, M3). `shareWith` does the same. GETACL shows what was given, the sharee's MYRIGHTS what they hold.
  - Removing a share that is not there is OK.
  - **Refusals.**
    - Past the day's share changes the answer is `NO [LIMIT] Too many share changes today`.
    - Past a Mailbox's 50 sharees or the Account's 500 shares it is `NO [LIMIT] Too many shares`. That is an
      implementation limit in RFC 5530's words, as a CREATE through shares at the cap is (A2).
    - With sharing switched off by the Operator it is `NO [NOPERM]`, as no one holds `a` then (A1). That refusal comes
      at once, while LISTRIGHTS is refused alike from the session's next LIST.
    - Through a read-only app password it is `NO [NOPERM]`.
    - A sharee never holds `a`: `NO [NOPERM]` on a Mailbox they see, `NO [NONEXISTENT]` on one they cannot (A1).
  - No other ACL changes, so no untagged ACL follows (§5.1.1).
  - **A known gap.** DELETEACL names a User the caller may see, so a share whose sharee the caller does not see is not
    removed over IMAP.
    - A recorded share edge keeps a sharee visible under every `principals.visibility`, so such a sharee exists only
      briefly:
      - before their `share edge` job runs, or is written again after a restore;
      - or, for a deleted User, before `forgetSharee` drains.
    - GETACL leaves them out too, and JMAP `shareWith/<id>: null` removes the share (ADR 0057 D12).
- Why:
  - Shares have one write path (ADR 0031: every protocol's rights are views of the store's letters).
  - The Deviation keeps ADR 0057 D11's rule that a SETACL grants no right not asked. A client echoing GETACL's `lrswkc`
    asked for no `x`, and an RFC 2086 client sends `c` alone.
  - Storing exactly or refusing keeps GETACL after a SETACL showing what was asked, as §2 asks of tied rights. Widening
    would grant `l r` unasked, and narrowing `-r` to nothing would remove a share by a removal of one letter.
  - The Primary Address alone keeps a SETACL from confirming which Addresses are one User's (ADR 0031's open question).
  - `RIGHTS=texk` names every right beyond RFC 2086's a share stores.
- Effect on clients: a sharing dialog that sets `w` alone, or takes `r` away, is refused and says why. LISTRIGHTS lists
  `lr`, `s`, `w`, `i`, `k`, `x` and `te` as separate sets (A2), as it cannot say that the others need `lr`. GETACL lists
  a User created or made visible in the last minute once the Worker's Principal list renews, a minute at most, while
  SETACL asks the Directory each time.
- Code: `packages/worker/src/imap/session.ts` (`#setAcl`), `packages/worker/src/imap/acl.ts` (`aclChange`), `packages/worker/src/account/imap.ts` (`setAcl`), `packages/directory/src/directory.ts` (`aclTarget`), `packages/store/src/sharing/object-shares.ts` (`setSharesIn`).

### Q1. One quota root per Account

- RFC 9208 §4.1 leaves quota roots to the server.
- Cubby: each Account is one root: `""` for the Personal Account, else its level's name
  (`Shared Folders/team@example.com`). GETQUOTAROOT of a name not yet made answers the root it would be in. The root has
  STORAGE alone, in KiB: the Account's usage (JMAP's Quota `used`, ADR 0028) rounded up, and its soft limit rounded
  down, past which writes are refused `[OVERQUOTA]`. No MESSAGE resource: no message count is limited. A sharee is shown
  no root: the owner's storage is not data a share gives.
- Code: `packages/worker/src/imap/session.ts` (`#getQuotaRoot`, `#getQuota`), `packages/worker/src/account/imap.ts`.

### Q2. STATUS DELETED-STORAGE

- RFC 9208:
  - §5.1: a server supporting STORAGE "MUST also support the DELETED-STORAGE status data item".
  - §4.1.4 lets it answer "the sum of the RFC822.SIZE of the messages with the \Deleted flag set" and names no unit.
- Cubby: STATUS and LIST-STATUS answer DELETED-STORAGE in both revisions, since it belongs to QUOTA: the RFC822.SIZE of the Mailbox's `\Deleted` messages, in KiB as STORAGE counts, rounded up. An Email in another Mailbox too frees less than that on EXPUNGE.
- Why: the exact octets an EXPUNGE frees depend on the Email's other Memberships and shared blobs, a scan this answer
  avoids. The sum reads the `\Deleted` Memberships only, as STATUS DELETED does.
- Code: `packages/store/src/imap/mailbox-imap.ts` (`mailboxStatesIn`), `packages/worker/src/imap/session.ts` (`#writeStatus`).

## SEARCH

The store matches the keys (`packages/store/src/imap/mailbox-search.ts`); the session builds them from the command (`packages/worker/src/imap/search.ts`).

### S1. Words and phrases, not substrings

- RFC 3501 §6.4.4: BODY and TEXT match messages that contain the string; RFC 9051 §6.4.4 lets a server use "flexible matching".
- Cubby:
  - BODY and TEXT match whole words from the full-text index: the string's words as one phrase.
  - The last word is a prefix when both of these hold, else a whole word:
    - it has three characters or more;
    - its words, with the other prefixes of the search, fill at most 2,400 pages of the index (about 10 MB).
  - ORed BODY and TEXT keys are one full-text search, and so are those ANDed at the top level.
  - "voice" does not find "invoice", nor "in"; "inv" does.
  - In scripts written without spaces, such as Chinese and Japanese, a word is the whole run of characters between
    spaces or punctuation. The string matches only the start of a run, and under three characters only a whole run.
  - The address, SUBJECT and HEADER keys match substrings.
- Why: the full-text index answers in O(matches); a substring scan of every body reads the Mailbox. FTS5 merges a
  prefix's words in memory. Over 250k Emails the prefix `t` ran SQLite out of memory and `in` took 164 ms, against 17 ms
  for `inv` (workerd, 2026-10-26). With three times that text so did `the` (workerd, 2026-10-27); a whole word never
  did. The page cap is half the smallest size that failed, counted over every form the index may store the prefix in
  (`PREFIX_PAGES` and `storedForms` in `packages/store/src/mail/email-query.ts`).
- Effect on clients: mutt's and Thunderbird's body search find words; ImapTest's `search-body` fails on it.

### S2. What TEXT covers

- Cubby: TEXT searches the subject, the From, To, Cc and Bcc addresses, the body text and the attachment names; no other
  header field. The body text is the first 256 KB. An HTML-only message's is converted from at most 1 MiB of HTML in at
  most 16 parts. So a multipart/mixed message of more than 16 HTML parts is searchable in its first 16 alone (BODY
  likewise, [ADR 0047](adr/0047-a-request-parses-within-an-allowance.md)).

### S3. Sent dates in UTC

- RFC 3501 §6.4.4: SENTBEFORE, SENTON and SENTSINCE compare the date of the Date header, "disregarding time and timezone".
- Cubby: they compare the Date header's day in UTC, as stored, not the date as written in its own zone. A message without a usable Date header matches none of them.
- Why: the owner chose to keep it (2026-12-01). Following the RFC needs each message's own day, or its zone offset,
  stored beside `sentAt`, which is a schema migration and a backfill job over every Email
  ([ADR 0052](adr/0052-a-migration-fits-a-wake.md)). The two differ only for a message whose date in its own zone is not
  its date in UTC.
- Effect on clients: a message sent near midnight in a zone far from UTC can match the next or the previous day. ImapTest's `search-date` fails on it.

### S4. HEADER and the 256 KiB header cut

- Cubby: HEADER reads the stored header block, which ends at 256 KiB: a field past that is not found.

### S5. Group names

- Cubby: FROM, TO, CC and BCC match the stored addresses and display names; a group's name (`undisclosed-recipients:;`) is not stored, so it is not found. ImapTest's `search-addresses` fails on it.

### S6. Limits

- Cubby:
  - A search is `NO [LIMIT]` in any of these cases:
    - It has more than 64 keys, operators included.
    - It has more than 32 substring and HEADER keys (SUBJECT, FROM, TO, CC, BCC, HEADER).
    - It has a HEADER field name over 998 characters or a substring or HEADER string over 1,024.
    - Its BODY and TEXT strings hold more than 64 words in all. They are counted never fewer than the tokens the
      full-text index makes: a word with a mark or a character newer than the index's tables counts more than one.
    - It would read more than 9,000 pages of the full-text index, the budget of
      [ADR 0043](adr/0043-full-text-searches-share-a-budget-per-request.md):
      - the pages its words span, each time a phrase repeats one;
      - a lookup per word and prefix;
      - the rows its hits and each list it builds under NOT or beside other keys under OR hold;
      - each such list's probes, one per message stepped; its hits pay rows alone.
    - Its substring and HEADER keys spend what is left of it ([ADR 0048](adr/0048-scans-share-the-search-budget.md)):
      - each row a key tests, with the length of the column it reads, once per key;
      - a header block, or a subject or address list that is not ASCII, at the rate of the dearest content a sender can
        write.
    - Its flag and KEYWORD keys, anywhere in the tree, would test more messages than is left of it. That is each such
      key once for every message the search steps, 96 a page:
      - those of a top-level UID set, or of a top-level EMAILID's or whole Message-ID's messages, counted;
      - else the Mailbox's every one;
      - under a driving BODY or TEXT key, its hits instead.
  - What the budget reaches:
    - One SUBJECT or FROM key reaches about 100k messages of ASCII text.
    - One HEADER key reaches about 1,300 messages of 2 KB header blocks.
    - Three flag and KEYWORD keys reach a 250k Mailbox (`UNSEEN UNDELETED` is one: `\Deleted`, sizes and dates are not
      charged).
    - A search past that is refused unless its other keys narrow it (a UID set, dates, flags).
  - A top-level `HEADER Message-ID` key whose value is one whole msg-id (`<left@right>`, white space around it trimmed)
    reads only the messages whose stored Message-ID is exactly that id. The stored Message-ID is the first id of the
    last Message-ID field. The key tests the header on those messages. This is a deviation. A message whose header holds
    the id but whose stored id differs (a second Message-ID field, several or malformed ids, another case) is not found.
  - A charset other than US-ASCII or UTF-8 is `NO [BADCHARSET (US-ASCII UTF-8)]`.
  - Matches at or past the session's UIDNEXT are left out until its next sync point.
  - A search's `(MODSEQ n)` is the highest of the matches, or under ESEARCH the MIN's or MAX's own when one is asked
    alone (RFC 4731 §3.2).
- Code: `packages/store/src/imap/mailbox-search.ts` (`SEARCH_SCAN_KEYS`), `packages/store/src/mail/email-query.ts` (`SEARCH_PAGES`, `scanPages`, `TEST_ROWS_PER_PAGE`), `packages/worker/src/imap/session.ts` (`#search`).

## SORT and THREAD

SORT, UID SORT, THREAD and UID THREAD (RFC 5256), with SORT=DISPLAY (RFC 5957) and ESORT (RFC 5267 §3). Each command
runs the search of its keys (S1 to S6) as one statement that also reads, of each match, the Email columns its criteria
or algorithm need. The session then sorts or threads the matches its map holds (`packages/worker/src/imap/sort.ts`,
`packages/worker/src/imap/thread.ts`).

Nothing is stored for them: the base subject, the sent date and the threads are computed per command. The base subject
is RFC 5256 §2.1's procedure step by step, not the `normalizedSubject` JMAP threads by.

With RETURN, SORT answers ESEARCH: MIN and MAX are the first and last in sort order and ALL keeps the order as ascending
runs (`5,3:4,1`). With a MODSEQ key, `* SORT` and ESEARCH carry the highest MODSEQ and THREAD none (RFC 7162 §3.1.9,
§3.1.10).

### T1. i;unicode-casemap without I18NLEVEL=1

- RFC 5256 §7: SORT and THREAD "MUST collate strings according to the i;unicode-casemap collation"; servers "SHOULD also advertise the I18NLEVEL=1 extension".
- Cubby: the base subject and the address keys compare by i;unicode-casemap (RFC 5051): each case-mapped and decomposed, then in code point order, which is the octet order of their UTF-8. I18NLEVEL=1 is not advertised: it also governs SEARCH (RFC 5255 §4), whose BODY and TEXT match words (S1).
- Code: `packages/worker/src/imap/sort.ts` (`baseSubject`, `compareText`), `packages/store/src/core/subject.ts` (`unicodeCasemap`).

### T2. Addresses as stored

- RFC 5256 §3: FROM, TO and CC sort by the "addr-mailbox of the first" address.
- RFC 5957 §3, §4: DISPLAYFROM and DISPLAYTO sort by the first ENVELOPE address's decoded addr-name, else
  addr-mailbox@addr-host, else addr-mailbox.
- Cubby: the keys read the From, To and Cc lists stored with the Email, as JMAP shows them, not ENVELOPE's, which is
  parsed from the header block at FETCH. Those lists hold a group's members in its place and not its name. A list that
  opens with a group sorts by its first member, and an empty group (`undisclosed-recipients:;`) as no address, the empty
  string. In ENVELOPE the first address is the group's start, its addr-mailbox the group's name. An address without `@`
  has an empty addr-mailbox. A mailbox's comment is its display name in both.
- Why: the header block is up to 256 KiB a message, against the lists' tens of bytes. Reading it to sort a Mailbox would
  cost what a HEADER search does (S6).
- Effect on clients: a sort by recipient puts undisclosed-recipients mail first. ImapTest's `sort-addresses` and `sort-display-to` fail on it.
- Code: `packages/worker/src/imap/sort.ts` (`addrMailbox`, `displayValue`).

### T3. The sent date

- RFC 5256 §2.2:
  - the Date header's time in UTC;
  - an invalid zone "SHOULD be treated as UTC", an invalid time as 00:00:00;
  - "If the sent date cannot be determined (a Date: header is missing or cannot be parsed), the INTERNALDATE for that
    message is used".
- Cubby: the sent date is the Date header as delivery parsed it into JMAP's `sentAt` (the last Date field,
  `Date.parse`). A header that did not parse whole, or none, takes INTERNALDATE, so a valid date with a broken zone or
  time is not kept in part. Equal dates go by sequence number.
- Code: `packages/worker/src/imap/sort.ts` (`sentDate`), `packages/mime/src/parse.ts` (`parseDate`).

### T4. What REFERENCES reads

- RFC 5256 §3: a message's references are the References header's Message IDs, else the first of In-Reply-To's; Message IDs are normalized so quoting does not tell two apart.
- Cubby:
  - The store keeps the last 50 ids of the References field and the first id of the Message-ID field, as JMAP threading
    reads them. A message whose References holds more than 50 ids links only its last 50, and a second id in Message-ID
    is not its Message ID.
  - Any id written between angle brackets, or a bare one holding `@`, is valid.
  - A quoted local part is unquoted (`<"a"@b>` is `<a@b>`).
  - Every other step is the RFC's:
    - dummies for missing parents;
    - no link that makes a loop;
    - a duplicate Message ID kept by the lowest message;
    - dummies pruned;
    - the root's threads of one base subject merged;
    - siblings by sent date.
- Code: `packages/worker/src/imap/thread.ts`, `packages/store/src/mail/email-store.ts` (`MAX_REFERENCES`).

### T5. Limits

- Cubby:
  - SORT and THREAD take SEARCH's keys and limits (S6), and with the charset that RFC 5256 makes mandatory, US-ASCII or
    UTF-8, else `NO [BADCHARSET (US-ASCII UTF-8)]`.
  - Past 16 Mi characters of the fields read of the matches the command is `NO [LIMIT]`: they are held in the Account
    object and again in the session. That is about 200k matches for SORT (SUBJECT), and 40k for THREAD=REFERENCES with
    real Message-IDs.
  - RETURN takes MIN, MAX, COUNT and ALL (ESORT); SAVE and CONTEXT=SORT's options are BAD, as an unknown threading
    algorithm or sort key is.
  - Matches the session has not reported (expunged elsewhere, or new) are left out until its next sync point, as for
    SEARCH.
- Code: `packages/store/src/imap/mailbox-search.ts` (`SORT_FIELD_CHARS`), `packages/imap/src/parser.ts` (`sort`, `thread`), `packages/worker/src/imap/session.ts` (`#sort`, `#thread`).

## IDLE and clients

### D1. IDLE

- Cubby:
  - IDLE answers `+ idling`.
  - Changes come from the User's Push hub as they happen (ADR 0034); while the hub watch is down, a delta runs every 60 s.
  - A session that logs in within a minute of its Account's first use is heard too. The hub asks the Directory for the
    Account rather than waiting out the login's cached view of it. An Account the hub registers only after a watch
    opened is announced to that watch, so its next delta finds what moved meanwhile.
  - While idle the session:
    - checks the credential and `imap.enabled` every 60 s;
    - writes `* OK Still here` every 120 s;
    - ends with `* BYE` after 30 minutes without a byte from the client. Clients renew IDLE every 29 minutes.
- Code: `packages/worker/src/imap/session.ts` (`#idle`, `IDLE_TIMERS`).

### D2. iOS Mail and push

- Cubby:
  - iOS Mail has no background IDLE; Apple's push for third-party IMAP is the private `XAPPLEPUSHSERVICE`, which Cubby
    does not offer.
  - iOS fetches new mail at its fetch interval (15 minutes, or manually), and gets IDLE only while the app is open.
- Effect on clients: new mail on iOS waits for the fetch interval.

# Part 2. How the ImapTest runs are judged

## How the suite runs

`bun run conformance --suite imaptest` runs [Dovecot ImapTest](https://github.com/dovecot/imaptest) (MIT) against
`wrangler dev`. That is a fresh server seeded through the admin API, with `imap.enabled` on. The suite reaches it
through the local mail bridge over implicit TLS, as a desktop client would. The bridge is
`packages/conformance/src/mail-bridge.ts`, the one `bun run conformance --serve` runs for the client checklists.

Each scripted test (`src/tests/` of the pinned commit) runs alone as the seeded primary User. Then a 30-second stress
run with 5 connections (`stress`) sends random commands and checks the state each connection sees.

Each outcome is compared with `packages/conformance/expected/imaptest.json`, as the JMAP suites are; see
[packages/conformance/README.md](../packages/conformance/README.md). A test whose commands all pass and whose state
tracking reports no error passes. ImapTest skips a test whose header names a capability the server does not advertise.

It runs twice against the same server:

- `rev1`, an IMAP4rev1 client;
- `rev2`, with ImapTest's `imap4rev2` option, which sends `ENABLE QRESYNC` and `ENABLE IMAP4rev2` after each login.

With `--target staging` both runs go to the staging Worker's public mail host instead (`mail.host` on 993, through the
relay of [ADR 0058](adr/0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md)). ImapTest verifies its
certificate against the system's CA bundle.

Each non-pass in the table carries a reason that starts with its class, as in
[jmap-conformance.md](jmap-conformance.md#part-2-how-conformance-runs-are-judged):

- (a) a server bug;
- (b) a feature missing per the spec;
- (c) a suite or harness issue;
- (d) a design decision that intentionally differs.

Neither table holds an (a) or (b) entry; the `rev1` table holds no (c) entry either.

## Results (2026-12-01, ImapTest at 2163941e)

| Run | Pass | Fail | Skip | Notes |
|---|---|---|---|---|
| rev1 | 46 (45 scripted, and `stress`) | 11 | 18 | Every failure is a departure above |
| rev2 | 37 (36 scripted, and `stress`) | 20 | 18 | Eleven failures are rev1's departures; nine expect IMAP4rev1's responses |

On a test deployment the runs gave rev1 46/11/18 and rev2 37/20/18 (pass, fail, skip). That was on 2026-12-01, through
the relay to its mail host on 993, after ENVELOPE kept the source route (F6). They matched the table with no staging
override, but for one rev2 `search-sets` run that lost its connection while setting up. Run again alone, it failed as
pinned.

rev1 failures, each a (d) entry:

| Tests | Departure |
|---|---|
| `select`, `copy`, `search-flags` | F1 |
| `search-body` | S1, S2 |
| `search-date` | S3 |
| `search-addresses` | S5 |
| `sort-addresses`, `sort-display-to` | T2 |
| `listext`, `subscribe` | N6 |
| `move` | W3 |

The other sort, ESORT and thread tests pass. The 18 skips are the extensions of X2 and the BINARY capability (X1).
BINARY's FETCH items come with IMAP4rev2, but APPEND takes no literal8, so BINARY is not advertised and ImapTest skips
its BINARY tests. The session's transcripts cover the decoding instead. The stress run reports no state error.

rev2 fails the same eleven tests as rev1, for the same departures, and nine more. The scripts of those nine expect
IMAP4rev1's responses where IMAP4rev2 or QRESYNC, which the `imap4rev2` option also enables, requires others. ImapTest's
scripts carry one expected response per command and predate IMAP4rev2, so each of the nine is a (c) entry and not a
departure:

- `nil`, `search-header`, `search-size` and `search-sets` expect `* SEARCH`; under IMAP4rev2 SEARCH answers ESEARCH (RFC 9051 §6.4.4). `search-sets` then expands a UID it never matched into `UID SEARCH :`, which is BAD.
- `close`, `expunge`, `expunge2` and `fetch` expect `* n EXPUNGE`; once QRESYNC is on, removals are `* VANISHED` (RFC 7162 §3.2.10).
- `esearch-condstore` expects the `* OK [HIGHESTMODSEQ]` that the first CONDSTORE-enabling command answers; QRESYNC enabled CONDSTORE at login, so its FETCH MODSEQ is not the first (RFC 7162 §3.1, F7).

The eleven departures fail at their rev1 lines, some also at these forms. The stress run, which tracks every connection's state under IMAP4rev2 and QRESYNC, reports no error.

Fixed in the server while the suite was brought up, each with a test:

- a comment alone in an address list rendered as a `MISSING_MAILBOX` address in ENVELOPE;
- the first CONDSTORE-enabling command sent no HIGHESTMODSEQ;
- ESEARCH MIN or MAX alone answered the highest MODSEQ of all matches;
- LSUB `%` left out an unsubscribed parent of a subscribed name;
- a Keyword new to the session was shown without a FLAGS response naming it;
- EXPUNGE reported only the session's own removals (W7);
- under QRESYNC a STORE by sequence number and a non-PEEK FETCH answered without UID (RFC 7162 §3.2.4). ImapTest drops
  the connection at any FETCH without UID once QRESYNC is on, so every FETCH answer now carries it.

## Re-running and re-pinning

```sh
bun run conformance --suite imaptest                 # both runs
bun run conformance --suite imaptest --mode rev1
bun run conformance --suite imaptest --filter 'search-*'
```

It needs Docker (it pulls the pinned `dovecot/imaptest` image by digest) with host networking, and clones ImapTest into `.conformance/imaptest`. Exit codes and `--update` work as for the other suites. To move to a newer ImapTest, change the image digest in `packages/conformance/src/imaptest.ts` and the table's `commit` together, run with `--update`, and triage each difference.
