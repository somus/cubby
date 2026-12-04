# Apple Mail SMTP submission checklist

Run before each release that changes SMTP submission. Apple Mail on macOS sends over SMTP
submission on 465 with "Use TLS/SSL" and keeps its Sent copy over IMAP. It runs against the local bridge, then
against the public mail host; iOS and iPadOS Mail need the public host. Note the macOS and Mail versions, the Cubby
commit and the date with the result, and any item that failed.

## Before you start

- Locally: `bun run conformance --serve` from the repository root. It prints the CA file, two Users with their app
  passwords, IMAP on 127.0.0.1:1993 and submission on 127.0.0.1:1465. Sent mail goes only to Miniflare's send_email
  stub; each message's file is named in `.conformance/serve/wrangler.log`.
- Open the printed CA file in Keychain Access, add it to the login keychain, and set Trust > "When using this
  certificate" to Always Trust. Delete it when done.

## Set up

- [ ] Mail > Add Account > Other Mail Account, with the primary Address and its app password; when the server cannot
      be found, enter IMAP 127.0.0.1 and SMTP 127.0.0.1. Then Settings > Accounts > Server Settings: untick
      "Automatically manage connection settings" for both, IMAP port 1993 and SMTP port 1465, "Use TLS/SSL" on both,
      authentication Password. The account comes online with no certificate prompt.

## Send

- [ ] Send a message to the secondary User: no error, the stub's file appears in the log, `From` is the primary
      Address.
- [ ] Sent holds the message exactly once.
- [ ] Send to `someone@example.com` beside a User on the run's Domain: Mail reports the outside recipient refused and
      offers to retry or send later; nothing is sent.
- [ ] Attach a file of 6 MB: record whether Mail refuses before uploading, offers Mail Drop, or reports the server's
      `552 5.3.4`.
- [ ] Set the account's Email Address field to another User's Address and send: refused with `550 5.7.1`.

## Replies

- [ ] As the secondary User, reply to a message the primary sent over SMTP. Record whether the reply joins the Sent
      message's conversation. Expected to join through the provider's Message-ID, linked to the APPENDed Sent copy
      (docs/smtp-conformance.md, E3).

## Record

- [ ] macOS and Mail versions, the over-size behaviour and the reply-threading result.
