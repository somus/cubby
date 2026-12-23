# Mail clients find IMAP and SMTP only once the Operator names a public mail host

Status: Accepted, amended by ADR 0062 (decided 2026-10-28)

Decided 2026-10-28 with the owner, as go-live preparation for public IMAP and SMTP submission on 465,
which arrive through Spectrum's Worker target, in private beta.
Superseded for the transport by [ADR 0058](0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md) (2026-11-27):
public IMAP and SMTP reach the Worker through a TLS relay on a VPS.
Amended by [ADR 0062](0062-https-services-get-no-srv-records.md) (2026-12-02): no `_jmap._tcp` SRV record, since
Cloudflare rewrites an SRV target that is proxied; JMAP clients use the `.well-known/jmap` route.

## Context

JMAP clients find Cubby through the `_jmap._tcp` SRV record and the `<domain>/.well-known/jmap` route that domain
setup creates (ADR 0017). IMAP and SMTP clients look elsewhere:

- Thunderbird, K-9 and FairEmail read `https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml`.
- Some clients read the RFC 6186 and RFC 8314 SRV records `_imaps._tcp` and `_submissions._tcp`.
- iOS needs a configuration profile or typed settings.

Whether Spectrum can serve 993 and 465 on the same hostname as the Worker's Custom Domain (`canonicalHost`) is not
known until the beta.

`imap.enabled` and `smtp.enabled` already gate the WebSocket bridge, so a bridge-only deployment such as staging has
them on while nothing listens on 993 or 465. The switches alone cannot decide what clients are told.

## Decision

- **`mail.host`**, a server setting with no default, names the public host IMAP and SMTP clients connect to. It is
  a host name, never an IP literal. Setting it is the go-live step: until then nothing advertises IMAP or SMTP.
- **Advertised only while `mail.host` is set and the service is on.**
  - Autoconfig lists IMAP while `imap.enabled` and SMTP while `smtp.enabled`, and answers 404 while `mail.host` is
    unset or neither is on.
  - Domain setup creates `_imaps._tcp` (993) and `_submissions._tcp` (465) at `mail.host` under the same conditions.
  - `cubby address mobileconfig` refuses unless `mail.host` is set and both switches are on.
  - A client that finds nothing falls back to manual setup instead of a server that refuses it.
- **Turning discovery on later**: a rerun of `cubby domain add <domain> --apply` on a ready Domain creates the
  discovery records it lacks, and again any recorded one that is gone. They are recorded in `createdRecords` like the
  others. Nothing runs on its own when a setting changes. The Domain check (and so `cubby doctor`) warns about a
  missing record and about an SRV record whose target differs from the settings.
- **Discovery records are never drift.** A recorded SRV record or route that is gone is a check warning, so deleting
  one never degrades the Domain or stops sending. The next apply drops its entry, and makes it again if the
  settings still ask for it.
- **Cubby adopts only its own.** An SRV record at a discovery name is Cubby's only when its target and port are
  exactly what Cubby would write. One with another target or port, or a discovery route bound to another Worker,
  is left alone with a plan warning. Nothing is created beside it, so apply still completes.
- **Turning a switch off, or changing `mail.host`, deletes or rewrites nothing.** The Operator deletes a stale SRV
  record in the dashboard and reruns apply. Apply makes it again at the new host if the settings still ask for it.
  Deleting records on every settings change would need a sync like the routing rules', a lot of machinery for a rare
  Operator action.
- **Autoconfig is unauthenticated** and names no address: the answer is the same for every address of a served
  Domain, so it reveals nothing about which exist. Each isolate caches the Domain names for a minute, so a flood
  costs the Directory one call a minute per isolate.
- **The Apple profile is a CLI file**, unsigned, without a password unless `--password-stdin` gives one. A served
  `.mobileconfig` would need signing to look trustworthy on a device, and a per-User one an authenticated route.

## Consequences

- Every ready Domain gets a second Worker route, `<domain>/.well-known/autoconfig/*`, at its next apply. On a
  hostname with no address record it uses the same `AAAA 100::` placeholder as the jmap route.
- An SRV record for a switch turned off keeps pointing clients at a port that refuses them until the Operator deletes
  it.
- Each plan reads the three discovery SRV names and the zone's Worker routes: four more Cloudflare calls per apply.
- Outlook's Autodiscover is not served.
