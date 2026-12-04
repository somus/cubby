# iOS and iPadOS Mail over IMAP and SMTP checklist

Run once public IMAP and SMTP are on ([docs/ops/go-live.md](../ops/go-live.md)), first against a test deployment
([docs/ops/test-deployment.md](../ops/test-deployment.md)), then before each release that changes IMAP, SMTP
submission or discovery. iOS Mail cannot reach the local bridge. Note the device, the iOS version, the Cubby commit
and the date in the release's entry in [CHANGELOG.md](../../CHANGELOG.md), with any item that failed.
[docs/imap-conformance.md](../imap-conformance.md) and [docs/smtp-conformance.md](../smtp-conformance.md) list the
behaviour expected to differ from other servers.

## Before you start

- `mail.host` set, `imap.enabled` and `smtp.enabled` on, the Domain's discovery published (`cubby doctor` shows
  no "is not published" warning), and a test User with an app password (`cubby app-password create ios --user-id <id>`).
- A second client (Thunderbird, or JMAP through Bulwark) signed in as the same User, for the round trips.
- `cubby address mobileconfig <address> --out ios.mobileconfig` on the Operator's machine.

## Set up with the profile

- [ ] AirDrop or mail `ios.mobileconfig` to the device and install it in Settings > General > VPN & Device
      Management. It shows as "Not Signed" (expected: the profile is unsigned). The device asks for the app
      password once and installs without a second prompt for the outgoing server.
- [ ] Settings > Apps > Mail > Mail Accounts shows the account with incoming and outgoing server the mail host, SSL
      on, ports 993 and 465.
- [ ] Remove the profile: the account goes with it.

## Set up by hand

- [ ] Mail Accounts > Add Account > Other > Add Mail Account, with the address and app password. Record whether iOS
      finds the servers by itself (it does not read autoconfig; note whether it tries the SRV records), or asks for
      them. If asked: IMAP, host name the mail host, user name the full address, the app password, for both the
      incoming and the outgoing server. iOS verifies and saves with SSL on, ports 993 and 465.
- [ ] A wrong password is refused at verification, and the account is not saved.

## Mail

- [ ] The mailbox list shows Inbox, Drafts, Sent, Junk, Trash and Archive as Mail's own mailboxes, with no second
      "Sent Messages" or "Deleted Messages" made by iOS.
- [ ] Mark read, flag, move and delete a message; the second client shows each change within a minute.
- [ ] With Mail open on the Inbox, deliver one message: it appears within seconds (IDLE). With Mail in the
      background it appears at the fetch interval, not by push (imap-conformance D2). Record both delays.

## Send

- [ ] Send a message to an outside address over 465: it is delivered, and Sent holds it exactly once (iOS appends
      it; the server files none).
- [ ] Reply from the second client: the reply threads with the sent message on the device.
- [ ] Send with a 6 MB attachment: refused with `552 5.3.4` or sent; record which, and what iOS shows.

## 587 and STARTTLS

- [ ] Record whether iOS, on a failure at 465, offers or tries 587. Cubby serves submission on 465 only, implicit
      TLS; STARTTLS on 587 is not offered ([docs/ops/imap.md](../ops/imap.md), "Port 587"). An outgoing server set to
      587 fails to verify; set it back to 465 with SSL on.

## Record

- [ ] Device and iOS version, how the account was set up, the IDLE and background delays, the attachment result.
