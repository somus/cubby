# A Domain below its zone's apex is routed by one Email Routing rule per Address, and Cubby never touches records it did not create

Status: Accepted (decided 2026-10-15)

Cloudflare Email Routing has one catch-all rule per zone, with no hostname parameter. So pointing it at the Worker for `mail.example.com` also routes the apex and every other hostname of the zone to Cubby. Until 2026-10-15 a subdomain Domain did exactly that. A Domain is often a hostname inside a zone that serves other mail, so Cubby now routes it without taking the zone.

## Decision

- The routing mode follows the Domain's place in its zone and is not an Operator choice:
  - The zone apex is `catchAll`: the zone catch-all targets the Worker.
  - Any other hostname is `rules`: one rule per Address with the literal matcher `{type: "literal", field: "to", value: "<address>"}` and the action `worker`.
- Ownership: Cubby owns a rule only when all three hold:
  - Its name is exactly `cubby[<worker>]: <address>` for this Worker and that address.
  - Its one matcher is a literal `to` on the Domain's hostname.
  - Its one action is `worker` to this Worker.

  Every other rule is foreign, including one named like Cubby's for another Worker (a second deployment on the same hostname). Cubby never edits or deletes a foreign rule, the zone catch-all of a `rules` Domain, the zone's Email Routing settings, or any DNS record it did not create. An enabled foreign rule matching an Address is a conflict, reported, never overwritten.
- One idempotent sync brings a Domain's owned rules in line with its Addresses. It lists the zone's rules completely before reading the Addresses. So a sync running beside another deletes a rule only when its Address is gone, never because the rule is newer than its own read. Two syncs may both create a rule for one new Address, and the next sync deletes the duplicate. The sync runs after every Address write (an outbox row in the write's transaction), at apply, after erasure, in the daily reconcile and at `domain remove`.
- A rule follows the Address, not the Account: moving an Address changes no rule, and a disabled or suspended Account keeps its rules.
- A `rules` Domain has no catch-all, so mail for an unknown local part never reaches the Worker; a Catch-all Account on it is refused (`catchAllUnsupported`).
- The zone-wide `support_subaddress` setting is reported by the plan, never changed.

## Consequences

- The zone's rule cap bounds the Addresses of all its `rules` Domains together (`ROUTING_RULE_LIMIT` in `packages/worker/src/admin/routing-rules.ts`). Creating one past it is refused with 409 `routingRuleLimit`, and the plan warns at 180.
- Mail to a new Address bounces until its rule routes; the first sends to a new Address on staging bounced, and the bounce rate suspended the sender (2026-10-17). Wait a few minutes after creating an Address before mailing it.
- The records Cloudflare made for Email Routing and Email Sending on the Domain's own name are adopted, not conflicts. That covers the records at `cf-bounce.<name>` and `cf2024-1._domainkey.<name>` when the zone has an Email Sending subdomain of that name, which apply adopts (still a conflict when it has none). An existing SPF or DMARC record is left alone, since Cubby writes neither; the plan warns about an SPF record without Email Routing's `include:_spf.mx.cloudflare.net`. Found 2026-11-30 adding a zone apex that already had Email Routing and Email Sending, which the earlier rules refused.
- A Domain whose name has no address record gets a proxied `AAAA 100::` placeholder, commented `cubby[<worker>]: .well-known/jmap placeholder`, because a Worker route answers only proxied hostnames. An existing address record is never replaced.

## Platform facts

- 200 routing rules "per domain" and 90 characters in a literal matcher value (Cloudflare docs, read 2026-10-15). Rules belong to a zone, so Cubby counts the cap per zone, every rule on any hostname; whether Cloudflare counts per zone is unverified.
- Matchers are `all` or `literal` on `to` only; there is no wildcard or pattern matcher. A rule name may be 256 characters.
- With `support_subaddress` on, `alice+tag@` is routed by the rule for `alice@` and keeps the full recipient in `message.to`. With it off, Cloudflare refuses plus-addressed mail to a `rules` Domain with `550 5.1.1`. The setting is zone-wide (`PATCH /zones/{zone_id}/email/routing`, or the dashboard).
- A new routing rule takes one to two minutes to route; until then Cloudflare answers `550 5.1.1 Address does not exist.` (staging, 2026-10-16).
- Routing on a subdomain is enabled with `POST /zones/{zone_id}/email/routing/dns` and `{name}`; never call `DELETE /zones/{zone_id}/email/routing/dns`, which disables routing for the whole zone. The Email Routing MX and SPF records may be locked against DNS API deletes; `PATCH .../email/routing/dns` with `{name}` unlocks them.
- Error 2008 from the routing API ("Non-Cloudflare MX records exist") is undocumented; Cubby reports it as a conflict.
- The Cloudflare API allows 1,200 requests per 5 minutes per user, shared with the dashboard and every token. Going over returns 429 and blocks every call, the dashboard included, for 5 minutes (both from Cloudflare docs, read 2026-10-13). Cubby keeps one per-isolate budget under it (`packages/worker/src/admin/cloudflare-budget.ts`).
