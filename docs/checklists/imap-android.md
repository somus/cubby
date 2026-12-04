# Android over IMAP and SMTP checklist: Thunderbird for Android (K-9) and FairEmail

Run once public IMAP and SMTP are on ([docs/ops/go-live.md](../ops/go-live.md)), first against a test deployment
([docs/ops/test-deployment.md](../ops/test-deployment.md)), then before each release that changes IMAP, SMTP
submission or discovery. Run the whole list in Thunderbird for Android (or K-9 Mail, the same code) and again in
FairEmail. Note the device, the Android and app versions, the Cubby commit and the date in the release's entry in
[CHANGELOG.md](../../CHANGELOG.md), with any item that failed. [docs/imap-conformance.md](../imap-conformance.md) and
[docs/smtp-conformance.md](../smtp-conformance.md) list the behaviour expected to differ from other servers.

## Before you start

- `mail.host` set, `imap.enabled` and `smtp.enabled` on, the Domain's discovery published (`cubby doctor` shows
  no "is not published" warning), and a test User with an app password.
- Autoconfig answers: `curl -s 'https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml'` lists IMAP 993 and
  SMTP 465, SSL, at the mail host.
- A second client (desktop Thunderbird, or JMAP through Bulwark) signed in as the same User, for the round trips.

## Autodiscovery

- [ ] Add an account with only the address and the app password. Thunderbird for Android finds the servers through
      autoconfig and fills in IMAP on 993 and SMTP on 465, SSL/TLS, user name the full address. Record whether it
      also shows the setup as found (and from where).
- [ ] FairEmail: the quick setup ("Other provider") with the address and app password finds the same settings.
      Record whether it used autoconfig or the `_imaps._tcp` and `_submissions._tcp` SRV records (its log shows it).
- [ ] On a test deployment only: with `smtp.enabled` off, autoconfig lists IMAP alone; with `mail.host` unset, it
      answers 404. Record what each app then asks for.

## Sign-in

- [ ] The app password signs in for both IMAP and SMTP; a revoked one (`cubby app-password delete`) is refused at
      the next connection.
- [ ] A wrong password is refused, and the app says so rather than retrying in a loop.

## Mail and push

- [ ] The folder list shows Inbox, Drafts, Sent, Junk, Trash and Archive, and the app assigns its special folders
      to them by itself.
- [ ] Mark read, star, move and delete; the second client shows each change within a minute, and changes made there
      show in the app.
- [ ] With push on (Thunderbird for Android: folder push; FairEmail: "Synchronize" always, the default), deliver one
      message with the screen off: a notification comes within seconds (IDLE). Record the delay, and whether the
      connection survives an hour idle (the session renews; the app reconnects without a prompt).

## Send

- [ ] Send to an outside address over 465: it is delivered, and Sent holds it exactly once (the app appends it; the
      server files none). In FairEmail, record whether it was set to store a sent copy.
- [ ] Send with a 6 MB attachment: refused with `552 5.3.4` or sent; record which, and what the app shows.

## 587 and STARTTLS

- [ ] Set the outgoing server to 587 with STARTTLS by hand: the app fails to connect. Cubby serves submission on
      465 with implicit TLS only ([docs/ops/imap.md](../ops/imap.md), "Port 587"). Set it back to 465, SSL/TLS.

## Record

- [ ] Device, Android and app versions, how each app discovered the settings, the push delay and the attachment
      result.
