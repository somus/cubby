# aerc over IMAP checklist

Run before each release that changes IMAP, through the local bridge, then against the public mail host
([docs/ops/go-live.md](../ops/go-live.md)) of a test deployment
([docs/ops/test-deployment.md](../ops/test-deployment.md)). The conformance suite drives aerc over JMAP (`bun run
conformance --suite aerc`); this checklist covers its IMAP backend by hand. Note the aerc version, the Cubby commit
and the date in the release's entry in [CHANGELOG.md](../../CHANGELOG.md), with any item that failed.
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
- aerc checks certificates against the system's trust: add the printed CA file to the login keychain (macOS) or
  the system store for the run, and remove it after.
- A config directory for the run only (`aerc -C /tmp/cubby-aerc/aerc.conf -A /tmp/cubby-aerc/accounts.conf`),
  `accounts.conf` mode 0600:

  ```
  [cubby]
  source = imaps://primary%40conformance.test@127.0.0.1:1993
  source-cred-cmd = printf '%s' '<app password>'
  from = Primary <primary@conformance.test>
  folders-sort = INBOX,Drafts,Sent,Archive,Junk,Trash
  copy-to = Sent
  postpone = Drafts
  check-mail = 1m
  ```

## Connect

- [ ] aerc connects and lists INBOX, Drafts, Sent, Archive, Junk and Trash, with no "All mail".
- [ ] `:connect` after `:disconnect` connects again.

## Sync

- [ ] Deliver 10,000 messages (above); INBOX lists 10,000 messages. Record the time to the full list.
- [ ] Open a message; its body shows in the viewer.

## Flags and moves

- [ ] `:read`, `:unread` and `:flag` show in a JMAP client beside it, and its changes show in aerc within a minute.
- [ ] `:move Archive` and `:copy Archive` (the copy shares flags with the original: imap-conformance W1).
- [ ] `:delete` removes the message in both clients (aerc 0.22 stores `\Deleted` and expunges; it does not move to
      Trash); `:move Trash` files it in Trash.
- [ ] `:mkdir Later`, then `:rmdir Later`.

## Drafts and new mail

- [ ] `:compose`, write, then `:postpone`: the draft is in Drafts; `:recall` reopens it.
- [ ] With INBOX open, deliver one message: aerc shows the message within seconds (IDLE). Record
      the delay.
- [ ] `:filter -b word` (or `:search -b`) finds a message by a whole word in its body.

## Reconnect

- [ ] `touch packages/worker/src/index.ts` so `wrangler dev` reloads: aerc reconnects by itself and new mail still
      arrives.

## Record

- [ ] aerc version, the sync time and the IDLE delay.

Run 2026-12-03 with aerc 0.22.0 (0.22.0-0-gc2f86b7abde3, built from the tag) on Ubuntu 24.04.4 LTS, against local
wrangler dev in a Boat sandbox at commit 45b889a3, driven by `.boat/checklists/imap-aerc`: 11 pass, 1 fail, 0 not
run. The sync used 1,000 messages, not 10,000: a 10,000-message Email/import in an earlier sandbox run lost wrangler
dev's connection near 6,400.

- pass: Connect: aerc connects and lists INBOX, Drafts, Sent, Archive, Junk and Trash, with no All mail.
- pass: Connect: `:connect` after `:disconnect` connects again.
- pass: Sync: 1,000 messages delivered; INBOX lists 1,010 messages, 2.0 s from start to the full list.
- pass: Sync: Open a message; its body shows in the viewer.
- pass: Flags and moves: `:read`, `:unread` and `:flag` reached JMAP; a flag set over JMAP showed in aerc within
  a second.
- pass: Flags and moves: `:move Archive` put it in Archive; `:copy Archive` made the same Email a member of Archive
  and Inbox (W1), keywords `$flagged`, `$seen` shared.
- fail: Flags and moves: `:delete` does not move to Trash. aerc 0.22.0's IMAP `:delete` is `UID STORE +FLAGS
  (\Deleted)` then EXPUNGE, no MOVE (`worker/imap/flags.go`, `handleDeleteMessages`), so the Email was removed at
  once, as the server should. The item's "aerc uses MOVE" does not hold for this release; Trash is `:move Trash`.
- pass: Flags and moves: `:mkdir Later`, then `:rmdir Later`.
- pass: Drafts and new mail: `:compose`, `:postpone`: the draft is in Drafts; `:recall` reopens it.
- pass: Drafts and new mail: with INBOX open, a delivered message showed in 1 s (IDLE).
- pass: Drafts and new mail: `:filter -b aercavocado` finds that message alone.
- pass: Reconnect: after wrangler dev reloads, aerc reconnects by itself; new mail showed 1 s after delivery.
- Note: not run against a public mail host.
