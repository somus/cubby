# Outbound mail is a per-recipient job that keeps our own Message-ID

Status: Accepted

Submissions are not sent inside the JMAP request: the Account DO stores the final MIME, enqueues a send job, and the job calls the `send_email` binding once per envelope recipient, retrying retryable codes with backoff and recording status per recipient. We send one raw message per recipient because the binding takes a single envelope recipient and that gives Bcc privacy and per-recipient status for free. We keep our own Message-ID on the stored Email even though Cloudflare may replace it on the wire, and instead map the provider's id into the threading table, because JMAP Emails are immutable and rewriting the Sent copy would change the client's Email id under it. A delayed job also gives an undo window at no extra cost.

## Consequences

- The send limit is 5 MiB less 16 KiB for the headers Cloudflare adds (`MAX_SEND_SIZE` in `packages/store/src/submission/send-limits.ts`).
- Cloudflare positions Email Sending as transactional only, which is a policy risk for a general-purpose mail server. New accounts start with an unpublished, conservative daily quota (`E_DAILY_LIMIT_EXCEEDED`).

## Platform facts

What Cloudflare does to a raw message sent through the `send_email` binding, observed on a real send on 2026-10-13:

| Item | Behaviour |
|---|---|
| `Message-ID` | Replaced on the wire by the value `send()` returns as `messageId`, in angle-bracket form on the sending domain |
| `Date` | Kept as written, even in the past |
| Non-allowlisted headers (`User-Agent`, `X-...`) | Kept; no `E_HEADER_NOT_ALLOWED` on the raw path |
| `MIME-Version`, `Content-Type` | Kept as written |
| Added | `Received` from `cloudflare-smtp.net`; two `DKIM-Signature`s, `d=<domain>; s=cf-bounce` and `d=cloudflare-smtp.net; s=cf2024-1`; `Feedback-ID: <domain>:5:5:Cloudflare` |
| Envelope sender | `bounces@cf-bounce.<domain>` |

Receivers see `dkim=pass` for the sending Domain and `spf=pass` for `cf-bounce.<domain>`, so DMARC passes under strict alignment. `send()` resolves in under a second. The dashboard Activity log shows the raw source of sent mail for about 7 days.

Email Sending must be enabled on the Cloudflare account in the dashboard (Email, Email Sending); there is no API switch, and it may need Workers Paid. Until then the sending-subdomain endpoint answers `2036 Unauthorized` and the account send endpoint `10203 email.sending.error.email.sending_disabled`; `2036` there means Email Sending is off, not a token or MX problem. OAuth tokens from the cf CLI and wrangler are refused; a scoped API token is needed, and Email Sending Write and Read is an account-scoped permission group (2026-10-13).
