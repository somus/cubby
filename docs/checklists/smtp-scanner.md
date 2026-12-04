# Scanner or printer SMTP submission checklist

Run once per device model before it is documented as working. Network scanners, printers and NAS
units send scans and alerts by SMTP, often with AUTH LOGIN, often only with STARTTLS on 587 or TLS 1.0. Cubby offers
implicit TLS on 465 only (docs/smtp-conformance.md, P1 and P2), so some devices cannot
use it directly and need the relay fallback ([docs/ops/imap.md](../ops/imap.md), "Port 587"). Note the device's make,
model and firmware, the Cubby commit and the date with the result.

## Before you start

- A host the device can reach: the public submission host. The local bridge listens on
  127.0.0.1 only, and a device cannot trust the run's throwaway CA, so this checklist does not run against
  `bun run conformance --serve`.
- An app password for a User whose Address the device will send as, ideally one made for the device
  (`cubby app-password create <device> --user-id <id>`), so it can be revoked alone.
- The device's SMTP settings page and its send log or test-mail button.

## Settings

- [ ] Record the security options the device offers: "SSL/TLS" or "implicit TLS" on a port of choice, STARTTLS
      only, or none. Only SSL/TLS on port 465 works directly.
- [ ] Record the TLS versions it supports, from its manual or settings. TLS 1.0 alone cannot connect.
- [ ] Record the AUTH mechanisms it offers. PLAIN and LOGIN work; CRAM-MD5 alone does not.

## Send

- [ ] With SSL/TLS, port 465, the submission host, the Address as username and the app password: the device's test
      mail succeeds and arrives at a Cubby User.
- [ ] Record what the device puts in MAIL FROM and From. MAIL FROM must be an Address of an Account the User may send
      as, and From an Identity of one; a device that sends as `scanner@local` is refused with `550 5.7.1`, so set its
      sender to the Address.
- [ ] Scan a multi-page document to email at the device's highest resolution: it arrives, or the device reports the
      server's `552 5.3.4` past 5,225,472 bytes; record the size it reached.
- [ ] Revoke the app password: the next send fails with an authentication error the device shows.

## If the device cannot use 465

- [ ] Record why (STARTTLS only, TLS 1.0, no AUTH). The device needs the relay fallback, which terminates STARTTLS on
      587 on its own host and forwards to Cubby through the bridge with `"secure": true` and
      `"service": "submission"`. Never point a device at a plaintext port.

## Record

- [ ] Make, model, firmware, the security options, TLS versions and AUTH mechanisms, and whether it works directly or
      needs the relay.
