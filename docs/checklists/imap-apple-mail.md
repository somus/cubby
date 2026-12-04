# Apple Mail (macOS) over IMAP checklist

Run before each release that changes IMAP, through the local bridge, then against the public mail host
([docs/ops/go-live.md](../ops/go-live.md)) of a test deployment
([docs/ops/test-deployment.md](../ops/test-deployment.md)). iOS Mail has its own checklist
([imap-ios-mail.md](imap-ios-mail.md)). Note the macOS and Mail versions, the Cubby commit and the date in the
release's entry in [CHANGELOG.md](../../CHANGELOG.md), with any item that failed.
[docs/imap-conformance.md](../imap-conformance.md) lists the behaviour that is expected to differ from other servers.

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
- Add the printed CA file to the login keychain and trust it for SSL; remove it after the run.
- A JMAP client beside Mail for the round trips (Bulwark or aerc over JMAP at the printed JMAP origin).

## Connect

- [ ] Mail > Add Account > Other Mail Account: name, `primary@conformance.test`, the app password. When the
      automatic setup fails (it always does for a Cubby Domain: Mail asks only Apple's lookup), enter incoming
      server `127.0.0.1`, account type IMAP; Mail then offers the port settings: 1993, TLS/SSL on, password
      authentication. Outgoing can be left unset. Against a public host, the Address's profile
      (`cubby address mobileconfig`, [go-live.md](../ops/go-live.md)) sets the account up instead.
- [ ] The sidebar shows Inbox, Drafts, Sent, Junk, Trash and Archive as Mail's own mailboxes (special use), with no
      second "Deleted Messages" or "Sent Messages" folder made by Mail.

## Sync

- [ ] Deliver 10,000 messages (above); Mail lists all 10,000 messages. Record the time to the full
      list, and whether Mail downloads bodies (BODYSTRUCTURE then BODY[] for each) or headers only.
- [ ] Open a message with an attachment you APPEND yourself (drag a `.eml` into the Inbox): the attachment shows.

## Flags and moves

- [ ] Mark read, unread and flagged; give a flag a colour (orange, `$MailFlagBit0`): the JMAP client shows the
      Keywords with their case kept.
- [ ] Changes from the JMAP client show in Mail within a minute.
- [ ] Move a message to another mailbox; delete one (it goes to Trash); Mailbox > Erase Deleted Items empties Trash
      in both clients.
- [ ] Create, rename and delete a mailbox.

## Drafts and new mail

- [ ] Save a draft, edit and save again: Drafts holds one copy, the latest.
- [ ] With Mail in the foreground, deliver one message: it appears within a few seconds
      (IDLE). Record the delay.

## Reconnect

- [ ] `touch packages/worker/src/index.ts` so `wrangler dev` reloads: Mail reconnects without a password prompt
      and new mail still arrives.

## Shared Accounts and shares

- [ ] With a Grant on a Shared Account, its mailboxes show under `Shared Folders`, and a mailbox shared from another
      User under `Other Users`; both can be read, and a share's messages can be marked read.

## Record

- [ ] macOS and Mail versions, the sync time and mode, and the IDLE delay.
