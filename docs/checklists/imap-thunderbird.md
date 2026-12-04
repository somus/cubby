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

- [ ] With a Grant on a Shared Account, its folders show under `Shared Folders/<label>` once subscribed in
      Thunderbird's Subscribe dialog (a shared Mailbox starts unsubscribed, N6); with a folder shared from
      another User, it shows under `Other Users/<their address>`. Both open and read.
- [ ] A shared folder's Properties, Sharing tab, shows the rights MYRIGHTS gives. With a folder shared with
      `lrs` only, marking a message read works, flagging or deleting it is refused with a message.
- [ ] The Inbox's Properties, Quota tab, shows the usage and limit (GETQUOTAROOT).

## Record

- [ ] Thunderbird version, operating system, connection count, the first sync time and the IDLE delay.

Run 2026-12-04 with Thunderbird 161.0 (Mozilla's Linux build) on Ubuntu 24.04.4 LTS, against local wrangler dev in a
Boat sandbox at commit 8a042a46, driven by `.boat/checklists/imap-thunderbird`: 12 pass, 4 fail, 2 not run. The sync
used 1,000 messages, not 10,000 (see the aerc checklist's Record).

- pass: Connect: the account added by hand (127.0.0.1:1993, SSL/TLS, normal password) connects with the run's CA
  trusted and no certificate warning.
- pass: Connect: one folder for each special-use role, no duplicate: Inbox, Drafts, Sent, Archives (`\Archive`), Spam
  (`\Junk`) and Trash.
- pass: Connect: 1 connection to 1993 after setup; 5 once the later steps had folders open, each idling on its own
  folder.
- pass: Sync: 1,000 messages imported; the Inbox lists 1,007, 61 s from opening it to the last header. Thunderbird
  downloads every body for offline use in the same pass (`UID fetch ... BODY.PEEK[]`).
- pass: Sync: Open a message: its body and headers show in the message pane.
- not run: Sync: scrolling the list stays responsive; not measurable by script.
- fail: Sync: folder size. Thunderbird 161 sends no `STATUS ... SIZE`: its STATUS asks only UIDNEXT, MESSAGES, UNSEEN
  and RECENT, and the 242,249 bytes it holds for the Inbox are its offline copy's size. Points at the client: Cubby
  advertises `STATUS=SIZE` and Thunderbird does not use it, so the item's "read from STATUS SIZE" does not hold for
  this release.
- pass: Flags and moves: read, unread and starred reached JMAP; a `$flagged` set over JMAP showed in Thunderbird 2 s
  later (IDLE). An earlier run in the same sandbox failed this step: the Inbox's IDLE got no untagged FETCH for the
  JMAP flag in 88 s. A plain IMAP session, with and without COMPRESS, then saw the same change at once both when it
  was made during IDLE and just before it, so that failure's cause is unconfirmed.
- pass: Flags and moves: the Important tag reached JMAP as `$label1`.
- pass: Flags and moves: a move to Archives (Thunderbird's copy service, which a drag calls; `UID MOVE`) left the
  Inbox, and the Email is in Archive.
- pass: Flags and moves: delete moved the message to Trash (`UID MOVE`); Empty Trash removed the Email.
- fail: Flags and moves: create, rename and the subfolder worked (CREATE, RENAME, CREATE `Later2/Sub`). Deleting a
  folder outside Trash moves it there (`RENAME "Later2" "Trash/Later2"`); deleting it in Trash sends
  `DELETE "Trash/Later2/Sub"` first, then `DELETE "Trash/Later2"`, both OK. Thunderbird never sends DELETE for a
  folder that has a subfolder, so N5's refusal cannot be reached from it: the item's expectation does not fit this
  client, and Cubby did what it was asked. Each UNSUBSCRIBE of the old name after a RENAME or DELETE is answered
  `NO [NONEXISTENT]`, which Thunderbird ignores.
- pass: Drafts and new mail: saving a draft twice with changes leaves one copy in Drafts.
- pass: Drafts and new mail: with the Inbox open and idle, a delivered message was listed 2 s after delivery, with
  no refresh (IDLE).
- fail: Reconnect: wrangler dev's reload closed the Inbox's IDLE connection (Thunderbird's log: the stream closed,
  no BYE), and Thunderbird closed its socket without opening another; the message delivered after the reload did not
  show within 120 s. Get Messages then connected again, logged in with no password prompt and listed it. Points at
  the client: Thunderbird reconnects at its next server command (Get Messages or its periodic check), not when an
  idling connection drops. It sends no `ENABLE QRESYNC`, so the item's "QRESYNC kept the folder" does not apply.
- fail: Shared Accounts, shares and quota: the Shared Account's folders are not shown. Thunderbird lists subscribed
  folders only (`using_subscription` true) and asked `list (subscribed) "" "Shared Folders/*" return (special-use)`,
  which returned nothing, while `LIST "" "Shared Folders/*"` returns 7 names (the `shared` label and its six
  Mailboxes), none `\Subscribed`. Thunderbird sends no LSUB. Points at Cubby's subscription state for a Shared
  Account reached by a Grant (none of its Mailboxes subscribed), or at the item expecting them without a subscribe;
  Thunderbird's Subscribe dialog was not driven.
- not run: Shared Accounts, shares and quota: Other Users, MYRIGHTS and an `lrs`-only share; the run seeds no folder
  share between the Users.
- pass: Shared Accounts, shares and quota: the Inbox's quota, as the Quota tab reads it, is STORAGE 3,325 of
  4,882,812 KB from GETQUOTAROOT.
- Note: Thunderbird is driven through Marionette in its chrome context, calling the mail APIs its UI commands call
  (`tb/ops.js`): the account is created as the manual setup fills it in, moves use the copy service rather than a
  drag, the password is held in memory as if typed at the first prompt, and its IMAP protocol log (MOZ_LOG) is the
  evidence for what it sent. Not run against a public mail host.
