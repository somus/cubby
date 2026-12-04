# Going live with public IMAP and SMTP through Spectrum Enterprise

**Status, 2026-12-03: unverified live.** This path follows the design of
[ADR 0034](../adr/0034-imap-runs-in-the-worker-holding-the-socket.md) and
[ADR 0036](../adr/0036-smtp-submission-runs-in-the-worker-holding-the-socket.md), and is supported by
[ADR 0064](../adr/0064-public-imap-and-smtp-may-reach-the-worker-through-spectrum-enterprise.md). The Worker's tests
cover its socket handler (`packages/worker/test/workerd/imap-session.test.ts` and `smtp-session.test.ts`, "the
connect() entry") and the skipped probe (`test/directory/jobs.test.ts`), with a service binding standing in for
Spectrum. It has not been run against a live Spectrum Enterprise application: every step marked **untested** below
rests on Cloudflare's documentation alone. The default, tested path is the TLS relay of [go-live.md](go-live.md).

Two Spectrum applications, one on 993 and one on 465, end TLS at Cloudflare's edge and hand each connection to the
Worker's `connect()` handler. The Worker serves it as IMAP or SMTP submission by the edge port and takes the client's
address from Spectrum. There is no VPS, relay, certbot or bridge Worker. Discovery, the switches and `mail.host`
work as on the relay path ([ADR 0045](../adr/0045-mail-client-discovery-follows-the-switches.md)).

## Before

1. **Spectrum Enterprise on the zone.** Edge TLS termination (`tls: "flexible"`) for a Worker origin is available
   only with Spectrum Enterprise, a contract with Cloudflare's sales team. Pro and Business zones get one
   Worker-origin application on one port with TLS passed through, which Cubby cannot serve, and Free zones get none
   ([Route TCP traffic to a Worker](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/),
   [Settings by plan](https://developers.cloudflare.com/spectrum/reference/settings-by-plan/), read 2026-12-03).
   Worker origins are in public beta.
2. **A mail host name** of its own in the zone, for example `mail.example.com`, with no existing DNS record. Use a
   name other than the Worker's Custom Domain: whether a Spectrum application can share it is not documented.
3. **An API token** with Zone Settings Write on the zone and Workers Scripts Read on the account, if the applications
   are made through the API.
4. `cubby doctor --env <env>` is healthy, and `cubby settings get` shows no `mail.host`.

## Steps

1. **Tell the Worker.** Add the variable to the overlay's `vars`, in `packages/worker/environments/<env>.jsonc`,
   and deploy:

   ```jsonc
   "vars": { "SPECTRUM_EDGE_TLS": "1" },   // beside the overlay's other vars
   ```

   ```sh
   bun run deploy --env <env>
   ```

   With it, `connect()` serves a connection from Spectrum on 993 as IMAP and on 465 as SMTP, as TLS, and the
   Directory's alert job stops probing `mail.host` (see "Operating it"). Service-binding callers still need the
   preamble. The handler needs no compatibility flag and no Wrangler `connect` entry, which is for local
   development only ([Connect handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/)).
   Without the variable, connections from Spectrum are closed unanswered.
2. **Order an edge certificate** covering the mail host: SSL/TLS > Edge Certificates > Order Advanced Certificate,
   or upload a custom one (**untested**). Universal SSL does not cover a Spectrum application with `flexible`. Wait
   until it is Active.
3. **Find the Worker's tag** (32 hex characters, not its name):

   ```sh
   curl -s -H "Authorization: Bearer $TOKEN" \
     "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts" |
     jq -r '.result[] | select(.id == "<overlay name>") | .tag'
   ```

4. **Create the two applications** (**untested**). In the dashboard: Spectrum > Create an application, type TCP,
   origin Worker, the Worker above, Edge TLS Termination Flexible, edge port 993; then the same for 465. Through the
   API, once per port:

   ```sh
   curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/spectrum/apps" \
     --data '{"dns":{"type":"CNAME","name":"mail.example.com"},"protocol":"tcp/993",
              "traffic_type":"worker","origin_worker_id":"<tag>","tls":"flexible"}'
   ```

   Leave out `origin_direct`, `origin_dns`, `origin_port`, `proxy_protocol` and `argo_smart_routing`: a Worker origin
   refuses them ([create a Spectrum
   application](https://developers.cloudflare.com/api/resources/spectrum/subresources/apps/methods/create/)).
   Spectrum creates the DNS record for the name; Cubby does not (ADR 0017). Both applications use the same name.
5. **Turn the services on.** Clients are not told about them yet:

   ```sh
   cubby settings patch --data '{"imap.enabled":true,"smtp.enabled":true}'
   ```

   Run the IMAP and SMTP checks of "Verify" against the mail host by hand before going on.
6. **Set the mail host**, the go-live step: `cubby settings patch --data '{"mail.host":"mail.example.com"}'`.
7. **Publish the SRV records** with `cubby domain add <domain> --apply` for every Domain, as in go-live.md step 7,
   then check them (**untested**): Cloudflare answers an SRV record aimed at a proxied name with a generated `dc-`
   name ([ADR 0062](../adr/0062-https-services-get-no-srv-records.md)), and whether a Spectrum name counts is not
   documented. If `dig +short SRV _imaps._tcp.<domain>` does not answer `0 1 993 mail.example.com.`, delete both SRV
   records; autoconfig, the Apple profile and typed hosts do not use them.

## Verify

```sh
dig +short mail.example.com                       # Cloudflare addresses (untested: A and AAAA, not a CNAME)

# IMAP greeting and login with an app password (typed, not in the shell history); the certificate is the edge's.
openssl s_client -quiet -connect mail.example.com:993 -servername mail.example.com
#   expect: * OK [CAPABILITY IMAP4rev1 IMAP4rev2 ... AUTH=PLAIN] cubby IMAP ready
#   send:   a LOGIN user@example.com <app password>   -> a OK
#   send:   b LOGOUT

openssl s_client -quiet -connect mail.example.com:465 -servername mail.example.com
#   expect: 220 <mail.host, or the canonical host before step 6> ESMTP
#   send:   EHLO client.example   -> 250-AUTH PLAIN LOGIN ...
#   send:   QUIT
```

A greeting without `AUTH=PLAIN`, or an EHLO without `AUTH`, means the Worker does not take the connection as TLS:
check `SPECTRUM_EDGE_TLS` in the deployed version. No greeting at all means the connection was closed: the variable
is missing, or the application's edge port is not 993 or 465.

Then `cubby doctor --env <env>`, the discovery checks of go-live.md "Verify", and the client checklists against the
public host. The IMAP and SMTP checklists in [docs/checklists](../checklists) apply unchanged: they take the mail
host as the server and do not depend on the transport.

## Operating it

- **What the Worker trusts.** On the relay path the relay asserts TLS and the client's address in a preamble signed
  with `IMAP_PREAMBLE_SECRET`. Here the client's address is Spectrum's `remoteAddress`, which keys the login rate
  limits and the audit log as the relay's did; an IPv6 client's address format is not documented (**untested**),
  and an address the Worker cannot read counts as none, so its logins fall back to the per-username limit. TLS is
  asserted by `SPECTRUM_EDGE_TLS`, not by the connection: an application set to `tls: "off"` would let a client
  log in in clear text, so keep both on Flexible. Spectrum TCP applications accept TLS 1.1 and up, a floor that
  cannot be raised
  ([Configuration options](https://developers.cloudflare.com/spectrum/reference/configuration-options/)).
- **Monitoring.** A Worker cannot open a socket to Cloudflare's addresses
  ([TCP sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)), so the alert job does not
  probe `mail.host` and `mailHostUnreachable` is never raised; `certExpiringSoon` comes only from the relay. Watch 993
  and 465 from an outside TCP monitor. Cloudflare renews the Advanced certificate.
- **Nothing to run.** No VPS, firewall, Fail2Ban, certbot, relay or bridge Worker. `IMAP_BRIDGE_SECRET` is not
  needed, and `IMAP_PREAMBLE_SECRET` only for a service-binding caller.
- **Connection life** (**untested**): each connection is one `connect()` invocation for its life, as through the
  bridge; how long Spectrum keeps an idle connection open is not documented.
- **Billing.** Spectrum is billed under the Enterprise contract; Workers usage is billed separately, one invocation
  per connection. The relay path costs a VPS plus a bridge invocation per connection instead.

## Switching back to the relay

The relay needs the mail host's DNS record to point at the VPS, unproxied, which the Spectrum applications hold.
Moving with the same name costs downtime between the two; moving to a new name does not:

1. Bring up the relay for a new mail host, for example `imap.example.com` (go-live.md steps 1 to 4).
2. Change `mail.host` and the SRV records to it (go-live.md, "Changing the mail host later").
3. Remove `SPECTRUM_EDGE_TLS` from the overlay and deploy; the alert job probes `mail.host` again within 5 minutes.
4. Once clients have moved, delete both Spectrum applications. Clients set up by hand keep the old host until
   changed.

Moving from the relay to Spectrum is the same in reverse: steps 1 to 4 above on a new name, then "Changing the mail
host later", then stop the relay.

## Rollback

As go-live.md "Rollback", with step 3 replaced: delete both Spectrum applications, which closes 993 and 465, and
remove `SPECTRUM_EDGE_TLS` from the overlay.
