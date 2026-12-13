# Bulwark release checklist

Run against a test deployment ([docs/ops/test-deployment.md](../ops/test-deployment.md)) before each release. Note the
Bulwark version, the Cubby release and the date in the release's entry in [CHANGELOG.md](../../CHANGELOG.md), with any
item that failed.

## Before you start

- Bulwark (bulwarkmail/webmail) pointed at the test deployment's JMAP endpoint.
- A test User with a Personal Account on a `ready` Domain, an Identity on it, and a second mailbox to receive at.
- `outbound.maxDelayedSendSeconds` unset (30 days) unless an item says otherwise.

## Scheduled send

- [ ] The composer's menu beside Send offers "Schedule send" (Bulwark's name for send later); the Session's
      Submission capability shows `maxDelayedSend: 2592000` and a `FUTURERELEASE` entry.
- [ ] Schedule a message ten minutes ahead. It appears under scheduled mail with that time, the Sent copy appears at
      once, and EmailSubmission/get shows `undoStatus: "pending"` and the `sendAt` chosen.
- [ ] It arrives within a minute or two of that time, with `Date:` the scheduled time, not when it was written; the
      submission turns `final`.
- [ ] Cancel another scheduled message before its time: it leaves the scheduled list, returns to Drafts, and never
      arrives.
- [ ] Reschedule one with Bulwark's reschedule (1.17.0 or later, which cancels the old Submission before creating
      the new one, bulwarkmail/webmail#1308): the scheduled list shows the new time, and the message arrives once,
      at that time.
- [ ] Pick a time past 30 days: Bulwark refuses it before sending. With `outbound.maxDelayedSendSeconds` set to 3600,
      a two-hour schedule is refused with "Requested hold time exceeds maximum of 3600 seconds" while Bulwark still
      holds the old Session, and after it reloads the Session Bulwark refuses it itself ("This time is later than the
      server allows").
- [ ] With `outbound.maxDelayedSendSeconds` set to 0, "Schedule send" is gone after Bulwark reloads the Session: the
      composer shows a plain Send, with no menu beside it.

## Read state per User

Two test Users, A (member) and B (reader), with Grants on one Shared Account, each signed in to its own Bulwark
(two browsers or profiles). The Account's mail is unread for both at the start.

- [ ] A opens a message: it turns read for A, and stays unread for B, also after B reloads. The Inbox unread count
      falls for A alone.
- [ ] B marks another message read, as a reader: it works, and A still sees it unread. B cannot flag it or move it.
- [ ] A flags a message: B sees the flag (every other Keyword is shared).
- [ ] With both open, A's read and unread changes never refresh B's message list; a new message refreshes both.
- [ ] Remove B's Grant and give it again: B's own read marks are gone, and B sees the messages as the Account's
      shared state has them.

## Contacts

The harness's `contacts-list`, `contacts-create` and `contacts-search` checks cover listing seeded cards, one create
and one server-side search in Bulwark Lite. These items cover the rest, on the test deployment. Use a second browser
signed in as the same User to see what reached the server.

- [ ] Contacts in the navigation rail opens the Contacts view; the default book "Contacts" is listed, and every card
      the Account holds is listed, names with non-ASCII letters shown as typed.
- [ ] Create a card with a name, two emails and a phone: it shows in the second browser after a reload. Edit it,
      changing the phone and removing one email: after a reload in both browsers the phone is the new one and the
      removed email stays gone. Delete it: it is gone in both.
- [ ] Upload a photo on a card: it shows on the card and in the list, and still shows in the second browser after a
      reload (Bulwark stores it as an inline `data:` URI, docs/jmap-conformance.md K6).
- [ ] The Contacts view's search box filters the cards already loaded, in the browser. Server search is the Pro
      interface's search palette (Ctrl+K): the start of a surname finds the card, and `angstrom` finds "Ångström".
- [ ] Import a `.vcf` with a few cards (one with a non-ASCII name, one with a photo): each appears in the default book
      and in the second browser. Export them: the file opens in another address book with the names, emails, phones
      and photo.
- [ ] A Shared Account's book: a User with a `member` Grant sees it listed under the Shared Account's name, and a card
      created there by one member shows for another. A `reader` sees the cards and cannot create, edit or delete one;
      record what Bulwark shows when they try.

## Calendar invitations

The test deployment's outbound sandbox lets mail reach only its own Domains, so these use two test Users there, alice
and bob ([docs/ops/test-deployment.md](../ops/test-deployment.md)). Each step sends one message between them and
nothing outside the Domain.

- [ ] As alice, create an event with bob as attendee, "send invitations" checked. Within a minute or two bob's Inbox
      has "Invitation: <title>" from alice, with a text part and a `text/calendar; method=REQUEST` part (Email/get
      `bodyStructure`), and nothing new is in alice's Sent.
- [ ] Bob's copy passed DMARC: his Email/get with `header:Authentication-Results:asText` shows `dmarc=pass` for
      the test Domain, so bob's copy passes the authentication gate (ADR 0032).
- [ ] As bob, open the invitation in Bulwark's mail view, accept it: the event is in bob's calendar, and alice's
      Inbox gets "Accepted: <title>" with `method=REPLY` and bob as the one ATTENDEE.
- [ ] As alice, move the event an hour: bob gets an updated REQUEST, SEQUENCE one higher. Delete it: bob gets
      "Cancelled: <title>" with `method=CANCEL`.
- [ ] On a deployment whose sandbox is off, invite a Gmail, an Outlook.com and an iCloud address once
      each: each shows the invitation with the right time in its own zone (the message carries a VTIMEZONE for its
      IANA zone), its accept comes back as a REPLY, and a cancel removes the event. Record any that shows the time
      wrong or refuses the message.

## Record

- [ ] Bulwark version, browser and version.

Run 2026-12-04 with Bulwark Lite 1.17.1 (the release the harness pins) on Ubuntu 24.04.4 LTS, against local wrangler
dev in a Boat sandbox at commit 8a042a46, driven by `.boat/checklists/bulwark`: 1 pass, 0 fail, 23 not run. The driver
drives no browser, so no browser version is recorded. Every step it does not drive is not run: the UI flows
are not scripted yet (the Bulwark conformance suite in `.boat/test` covers `contacts-list`, `contacts-create` and
`contacts-search`), and the calendar invitations need the test deployment.

- pass: Scheduled send: the Session's Submission capability has `maxDelayedSend: 2592000` and a `FUTURERELEASE`
  entry (the server half of the first item; Bulwark's "Send later" was not driven).
- not run: Scheduled send: The composer offers Send later.
- not run: Scheduled send: Schedule a message ten minutes ahead; it appears under scheduled mail, Sent at once,
  undoStatus pending.
- not run: Scheduled send: It arrives at that time with Date the scheduled time; the submission turns final.
- not run: Scheduled send: Cancel another scheduled message: it returns to Drafts and never arrives.
- not run: Scheduled send: Reschedule one (1.17.0 or later): it arrives once, at the new time.
- not run: Scheduled send: A time past 30 days is refused; with maxDelayedSendSeconds 3600 a two-hour schedule is
  refused.
- not run: Scheduled send: With maxDelayedSendSeconds 0, Send later is gone after a reload.
- not run: Read state per User: A opens a message: read for A, unread for B.
- not run: Read state per User: B marks another read as a reader; B cannot flag or move it.
- not run: Read state per User: A flags a message: B sees the flag.
- not run: Read state per User: A's read changes never refresh B's list; a new message refreshes both.
- not run: Read state per User: Remove B's Grant and give it again: B's read marks are gone.
- not run: Contacts: The Contacts view lists the default book and every card, non-ASCII names as typed.
- not run: Contacts: Create, edit and delete a card, seen from a second browser.
- not run: Contacts: Upload a photo on a card.
- not run: Contacts: Search: the view's filter and the Pro search palette (angstrom finds Ångström).
- not run: Contacts: Import and export a .vcf.
- not run: Contacts: A Shared Account's book for a member and a reader.
- not run: Calendar invitations: An invitation from alice reaches bob with a text/calendar REQUEST part; needs the test
  deployment: two Users on a ready Domain with real routing.
- not run: Calendar invitations: Bob's copy passed DMARC; needs the test deployment: DMARC needs real DNS and Email
  Routing.
- not run: Calendar invitations: Bob accepts: alice gets the REPLY; needs the test deployment.
- not run: Calendar invitations: Move and delete the event: bob gets the update and the cancel; needs the test
  deployment.
- not run: Calendar invitations: Gmail, Outlook.com and iCloud invitees; needs a deployment with the outbound sandbox
  off and outside mailboxes.
