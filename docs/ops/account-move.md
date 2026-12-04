# Moving an Account to another region

`cubby doctor` warns when an Account's object runs in a region other than where most of its requests enter, and
names the move ([ADR 0013](../adr/0013-durable-object-placement.md); `packages/cli/README.md` covers the command).
Move only when the warning has held for days and the users' entry colo is stable across their networks.

1. Check that no nightly or conformance run is in progress (`pgrep -fl "nightly.ts|conformance/src/cli.ts"` finds
   nothing) and that doctor shows no move or restore in progress for the Account.
2. Note the Account's Mailbox counts and state strings, and time a few `Mailbox/get` requests from the users' line
   (time to first byte minus TLS).
3. `cubby account move <id> --region <hint|auto>`. It prints each phase and ends at `committed`; the Account answers
   reads throughout, writes get a retryable 503, and inbound mail waits in the retry queue. `--cancel` gives it up
   before the commit.
4. Check: the same Mailboxes, counts and state strings; a new message lands; doctor shows the new colo with no
   placement warning; Workers Logs spans for the new object (`<id>-g<n>`) run in the region. Callers with a credential
   cached for up to 60 s wake the former object once each in the first minute.

The former object is wiped 24 hours after the commit.

How long writes wait: the copy runs a counted slice an alarm (ADR 0050), at most 2,000 rows or 8 MiB of row values
(full-text rows counting four times their bytes), each page one round trip to the source. At 250,000 Emails it is
about 530 alarms: 36 s in a local workerd (2026-10-29), where the round trip is nothing. Across regions add one
round trip a page, about 830 pages: at 150 ms about two more minutes, so plan for writes refused for three to five
minutes at that size, proportionally less for a smaller Account. Reads are served throughout.

To prove a move on a throwaway User, create it with an explicit `--location`, wait a few minutes before mailing it (a
new Address's routing rule takes one to two minutes; sends before then bounce and count toward the sender's bounce
rate), and erase it afterwards with `eraseAfterMs: 0`.

## History

- 2026-10-16, staging: a throwaway Account KIX to LHR, 89 rows in 36 pages, 14 s; the Operator's Account KIX to MRS,
  56 rows, about 12 s, with `Mailbox/get` from a client whose ISP entered Cloudflare at Marseille falling from 387 ms
  to 201 to 217 ms median.
