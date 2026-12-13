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

Run 2026-12-13 with Bulwark Lite 1.17.1 (the release the harness pins) in Playwright's headless Chromium on Ubuntu
24.04.4 LTS, against local wrangler dev in a Boat sandbox at commit 11cb537, driven by `.boat/checklists/bulwark` and
`bulwark-ui.ts`: 21 pass, 0 fail, 5 not run. Browser A is the primary User, a member of the seed's Shared Account;
browser B is the secondary User, given a reader Grant on it; a second browser signed in as A stands in for the
contacts items' second browser. The scheduled messages go three minutes ahead rather than ten, and their arrival is
the send stub's output, since wrangler dev sends nothing out.

The calendar invitation steps ran on 2026-12-13 against the test deployment (staging) from macOS, with the same
Bulwark in Playwright's headless Chromium, driven by `.boat/checklists/bulwark-invitations` at commit b786692 plus
the driver: 4 pass, 0 fail. The driver signs in alice and bob with app passwords it creates for the run and revokes
after. The outside-mailbox step is still not run.

- pass: Scheduled send: the Session's Submission capability has `maxDelayedSend: 2592000` and `FUTURERELEASE`, and the
  composer's menu beside Send offers "Schedule send".
- pass: Scheduled send: a message scheduled three minutes ahead is listed under Scheduled, its Email is in Sent at
  once, and its submission is `pending` with sendAt 17:32:00.275, the minute picked plus Bulwark's whole-second
  HOLDFOR.
- pass: Scheduled send: it was sent 2 s after 17:32:00 with `Date: Sun, 13 Dec 2026 17:32:00 +0000`, and the submission
  turned `final`.
- pass: Scheduled send: "Cancel and edit" (Bulwark has no cancel-only action) canceled the submission and returned the
  Email to Drafts; it left the Scheduled list and was never sent.
- pass: Scheduled send: Reschedule ended the old submission and created one new pending one at the new minute; the
  message was sent once, 1 s after it.
- pass: Scheduled send: 31 days ahead, Bulwark's picker refuses it ("This time is later than the server allows.")
  and sends nothing. With `outbound.maxDelayedSendSeconds` 3600, a two-hour schedule from a page that still holds the
  old Session is refused by the server, `invalidProperties` "Requested hold time exceeds maximum of 3600 seconds";
  after a reload Bulwark's picker refuses it itself.
- pass: Scheduled send: with `outbound.maxDelayedSendSeconds` 0 and a reload, the composer shows a plain Send with no
  menu beside it, and the sidebar no Scheduled folder.
- pass: Read state per User: A opens a message: A's Shared Inbox unread count goes from 4 to 3, B's stays 4, and B's
  row is still unread after a reload.
- pass: Read state per User: B marks another read as a reader; A still sees it unread. Bulwark offers B Star, which the
  server answers `forbidden`, leaving `$flagged` unset. Its Move to lists only B's own folders (it offers only
  Mailboxes the User may add to); B's move to the Shared Account's Archive over JMAP is `forbidden`, "the reader Role
  can change only $seen".
- pass: Read state per User: A stars a message and B's row shows the flag without a reload.
- pass: Read state per User: B sent no Email request in the 10 s after A marked a message read and unread; a message
  delivered meanwhile was listed in both.
- pass: Read state per User: after B's Grant is removed and given again, B's `$seen` is gone on the server and in B's
  list, and the shared `$flagged` stays.
- pass: Contacts: the Contacts view lists the books Contacts and Trusted Senders (Primary) and Contacts (Shared), and
  every card, Zoë Ångström as typed.
- pass: Contacts: a card created with two emails and a phone, edited to one email and a new phone, then deleted; each
  state seen in both browsers after a reload.
- pass: Contacts: a photo uploaded on a card is stored as a 1039-character `data:image/jpeg` URI and shows in the list
  and on the card in both browsers.
- pass: Contacts: the view's search box filters in the browser (no ContactCard/query); the Pro interface's palette
  finds Kenji Watanabe by "Wata" and Zoë Ångström by "angstrom".
- pass: Contacts: a .vcf of two cards (one with a non-ASCII name and a photo) imports into Contacts with the photo,
  shows in the second browser, and Settings > Contacts > Export Contacts writes `contacts-2026-12-13.vcf`, whose cards
  Cubby's vCard reader reads back with their names, emails, phones and the photo.
- pass: Contacts: the Shared Account's book is listed as Contacts (Shared); a card A creates there shows for B as a
  member. As a reader, B sees it, Bulwark hides the book menu's New contact, and B's edit and delete are refused
  `accountReadOnly` (the delete with the toast "Failed to delete contact"); the card is unchanged.
- pass: Calendar invitations (the staging run above): "Invitation: <title>" reached bob with a text part and a
  `method=REQUEST` part, SEQUENCE 0; alice's Sent stayed at 0.
- pass: Calendar invitations: bob's copy has `dmarc=pass header.from=staging.pipr.run`, with DKIM passing for the
  Domain and for `cloudflare-email.net`.
- pass: Calendar invitations: Cubby had already filed the invitation in bob's calendar, so Bulwark's banner says
  "Already in your calendar"; Accept set his `participationStatus` on that copy, and alice got "Accepted: <title>",
  `method=REPLY` with the one ATTENDEE `mailto:bob@staging.pipr.run`, PARTSTAT=ACCEPTED. Alice's own copy shows bob
  accepted. Clicked before the banner has found bob's copy, Accept takes Bulwark's import path instead and fails with
  "Could not complete that calendar action." without a request; the driver waits for the banner.
- pass: Calendar invitations: moving the event an hour sent bob a REQUEST with SEQUENCE 0 -> 1 and the new DTSTART;
  deleting it sent "Cancelled: <title>", `method=CANCEL`, SEQUENCE 2.
- not run: Calendar invitations: Gmail, Outlook.com and iCloud invitees; needs a deployment with the outbound sandbox
  off and outside mailboxes.
