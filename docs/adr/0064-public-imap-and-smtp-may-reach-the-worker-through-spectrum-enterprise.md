# Public IMAP and SMTP may reach the Worker through Spectrum Enterprise

Status: Accepted (decided 2026-12-03)

Decided 2026-12-03 by the owner. Amends [ADR 0058](0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md):
the relay stays the default, and Spectrum Enterprise becomes a second supported transport.

## Context

ADR 0034 and ADR 0036 designed public IMAP (993) and SMTP submission (465) on Spectrum's Worker target with TLS ended
at Cloudflare's edge. ADR 0058 moved the owner's deployments to a TLS relay on a VPS, because that design needs
Spectrum Enterprise.

An Operator who has Spectrum Enterprise could run without the VPS, but the code never served Spectrum. `connect()`
closed every connection without the relay's preamble, and the `"spectrum"` source of `MailTransport` was a placeholder
from IM7.

Cloudflare's documentation, read 2026-12-03, has not changed what ADR 0058 recorded and adds detail:

- Worker origins are in public beta. Free zones get none; Pro and Business zones without Spectrum Enterprise get one
  application on one TCP port, TLS passed through. With Spectrum Enterprise, `tls` may be `off` or `flexible`.
  `flexible` needs an Advanced or custom certificate for the name; Universal SSL is not supported
  ([Route TCP traffic to a Worker](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/),
  updated 2026-12-01).
- A Worker-origin application takes one port, no port range, and no PROXY protocol, `origin_port` or Argo Smart
  Routing ([create a Spectrum application](https://developers.cloudflare.com/api/resources/spectrum/subresources/apps/methods/create/)).
  TCP applications accept TLS 1.1 and up, a floor that cannot be raised
  ([Configuration options](https://developers.cloudflare.com/spectrum/reference/configuration-options/)).
- On a Spectrum socket `socket.opened.remoteAddress` is the client's `ip:port` and `localAddress` the edge's
  `ip:port`; on a service-binding socket `localAddress` is the address the caller dialled. `startTls()` is not
  supported on an inbound socket. No compatibility flag is needed
  ([Connect handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/), updated 2026-11-19).
- Outbound TCP sockets to Cloudflare's IP ranges are blocked
  ([TCP sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/), updated 2026-11-19).

The owner has no Spectrum Enterprise zone, so this path cannot be run live.

## Decision

- **Both transports are supported.** The relay of ADR 0058 is the default and the one tested live
  ([go-live.md](../ops/go-live.md)). Spectrum Enterprise with edge TLS is supported and documented in
  [spectrum.md](../ops/spectrum.md), unverified against a live application until an Operator runs it.
- **The deployment says which it uses.** The switch is the Worker variable `SPECTRUM_EDGE_TLS`.
  - Set to `1`, it makes `connect()` take a socket whose `localAddress` is not one of the binding addresses
    (`imap:993`, `submission:465`) as a Spectrum connection. That means IMAP on edge port 993, SMTP on 465, any other
    port closed. Such a connection is TLS and its client is the IP of `remoteAddress`.
  - Unset, nothing changes: only the preamble's callers are served.
- **The alert job does not probe `mail.host` behind Spectrum**, since the Worker cannot open a socket to Cloudflare's
  addresses. The Operator monitors 993 and 465 from outside.
- **The Pro and Business variant stays rejected**, as ADR 0058 says: one port, and TLS in the Worker.

## Why not the alternatives

- **Detect Spectrum without a variable**, by `localAddress` alone: the Worker still could not tell whether the
  application ends TLS (`flexible`) or passes it through (`off`, or a Pro zone). Treating a passed-through
  connection as TLS would let a client log in in clear text. The variable is the Operator's statement that both
  applications are `flexible`.
- **A variable naming the transport** (`relay` or `spectrum`): the relay needs no switch, and a name would suggest
  the two exclude each other. But the bridge keeps serving the harness and any binding caller beside Spectrum.
- **Keep Spectrum documented only as a design**: an Operator with Enterprise would have to change code. And the
  handler's branch is a few lines behind a variable that is off by default.

## Consequences

- TLS on a Spectrum connection is asserted by configuration, not proven per connection. An application switched to
  `tls: "off"` while the variable is set accepts clear-text logins; spectrum.md says to keep both on Flexible.
- The client's address keys the login rate limits and the audit log as the relay's does. Spectrum's format for an
  IPv6 client is not documented; the Worker reads `[ip]:port`, and an address it cannot read counts as none.
- `mailHostUnreachable` and `certExpiringSoon` are never raised behind Spectrum; Cloudflare renews the certificate.
- Unverified until run live:
  - the dashboard and API creation of two applications on one name;
  - the DNS record Spectrum creates;
  - the Advanced certificate on it;
  - whether an SRV record aimed at it is rewritten (ADR 0062);
  - the IPv6 address format;
  - how long Spectrum keeps an idle connection.
