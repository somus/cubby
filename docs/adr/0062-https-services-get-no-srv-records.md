# Cubby's HTTPS services get no SRV records

Status: Accepted (decided 2026-12-02)

Decided 2026-12-02 with the owner. Amends ADR 0045 and the Discovery part of ADR 0061.

## Context

`cubby domain add --apply` published `_jmap._tcp.<domain>` (RFC 8620 §2.2) and `_carddavs._tcp.<domain>` (RFC 6764)
SRV records on port 443, both aimed at `canonicalHost`, and ADR 0061 planned `_caldavs._tcp` the same way.
`canonicalHost` is the Worker's Custom Domain: a proxied `AAAA 100::` record that only Cloudflare's edge answers for.

Cloudflare documents how it answers an SRV or MX record whose target is a proxied hostname. At query time it answers
with a generated name that resolves to the origin address
([unexpected DNS records](https://developers.cloudflare.com/dns/manage-dns-records/troubleshooting/unexpected-dns-records/)).

Measured 2026-12-02 against the zone's Cloudflare nameserver: a production Domain's `_jmap._tcp` and `_carddavs._tcp`
records answer `0 1 443 _dc-srv.<hash>.<name>.`. That name resolves only to `AAAA 100::`, so a client that follows the
SRV record reaches nothing.

A staging Domain's identical records in the same zone, aimed at its own canonical host, were not rewritten that day.
But nothing documents an exception, so the same answer is expected there.

The well-known routes do not depend on SRV. RFC 8620 §2.2 and RFC 6764 §6 have a client fall back to
`https://<domain>/.well-known/jmap` and `/.well-known/carddav`. The Domain's Worker routes serve both, and both work
in production.

## Decision

- **No SRV record for an HTTPS service.** Domain setup no longer plans or creates `_jmap._tcp` or `_carddavs._tcp`,
  and CalDAV, when its routes land, gets no `_caldavs._tcp` either. Clients find JMAP, CardDAV and CalDAV through the
  `<domain>/.well-known/jmap*`, `/.well-known/carddav*` and `/.well-known/caldav*` Worker routes, and Thunderbird's
  autoconfig through `/.well-known/autoconfig/*`, all unchanged.
- **`_imaps._tcp` and `_submissions._tcp` stay.** Their target is `mail.host`, a DNS-only record, so the rewrite of
  proxied targets does not apply.
- **A recorded entry at a retired name is dropped on the next apply**, whether or not its record is still in the
  zone. A plan reads only the current discovery names, so `discoveryIds` never holds such an entry's id. Apply drops
  every recorded SRV or route entry whose id the plan did not find (ADR 0045). The Domain check then neither warns
  about it nor asks for it, and apply never recreates it.
- **Cubby does not delete the old records.** Apply has no path that deletes a discovery record it no longer plans
  (ADR 0045: a switch turned off deletes nothing). The Operator deletes `_jmap._tcp.<domain>` and
  `_carddavs._tcp.<domain>` through the API or the dashboard, then reruns `cubby domain add <domain> --apply`.

## Consequences

- A client that reads only SRV records and never tries the well-known URI finds nothing; RFC 8620 and RFC 6764 both
  define the fallback it skips.
- A record left in the zone after the rerun is no longer Cubby's: `domain remove` does not delete it and the check
  does not look at it. Deleting both records before the rerun avoids that.
- Each plan lists two SRV names instead of four: two fewer Cloudflare calls per apply.
