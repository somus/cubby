# Inbound mail is accepted once its bytes are in R2, and delivered to the Account synchronously

Status: Accepted

The email handler takes a message in this order:

1. It writes the raw message to R2 and treats that write as the point of acceptance.
2. It parses in the Worker.
3. It calls the Account Durable Object synchronously.

A Queue is used only to retry a delivery that fails after the bytes are durable.

We chose this over routing everything through a Queue because Email Routing cannot generate bounces. Refusals for unknown recipients, hard quota and Sieve reject must be decided while the SMTP session is open. A synchronous path is the only one that can still say no.

The price is that a transient failure after the commit point is retried by us rather than the sender. On that retry path a Sieve reject degrades to a logged discard.

## Consequences

- The handler never throws by accident; the only deliberate throw is a failed R2 write, answered `421 4.3.0` so the sender retries (below).
- `setReject` reasons never say "try again": the reply is permanent. Unknown recipient, mailbox full, Sieve reject and a message over 25 MiB all reach the sender as `555 5.7.1 <reason>`.
- A delivery that keeps failing after the commit point must dead-letter before the Queue's retention deletes it. Retention is 14 days at most (`QUEUE_RETENTION_SECONDS` in `@cubby/model`, set by `setup infra`), so delivery retries stop at 30, about 10.2 days of backoff. A dead-lettered delivery leaves its raw message in R2 and raises `deliveryDeadLettered`. No bounce is sent, since Email Routing cannot send one.
- Parsing happens once in the Worker and the Account DO receives a parsed record, so the DO never reads R2 during delivery.

## Platform facts

Observed on a deployed Worker on 2026-10-13 (inbound spike), unless marked otherwise.

| Handler behaviour | SMTP reply the sender gets |
|---|---|
| Returns normally | `250 2.0.0 Ok` |
| `message.setReject(reason)` | `555 5.7.1 <reason>. <id>`: the only code `setReject` yields |
| Throws | `421 4.3.0 Upstream error, please check https://developers.cloudflare.com/email-routing/postmaster for possible reasons why. <id>`; the sending MTA retries on its own schedule |

Email Routing refuses before `email()` runs, so the Worker never sees these:

- Connecting IP without reverse DNS: `550 Sender IP reverse lookup rejected (<ip>)` at the banner (observed).
- Sender domain with DMARC `p=reject` that the message fails: `550 5.7.1 DMARC checks failed.` at DATA (observed). A Domain should not publish strict `p=reject` unless its outbound mail is DKIM-aligned.
- Unknown local part with no routing rule, including during the minute or two a new rule takes to propagate: `550 5.1.1 Address does not exist.` (observed). Once a catch-all points at the Worker, unknown local parts reach the Worker and get `555 5.7.1` instead.
- Message over 25 MiB; sender IP on an RBL (`554`); neither SPF nor DKIM passes. From Cloudflare's documentation, not reproduced in the spike.

Cloudflare does no documented content spam filtering. Queues delete a message that reaches its retention without dead-lettering it. The default retention is 4 days, the maximum 14, and `wrangler.jsonc` cannot set it (checked 2026-10-14). The old backoff's 100 retries took about 45.2 days, so a failing delivery vanished after 4 days with no alert.
