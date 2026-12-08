# Thunderbird over IMAP checklist

Run before each release that changes IMAP, through the local bridge, then against the public mail host
([docs/ops/go-live.md](../ops/go-live.md)) of a test deployment
([docs/ops/test-deployment.md](../ops/test-deployment.md)). Note the Thunderbird version, the Cubby commit and the
date in the release's entry in [CHANGELOG.md](../../CHANGELOG.md), with any item that failed.
[docs/imap-conformance.md](../imap-conformance.md) lists the behaviour that is expected to differ from other servers;
an item that fails only because of one of those is noted, not a blocker.

## Before you start

- `bun run conformance --serve` from the repository root ([docs/ops/imap.md](../ops/imap.md)). It prints the CA
  file, the JMAP origin (`https://localhost:<port>`), two Users (`primary@conformance.test`,
  `secondary@conformance.test`) with their app passwords, and IMAP on 127.0.0.1:1993 with implicit TLS.
- New mail locally comes through `wrangler dev`'s local email route. One message:

  ```sh
  printf 'From: a@example.net\r\nTo: primary@conformance.test\r\nSubject: Test\r\n\r\nBody\r\n' |
    curl -sk --data-binary @- 'https://localhost:<port>/cdn-cgi/local/email?from=a@example.net&to=primary@conformance.test'
  ```

  For the 10,000-message sync, the same in `for i in $(seq 10000); do ...; done` (some minutes).
- In Thunderbird, Settings > Privacy & Security > Certificates > Manage Certificates > Authorities > Import the
  printed CA file and tick "This certificate can identify websites". Remove it when done.
- A JMAP client beside Thunderbird for the round trips: Bulwark or aerc over JMAP at the printed JMAP origin
  (trusting the printed CA), signed in as the same User.

## Connect

- [ ] Add the account by hand: IMAP, `127.0.0.1`, port 1993, SSL/TLS, normal password, username
      `primary@conformance.test`. Thunderbird accepts it without a certificate warning.
- [ ] The folder pane shows Inbox, Drafts, Sent, Trash, Junk and Archive with their special-use icons, and no
      duplicate Trash or Sent.
- [ ] Record how many connections it holds (`lsof -nP -iTCP:1993 -sTCP:ESTABLISHED`; up to 5).

## Sync

- [ ] Deliver 10,000 messages (above); Thunderbird lists all 10,000 messages in the
      Inbox. Record how long the first full sync takes.
- [ ] Open a message: its body and headers show. Scrolling the list stays responsive.
- [ ] Folder sizes (Properties, General Information) show a size, read from STATUS SIZE.

## Flags and moves

- [ ] Mark a message read, unread and starred in Thunderbird; the JMAP client shows each change, and the other way
      round, within a minute.
- [ ] Add a Thunderbird tag (Important, `$label1`): the JMAP client shows the `$label1` Keyword.
- [ ] Move a message to another folder by drag and drop; it leaves the source and appears in the target in both
      clients.
- [ ] Delete a message: it moves to Trash. Empty Trash: it is gone in both clients.
- [ ] Create, rename and delete a folder; create a subfolder under it first and see DELETE refused while it has one
      (imap-conformance N5).

## Drafts and new mail

- [ ] Write a message and save it as a draft twice with changes; Drafts holds one copy, the latest.
- [ ] With the Inbox open and idle, deliver one message: it appears within a few
      seconds without a manual refresh (IDLE). Record the delay.

Sending is covered by [smtp-thunderbird.md](smtp-thunderbird.md).

## Reconnect

- [ ] `touch packages/worker/src/index.ts` so `wrangler dev` reloads, the local stand-in for a deploy: every session ends, Thunderbird reconnects without asking for the password again, nothing is
      downloaded again (QRESYNC kept the folder), and new mail still arrives.

## Shared Accounts, shares and quota

- [ ] With a Grant on a Shared Account, its folders show under `Shared Folders/<label>` without a visit to
      Thunderbird's Subscribe dialog (a Grant holder starts subscribed, N6); with a folder shared from
      another User, it shows under `Other Users/<their address>`. Both open and read.
- [ ] A shared folder's Properties, Sharing tab, shows the rights MYRIGHTS gives. With a folder shared with
      `lrs` only, marking a message read works, flagging or deleting it is refused with a message.
- [ ] The Inbox's Properties, Quota tab, shows the usage and limit (GETQUOTAROOT).

## Read-only app password

A second account (or profile) for the same User with a read-only app password
(`cubby app-password create <label> --read-only`, ADR 0056); the JMAP client keeps the full password to check the
server's state. Where Thunderbird's own display differs from the server, record what it shows.

- [ ] The account connects and the folder pane shows the folders; MYRIGHTS is `lr` and SELECT `[READ-ONLY]`.
- [ ] Open an unread message: it shows, with no error, and stays unread on the server (JMAP).
- [ ] Star, delete and move a message: the server's Email is unchanged and Thunderbird shows it in its folder again
      at the next Get Messages. Record what it shows in between (an alert, a local change).
- [ ] Save a draft: refused with a message, without the compose window hanging; nothing is written. Send a
      message: refused at MAIL with a message, so no copy is made in Sent.
- [ ] With the Inbox open and idle, deliver one message: it appears within a few seconds (IDLE).
- [ ] After the refusals it holds no more connections than with a full password and does not log in again in a
      loop.

## Record

- [ ] Thunderbird version, operating system, connection count, the first sync time and the IDLE delay.

Run 2026-12-04 with Thunderbird 161.0 (Mozilla's Linux build) on Ubuntu 24.04.4 LTS, against local wrangler dev in a
Boat sandbox at commit 5eca0751, driven by `.boat/checklists/imap-thunderbird`: 13 pass, 3 fail, 2 not run. The sync
used 1,000 messages, not 10,000 (see the aerc checklist's Record). The run before it, at 8a042a46, failed the shared
item; this one is the first after a Grant holder started subscribed (N6).

- pass: Connect: the account added by hand (127.0.0.1:1993, SSL/TLS, normal password) connects with the run's CA
  trusted and no certificate warning.
- pass: Connect: one folder for each special-use role, no duplicate: Inbox, Drafts, Sent, Archives (`\Archive`), Spam
  (`\Junk`) and Trash.
- pass: Connect: 1 connection to 1993 after setup; 5 once the later steps had folders open, each idling on its own
  folder.
- pass: Sync: 1,000 messages imported; the Inbox lists 1,007, 60 s from opening it to the last header. Thunderbird
  downloads every body for offline use in the same pass (`UID fetch ... BODY.PEEK[]`).
- pass: Sync: Open a message: its body and headers show in the message pane.
- not run: Sync: scrolling the list stays responsive; not measurable by script.
- fail: Sync: folder size. Thunderbird 161 sends no `STATUS ... SIZE`: its STATUS asks only UIDNEXT, MESSAGES, UNSEEN
  and RECENT, and the 242,249 bytes it holds for the Inbox are its offline copy's size. Points at the client: Cubby
  advertises `STATUS=SIZE` and Thunderbird does not use it, so the item's "read from STATUS SIZE" does not hold for
  this release. Unchanged from the run before.
- pass: Flags and moves: read, unread and starred reached JMAP; a `$flagged` set over JMAP showed in Thunderbird 2 s
  later (IDLE). The run before saw this step fail once (no untagged FETCH in 88 s); it did not recur.
- pass: Flags and moves: the Important tag reached JMAP as `$label1`.
- pass: Flags and moves: a move to Archives (Thunderbird's copy service, which a drag calls; `UID MOVE`) left the
  Inbox, and the Email is in Archive.
- pass: Flags and moves: delete moved the message to Trash (`UID MOVE`); Empty Trash removed the Email.
- fail: Flags and moves: create, rename and the subfolder worked (CREATE, RENAME, CREATE `Later2/Sub`). Deleting a
  folder outside Trash moves it there (`RENAME "Later2" "Trash/Later2"`); deleting it in Trash sends
  `DELETE "Trash/Later2/Sub"` first, then `DELETE "Trash/Later2"`, both OK. Thunderbird never sends DELETE for a
  folder that has a subfolder, so N5's refusal cannot be reached from it: the item's expectation does not fit this
  client, and Cubby did what it was asked. Each UNSUBSCRIBE of the old name after a RENAME or DELETE is answered
  `NO [NONEXISTENT]`, which Thunderbird ignores. Unchanged from the run before.
- pass: Drafts and new mail: saving a draft twice with changes leaves one copy in Drafts.
- pass: Drafts and new mail: with the Inbox open and idle, a delivered message was listed 2 s after delivery, with
  no refresh (IDLE).
- fail: Reconnect: wrangler dev's reload closed the Inbox's IDLE connection (Thunderbird's log: the stream closed as
  it sent IDLE again, no BYE), and Thunderbird closed its socket without opening another; the message delivered
  after the reload did not show within 120 s. Get Messages then connected again, logged in with no password prompt
  and listed it. Points at the client: Thunderbird reconnects at its next server command (Get Messages or its
  periodic check), not when an idling connection drops. It sends no `ENABLE QRESYNC`, so the item's "QRESYNC kept
  the folder" does not apply. Unchanged from the run before.
- pass: Shared Accounts, shares and quota: the Shared Account's folders show under `Shared Folders/shared` (Archive,
  Drafts, INBOX, Junk, Sent, Trash) with no visit to the Subscribe dialog. Thunderbird's first
  `list (subscribed) "" "*" return (special-use)` after setup returned all six with `\Subscribed`, it sent no
  SUBSCRIBE for them, and it then selected each (`OK [READ-WRITE]`; the shared INBOX is empty in this run, so no
  message was read from it). MYRIGHTS gives `lrswipktecd` on each. Failed in the run before, when none was
  subscribed.
- not run: Shared Accounts, shares and quota: Other Users, MYRIGHTS on a shared folder's Sharing tab and an
  `lrs`-only share; the run seeds no folder share between the Users.
- pass: Shared Accounts, shares and quota: the Inbox's quota, as the Quota tab reads it, is STORAGE 3,317 of
  4,882,812 KB from GETQUOTAROOT.
- Note: Thunderbird is driven through Marionette in its chrome context, calling the mail APIs its UI commands call
  (`tb/ops.js`): the account is created as the manual setup fills it in, moves use the copy service rather than a
  drag, the password is held in memory as if typed at the first prompt, and its IMAP protocol log (MOZ_LOG) is the
  evidence for what it sent. Not run against a public mail host.

Read-only app password: run 2026-12-08 with Thunderbird 161.0 on Ubuntu 24.04.4 LTS, against local wrangler dev in
a Boat sandbox at commit 0241b82d (v0.3.0), driven by `.boat/checklists/imap-thunderbird read-only`, which runs only
this section (a full run takes it last): 9 pass, 0 fail. The rest of the checklist was not run again; its result
above is the 2026-12-04 run's. Thunderbird ran on a second profile whose one account held a read-only app password
for `primary@conformance.test`, made with `POST /admin/app-passwords` (`readOnly: true`); the server's state was
read over JMAP with the full password. Thunderbird works with it: reading, IDLE and connections are as with a full
password, every change is refused with a message or reverts at the next Get Messages, and the server never changes.
What may surprise a user: Thunderbird changes its own display first and shows the server's state only later.

- pass: Read-only app password: the account connects and the folder pane shows Inbox, Archives, Drafts, Spam, Sent,
  Trash and Shared Folders. MYRIGHTS is `lr` on every folder, the Shared Account's too, and each SELECT is answered
  `OK [READ-ONLY]`; no alert.
- pass: Read-only app password: opening an unread message shows its body with no alert. Thunderbird shows it read
  and sends no STORE (none in the whole session); the server keeps it unread (no `$seen` over JMAP). After Get
  Messages Thunderbird shows it unread again.
- pass: Read-only app password: star. Thunderbird sends nothing and shows no alert; the star shows until Get
  Messages, which takes it away. The server's Email is unchanged.
- pass: Read-only app password: delete. Thunderbird sends `UID MOVE` to Trash, answered `NO [NOPERM] Permission
  denied`, shows the modal alert "The current operation on 'Inbox' did not succeed. The mail server for account
  Read-only responded: [NOPERM] Permission denied.", and says "Moved 1 message from Inbox to Trash" in the status
  bar. The message leaves the Inbox list and shows in Trash; Get Messages brings it back to the Inbox, while its copy
  in Trash stays until Trash is opened. The server's Email stays in the Inbox.
- pass: Read-only app password: move to Archive. As delete: `UID MOVE` to Archive, `NO [NOPERM]`, the same alert;
  after Get Messages Thunderbird shows it in the Inbox only. The server's Email stays in the Inbox.
- pass: Read-only app password: save a draft. `APPEND "Drafts"` is answered `NO [NOPERM]`; Thunderbird shows the
  alert "The current operation on 'Drafts' did not succeed ... [NOPERM] Permission denied.", then "Save Draft Error:
  Unable to save your message as a draft." (seen in a separate pass; the run's screenshot accepted the second before
  it was read). Once both are dismissed the compose window stays open and is neither saving nor sending; nothing is
  written on the server.
- pass: Read-only app password: send. SMTP accepts AUTH and refuses `MAIL FROM` with `550 5.7.1 Not authorised to
  send as this address`; Thunderbird shows "Sending of the message failed ... The mail server responded: Not
  authorised to send as this address. Please verify that your email address is correct in your account settings
  and try again." and keeps the compose window open. No copy to Sent is tried, since the send fails first. The
  message's wording points at the address, not at the read-only password.
- pass: Read-only app password: with the Inbox open and idle, a delivered message is listed 2 s after delivery, with
  no refresh (IDLE).
- pass: Read-only app password: after the refusals Thunderbird holds 5 connections, still 5 a minute later, with 5
  logins in the whole session. It retried nothing: the session's only NO answers were the two moves and the APPEND.
