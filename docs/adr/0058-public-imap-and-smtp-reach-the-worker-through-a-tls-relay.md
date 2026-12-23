# Public IMAP and SMTP reach the Worker through a TLS relay on a VPS

Status: Accepted, amended by ADR 0064 (decided 2026-11-27)

Decided 2026-11-27 by the owner, after Spectrum's Worker target reached public beta (Cloudflare changelog,
2026-11-19).
Amended by [ADR 0064](0064-public-imap-and-smtp-may-reach-the-worker-through-spectrum-enterprise.md) (2026-12-03):
the relay stays the default, and an Operator with Spectrum Enterprise may run without it.

## Context

ADR 0034 and ADR 0036 put public IMAP (993) and SMTP submission (465) on Spectrum's Worker target, with TLS ended at
Cloudflare's edge. They kept a WebSocket bridge for the dev harness and "a VPS relay".

The beta's terms, read 2026-11-27 (developers.cloudflare.com, "Route TCP traffic to a Worker" and the `connect()`
handler page):

- Free zones get no Worker-origin application. Pro and Business zones get one, on one TCP port, and Spectrum passes
  the TCP payload through without terminating TLS. `socket.startTls()` is not supported on an inbound Spectrum
  socket, so the Worker could serve TLS only with a TLS stack of its own, which ADR 0034 rejected.
- Edge TLS termination (`tls: "flexible"`) needs Spectrum Enterprise, a separate contract, and an Advanced or custom
  certificate for the hostname.
- What does work: `socket.opened.localAddress` carries the edge port and `remoteAddress` the client's address.

So two ports with TLS ended before the Worker cost Spectrum Enterprise. Staging's zone is on the Free plan.

## Decision

- **A relay on a VPS ends TLS and forwards each connection to the bridge Worker.** `packages/relay` listens on 993
  and 465 with implicit TLS. It opens one WebSocket per connection to the bridge
  (`packages/worker/src/imap/bridge.ts`), whose first frame says `secure: true`, the client's address and the service.
  The bridge reaches `connect()` over a service binding with the preamble, so the Worker's sessions, limits and
  switches are unchanged.
- **The relay holds the certificate.** It is a Let's Encrypt certificate for the mail host, renewed by a DNS-01
  challenge on the zone. The relay reads it from files and reloads it on `SIGHUP` without dropping open sessions.
- **One relay serves several deployments on one address.** The name a client sends in TLS (SNI) picks the mail
  host's certificate and bridge. So production and staging can share one VPS's address and ports 993 and 465. A
  client naming no configured host, or none, is refused, never sent to a default.
- **The mail host points at the VPS directly.** Its DNS record is not proxied, so it cannot be the Worker's Custom
  Domain. `mail.host` names it, and discovery advertises it (ADR 0045). The bridge Worker gets its own Custom Domain,
  which only the relay dials, guarded by `IMAP_BRIDGE_SECRET`.
- **The relay is the conformance harness's own bridge client**, so every local IMAP and SMTP suite runs the code
  that serves clients.

## Why not the alternatives

- **Spectrum Enterprise**: the design ADR 0034 assumed, without a box to run, at the price of a sales contract and
  an Advanced certificate. Taken up again if that price is acceptable; the bridge path stays for the harness either
  way. Supported beside the relay since 2026-12-03 for Operators who pay it
  ([ADR 0064](0064-public-imap-and-smtp-may-reach-the-worker-through-spectrum-enterprise.md)).
- **Spectrum on a Pro zone with TLS in the Worker**: one port only, and the Worker would hold the key and spend CPU
  on every handshake (ADR 0034).
- **The VPS's shared reverse proxy ending TLS**: it would change a proxy that serves unrelated apps, and the relay
  could no longer tell that TLS ended.

## Consequences

- A VPS is part of the mail path: a process to keep running, a certificate to renew, and ports 993 and 465 open.
  When it is down, IMAP and SMTP are down; JMAP, inbound mail and sending through JMAP are not.
- The Directory's alert job probes 993 and 465 on `mail.host` every 5 minutes and raises `mailHostUnreachable`
  after two failures in a row.
- The probe cannot read the certificate, so the relay reports its expiry in each connection's first frame. The alert
  job raises `certExpiringSoon` when the latest in the hour is under 21 days away.
- Each connection is one bridge Worker invocation holding a WebSocket and one `connect()` invocation behind it. The
  15-minute socket life and session renewal of ADR 0034 apply as before, and the relay does not reconnect.
- The relay trusts no proxy: it must accept clients directly, or the address it reports is the proxy's and the
  per-address login limits collapse onto it.
- The relay caps one client address at 20 open connections per listener, closing a further one before it opens a
  bridge WebSocket. It closes a client whose bridge WebSocket has not opened within 10 s. The Worker's own pre-auth
  and idle limits start only once the bridge connects.
