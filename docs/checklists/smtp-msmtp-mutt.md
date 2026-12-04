# msmtp and mutt SMTP submission checklist

Run before each release that changes SMTP submission. msmtp sends with implicit TLS
(`tls_starttls off`) and often uses the login Address as MAIL FROM and another Address as From; mutt or neomutt sends
through `smtps://` itself or through msmtp. Neither keeps a Sent copy unless configured to. Note the msmtp and mutt
versions, the Cubby commit and the date with the result, and any item that failed.

## Before you start

- Locally: `bun run conformance --serve` from the repository root. It prints the CA file, two Users with their app
  passwords and submission on 127.0.0.1:1465. Sent mail goes only to Miniflare's send_email stub; each message's file
  is named in `.conformance/serve/wrangler.log`.
- An msmtp configuration (`~/.msmtprc` or `-C <file>`), with the printed values:

  ```
  account cubby
  host localhost
  port 1465
  tls on
  tls_starttls off
  tls_trust_file <the printed CA file>
  auth on
  user primary@conformance.test
  password <the primary User's app password>
  from primary@conformance.test
  ```

## msmtp

- [ ] `printf 'From: primary@conformance.test\nTo: secondary@conformance.test\nSubject: msmtp\n\nHello.\n' | msmtp -a cubby secondary@conformance.test`
      exits 0, and the stub's file appears in the log.
- [ ] With `--debug`, the session shows `AUTH PLAIN` (or the mechanism msmtp chose; record it) and `250 2.0.0 Ok:
      queued as`.
- [ ] Envelope and From differ: run with `--from=primary+cli@conformance.test` (MAIL FROM a `+tag`) and the same
      header From; it is accepted and the stub's file appears. The stub refuses a send whose envelope sender is not the
      From address, so this shows the From Identity went as the envelope sender (docs/smtp-conformance.md, E1).
- [ ] A From the User may not send as: change the header to `From: secondary@conformance.test`; msmtp reports
      `550 5.7.1`.
- [ ] A recipient outside the sandbox (`someone@example.com`): msmtp reports `550 5.7.1 Recipient outside the
      outbound sandbox`.
- [ ] `tls_starttls on` with port 1465: the connection fails (the server speaks TLS at once, P1); record msmtp's
      message, which is what a STARTTLS-only setup sees.

## mutt or neomutt

- [ ] With `set smtp_url = "smtps://primary@conformance.test@localhost:1465/"`, `set smtp_pass = "<app password>"` and
      the CA trusted (`set certificate_file` or `ssl_ca_certificates_file`, by build), compose and send to the
      secondary User; mutt reports the mail sent and the stub's file appears.
- [ ] With `set sendmail = "msmtp -a cubby"` instead, the same send works.
- [ ] Record whether `record` (the Sent copy) was set and where it went: mutt writes it over IMAP only when told to.

## Record

- [ ] msmtp and mutt versions, the AUTH mechanism, and the STARTTLS failure message.

Run 2026-12-03 with msmtp 1.8.24, neomutt 20231103 and mutt 2.2.12 (Ubuntu packages) on Ubuntu 24.04.4 LTS, against
local wrangler dev in a Boat sandbox at commit 45b889a3, driven by `.boat/checklists/smtp-msmtp-mutt`: 10 pass, 0
fail, 0 not run.

- pass: msmtp: a message to the secondary User exits 0 and the stub's file appears.
- pass: msmtp: `--debug` shows AUTH PLAIN and `250 2.0.0 Ok: queued as`.
- pass: msmtp: MAIL FROM `primary+cli@` with the header From unchanged is accepted and sent.
- pass: msmtp: a From the User may not send as: `550 5.7.1 From must be exactly one mailbox: an Identity's address
  or a +tag subaddress of it`.
- pass: msmtp: a recipient outside the sandbox: `550 5.7.1 Recipient outside the outbound sandbox`.
- pass: msmtp: `tls_starttls on` against 1465 fails with "network read error: the operation timed out".
- pass: mutt or neomutt: neomutt and mutt each send over `smtps://`, and the stub's file appears.
- pass: mutt or neomutt: with `sendmail = "msmtp -a cubby"`, the same send works.
- pass: mutt or neomutt: `record`: unset, no copy in Sent; set to the IMAP Sent folder, still none, since neomutt
  in batch mode does not Fcc to an IMAP mailbox ("Fcc to an IMAP mailbox is not supported in batch mode").
