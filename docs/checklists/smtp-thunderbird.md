# Thunderbird SMTP submission checklist

Run before each release that changes SMTP submission. Thunderbird sends over SMTP submission on
465 with implicit TLS and keeps its Sent copy over IMAP. It runs on the desktop against the local bridge, then against
the public submission host. Note the Thunderbird version, the operating system, the Cubby
commit and the date with the result, and any item that failed.

## Before you start

- Locally: `bun run conformance --serve` from the repository root. It prints the CA file, two Users
  (`primary@conformance.test`, `secondary@conformance.test`) with their app passwords, IMAP on 127.0.0.1:1993 and
  submission on 127.0.0.1:1465. Sent mail goes only to Miniflare's send_email stub; each message's file is named in
  `.conformance/serve/wrangler.log`.
- In Thunderbird, Settings > Privacy & Security > Certificates > Manage Certificates > Authorities > Import the
  printed CA file and tick "This certificate can identify websites". Remove it when done.
- A second client signed in as the secondary User (Thunderbird profile, or JMAP), to see what arrives. Locally a sent
  message reaches no one: deliver the stub's file to a User with
  `curl -k --data-binary @<file> 'https://localhost:<port>/cdn-cgi/local/email?from=<sender>&to=<recipient>'`.

## Set up

- [ ] Add a mail account by hand: IMAP server 127.0.0.1, port 1993, SSL/TLS, Normal password; SMTP server 127.0.0.1,
      port 1465, SSL/TLS, Normal password; username the primary Address, password its app password. Thunderbird
      accepts it without a certificate warning.
- [ ] Record whether Thunderbird uses AUTH PLAIN or LOGIN (the wrangler log does not show it; the session's metric
      does not either, so note what the account settings say).

## Send

- [ ] Send a message to the secondary User. Thunderbird reports no error, the stub's file appears in the log, and
      its `From` is the primary Address.
- [ ] The Sent folder holds the message exactly once (Thunderbird APPENDs it; the server files none).
- [ ] Send with three recipients, two of them on the run's Domain, one `someone@example.com`: Thunderbird reports the
      outside recipient refused (`550 5.7.1 Recipient outside the outbound sandbox`) and does not send.
- [ ] Attach a file of 6 MB: Thunderbird refuses before uploading or the server answers `552 5.3.4`; record which.
- [ ] Add a second identity with another User's Address as From and send with it: refused with `550 5.7.1`.
- [ ] Give the primary User a member Grant on a Shared Account with an Address (`cubby account create`, `cubby address
      create`, `cubby grant create`), add an identity with that Address, its copies kept in the primary's own Sent, and
      send with it. The Shared Account's Sent (`Shared Folders/<label>/Sent`) holds the message exactly once, read
      (the server files it, ADR 0068), and the primary's own Sent holds Thunderbird's copy. A second member sees it
      in the shared Sent, read, over IMAP or JMAP.

## Delivery status and receipts

- [ ] Options > Delivery Status Notification on, send to the secondary User. Locally no Email Sending event comes,
      so no DSN arrives; record that the send succeeded with `NOTIFY=SUCCESS,FAILURE` (the smtp suite's
      `flow/dsn-after-delivery` checks the DSN itself). Against the public host, a DSN `relayed` arrives in the Inbox
      once the message is delivered.
- [ ] Against the public host only: send to an unknown address on a Cubby Domain; a failure DSN from
      `mailer-daemon@` arrives in the Inbox.
- [ ] Options > Return Receipt on, send; open the message as the secondary User in Thunderbird and send the receipt.
      Thunderbird sends it with `MAIL FROM:<>`, and the server accepts it.

## Replies

- [ ] As the secondary User, reply to a message the primary sent over SMTP. Record whether the reply joins the Sent
      message's thread in the primary's Inbox. Expected to join through the provider's Message-ID, linked to the
      APPENDed Sent copy (docs/smtp-conformance.md, E3).

## Record

- [ ] Thunderbird version, operating system, the AUTH mechanism, the over-size result, the reply-threading result and
      where the Shared Account send's copies landed.

Run 2026-12-04 with Thunderbird 161.0 (Mozilla's Linux build) on Ubuntu 24.04.4 LTS, against local wrangler dev in a
Boat sandbox at commit 8a042a46, driven by `.boat/checklists/smtp-thunderbird`: 8 pass, 0 fail, 3 not run.

- pass: Set up: the account added by hand, IMAP 127.0.0.1:1993 and SMTP 127.0.0.1:1465, SSL/TLS, normal password,
  with no certificate warning.
- pass: Set up: Thunderbird uses AUTH PLAIN (its SMTP log: "Possible auth methods: PLAIN,LOGIN", "Authentication via
  AUTH PLAIN"), with the account set to Normal password.
- pass: Send: a message to the secondary User: no error, the send stub's message is From the primary Address, and
  Sent holds one copy (Thunderbird's APPEND).
- pass: Send: three recipients, one `someone@example.com`: `550 5.7.1 Recipient outside the outbound sandbox` at its
  RCPT; Thunderbird keeps the compose window open with the error, and nothing is sent.
- pass: Send: a 6 MB attachment: Thunderbird does not refuse it itself (the server advertises `SIZE 5225472`); it sends
  `MAIL FROM:<...> BODY=8BITMIME SIZE=8223050` and the server answers `552 5.3.4 Message size exceeds the limit`
  before any data.
- pass: Send: a second identity with the secondary User's Address as From: `550 5.7.1 Not authorised to send as this
  address` at MAIL FROM.
- pass: Delivery status and receipts: with Delivery Status Notification on, the send succeeds; Thunderbird sends
  `RET=FULL ENVID=<...>` and `NOTIFY=SUCCESS,FAILURE,DELAY`. Locally no DSN arrives (no Email Sending event).
- not run: Delivery status and receipts: a failure DSN from `mailer-daemon@` for an unknown address; public host only.
- pass: Delivery status and receipts: with Return Receipt on, the sent message carries `Disposition-Notification-To`.
- not run: Delivery status and receipts: the secondary User sends the receipt with `MAIL FROM:<>`; not automated, it
  needs the receipt prompt answered in the secondary account's message view.
- not run: Replies: a reply from the secondary User joins the Sent message's thread (E3); not automated, it needs a
  reply composed as the secondary User.
- Note: each message is composed in a real compose window from its fields and sent with the window's Send command,
  driven through Marionette; the server's answers are read from Thunderbird's SMTP client log
  (`mailnews.smtp.loglevel` All). Not run against the public submission host.
