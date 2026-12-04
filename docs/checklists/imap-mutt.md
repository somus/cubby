# mutt and neomutt over IMAP checklist

Run before each release that changes IMAP, through the local bridge, then against the public mail host
([docs/ops/go-live.md](../ops/go-live.md)) of a test deployment
([docs/ops/test-deployment.md](../ops/test-deployment.md)). Run it with neomutt; repeat Connect and Flags with mutt
when it is at hand. Note the client versions, the Cubby commit and the date in the release's entry in
[CHANGELOG.md](../../CHANGELOG.md), with any item that failed. [docs/imap-conformance.md](../imap-conformance.md)
lists the behaviour that is expected to differ from other servers.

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
- A muttrc for the run only (`neomutt -F /tmp/cubby.muttrc`), with the password typed at the prompt rather than
  stored:

  ```
  set imap_user = "primary@conformance.test"
  set folder = "imaps://127.0.0.1:1993/"
  set spoolfile = "+INBOX"
  set record = "+Sent"
  set postponed = "+Drafts"
  set trash = "+Trash"
  set imap_check_subscribed = yes
  set imap_idle = yes
  set imap_qresync = yes        # neomutt only
  set imap_condstore = yes      # neomutt only
  set mail_check_recent = no    # Cubby never sets \Recent (imap-conformance F1)
  set header_cache = "/tmp/cubby-hcache"
  set certificate_file = "/tmp/cubby-certs"   # or ssl_ca_certificates_file = "<the printed CA file>"
  ```

- Accept the certificate once ("(o)nce") at the prompt, unless the CA file is set.

## Connect

- [ ] neomutt logs in and opens INBOX; `c` then `?` lists INBOX, Drafts, Sent, Trash, Junk and Archive.
- [ ] A wrong password is refused and neomutt asks again; the third failure closes the connection.

## Sync

- [ ] Deliver 10,000 messages (above), then reopen INBOX: neomutt lists 10,000 messages. Record the
      time with an empty header cache, and again with it filled (the second open fetches only changes).
- [ ] Open a message; its body shows.

## Flags and moves

- [ ] `N` toggles new, `F` flags, `d` then `$` deletes and expunges; a JMAP client beside it shows each change.
- [ ] A change made in the JMAP client shows after `$` or at the next new-mail check.
- [ ] `s` saves a message to Archive; `C` copies one to another folder (the copy shares its flags with the original:
      imap-conformance W1).
- [ ] With `trash` set, deleting moves to Trash; deleting in Trash removes the message in both clients.

## Drafts and new mail

- [ ] `m`, write, then postpone: the draft is in Drafts; `R` recalls it.
- [ ] With INBOX open, deliver one message: neomutt reports new mail (IDLE, or within
      `mail_check`). Record the delay. With `mail_check_recent` left at its default, neomutt does not report it:
      expected (F1).
- [ ] Search with `/` and `~B word` finds a message by a whole word in its body; a part of a word finds nothing
      (S1).

## Reconnect

- [ ] `touch packages/worker/src/index.ts` so `wrangler dev` reloads: neomutt reconnects at its next command or
      check, keeps the header cache (same UIDVALIDITY) and lists new mail.

## Record

- [ ] neomutt and mutt versions, the sync times with and without the cache, and the new-mail delay.

Run 2026-12-03 with neomutt 20231103 and mutt 2.2.12 (Ubuntu packages) on Ubuntu 24.04.4 LTS, against local wrangler
dev in a Boat sandbox at commit 45b889a3, driven by `.boat/checklists/imap-mutt`: 11 pass, 2 fail, 2 not run. The
sync used 1,000 messages, not 10,000 (see the aerc checklist's Record).

- pass: Connect: neomutt logs in and opens INBOX; `c` then `?` lists INBOX, Drafts, Sent, Trash, Junk and Archive.
- fail: Connect: a wrong password is refused ("Login failed"), but neomutt does not ask again: it shows "Unable to
  open mailbox" and waits, so neither the second prompt nor the third failure happened. The server's refusal is
  right; asking again is up to the client.
- pass: Connect: mutt logs in and lists the six folders.
- pass: Sync: 1,000 messages delivered; neomutt lists them in 2.5 s with an empty header cache, 2.0 s with it
  filled.
- pass: Sync: Open a message; its body shows.
- pass: Flags and moves: `N` (twice: the first marks an old unread message new), `F`, `d` then `$`: JMAP shows
  `$seen`, `$flagged`, then the Email in Trash.
- pass: Flags and moves: a flag set over JMAP shows after `$`.
- pass: Flags and moves: `s` saves to Archive; `C` copies, the copy the same Email in Archive and Inbox with the
  same keywords (W1).
- pass: Flags and moves: deleting in Trash removes the Email.
- not run: Flags and moves: repeating Flags with mutt; the driver runs them with neomutt only.
- pass: Drafts and new mail: `m`, postpone: the draft is in Drafts (one copy after recalling and postponing again);
  `R` recalls it.
- pass: Drafts and new mail: with INBOX open, neomutt counted a delivered message 1 s after delivery.
- not run: Drafts and new mail: `mail_check_recent` at its default (F1); the driver sets it to `no` only.
- pass: Drafts and new mail: `~B muttavocado` (client side) and `=B muttavocado` (server SEARCH BODY) find the
  message; `=B avocado` lists only the harness's "Plain hello", which holds the whole word, not the message
  holding "muttavocado" (S1). Read from the transcript: the driver's own check waited for "No messages matched" and
  failed on that fixture; it now checks the message is not listed.
- fail: Reconnect: wrangler dev's reload closed the connection; neomutt closed INBOX ("Mailbox ... closed"),
  reconnected for its folder checks but did not select INBOX again (its debug log has no SELECT after the reload),
  and did not list the message delivered after it. After `$` its index counted 2,013 messages while the server held
  1,007; reopening INBOX showed 1,007. A second run with neomutt's debug log (2026-12-04, 200 messages) puts both
  on neomutt 20231103: the server's SELECT answered the right EXISTS with UIDVALIDITY unchanged and its FETCH held
  no duplicate UID, and neomutt fetched "from 1 to 207" on top of the 206 messages it still held.
- Note: not run against a public mail host.
