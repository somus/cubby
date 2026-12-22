# Going live with public IMAP (993) and SMTP submission (465)

IMAP on 993 and SMTP submission on 465, both implicit TLS, reach the Worker's `connect()` by one of two transports
([ADR 0064](../adr/0064-public-imap-and-smtp-may-reach-the-worker-through-spectrum-enterprise.md)):

- **A TLS relay on a VPS**, the default and the one this runbook covers. The relay ends TLS and forwards each
  connection to the bridge Worker, which hands it to `connect()` with the preamble
  ([ADR 0058](../adr/0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md)).
- **Cloudflare Spectrum Enterprise**, with TLS ended at Cloudflare's edge and no host to run:
  [spectrum.md](spectrum.md). It needs a Spectrum Enterprise contract and has not been run live.

Clients dial the mail host either way; nothing else about the sessions changes.

Discovery (autoconfig, the `_imaps._tcp` and `_submissions._tcp` SRV records, the Apple profile) is built. It stays
silent until `mail.host` is set, and then advertises each service whose switch, `imap.enabled` or `smtp.enabled`, is
on ([ADR 0045](../adr/0045-mail-client-discovery-follows-the-switches.md)). The switches alone advertise nothing,
since they also gate the bridge. Setting `mail.host` is the go-live step.

This procedure was first run on a test deployment on 2026-11-27 and on a production deployment on 2026-11-30, both
behind one relay on a VPS the Operator already ran ([test-deployment.md](test-deployment.md)).

## Before

1. **The VPS**: a public IPv4, Docker with Compose, and inbound TCP 993 and 465 allowed by every firewall in front of
   it. See [relay-hosting.md](relay-hosting.md) for a comparison of where it can run, with costs and catches.

   The relay uses the host's network so it sees each client's address. A host firewall such as `ufw` therefore applies
   to its ports, unlike Docker-published ports: `sudo ufw allow 993/tcp; sudo ufw allow 465/tcp`.

   A Fail2Ban jail that bans addresses probing closed ports bans anyone who tries 993 or 465 before they are open, the
   Operator included. Check before probing; `fail2ban-client set <jail> unbanip <address>` lifts a ban.

   Such a jail also bans a client that tries 25, 143 or 587 before 993 or 465, as auto-detection does. Counting any
   blocked packet, it also bans a client's own device for UDP to a closed port (NAT traversal) or a TCP leftover of a
   finished connection.

   Have it count only a bare SYN to a port other than those three, with the lines below in its filter, then
   `fail2ban-client reload <jail>`. The filter is, for example, `/etc/fail2ban/filter.d/ufw-probes.conf`. The lines
   were added 2026-11-28 after a client was banned for UDP to a closed port.

   ```ini
   ignoreregex = \[UFW BLOCK\] .*PROTO=TCP .*DPT=(?:25|143|587)\b
                 \[UFW BLOCK\] .*PROTO=(?!TCP )
                 \[UFW BLOCK\] .*PROTO=TCP .*RES=0x[0-9a-fA-F]+ (?!SYN URGP)
   ```
2. **The secrets**, generated, never printed, and kept in the Operator's secret store: `IMAP_PREAMBLE_SECRET` on the
   Worker and the bridge, `IMAP_BRIDGE_SECRET` on the bridge ([imap.md](imap.md), "Secrets").
3. `cubby doctor --env <env>` is healthy, and `cubby settings get` shows no `mail.host`.

## Steps

1. **Deploy the bridge Worker** with its own Custom Domain, which only the relay dials (the overlay's `bridge` routes,
   rendered into `environments/<env>.bridge.wrangler.jsonc`), then set its secrets:

   ```sh
   bun run wrangler:config --env <env>
   cd packages/worker
   bunx wrangler deploy -c environments/<env>.bridge.wrangler.jsonc
   curl -s -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer x' https://<bridge host>/imap/bridge   # 401
   ```

   The Custom Domain's certificate takes a minute or two; until then TLS to it fails.
2. **Pick the mail host**: a host name of its own in the zone, for example `imap.example.com`. It cannot be the
   Worker's Custom Domain, since its record is not proxied. Create an A record to the VPS with the proxy off
   (DNS only); Cubby does not create it (ADR 0017).
3. **Deploy the relay** with `cubby relay deploy`, from a checkout
   ([ADR 0060](../adr/0060-the-relay-deploys-to-any-ssh-host-with-one-command.md)). One relay serves every
   deployment's mail host on the same ports, chosen by the name clients send in TLS, so production
   (`imap.example.com`) and a test deployment (`imap.staging.example.com`) can share it. The first run also needs the
   Cloudflare API token for certbot's DNS-01 challenges, with Zone DNS Edit on the mail hosts' zone only:

   ```sh
   bun run packages/cli/src/index.ts relay deploy --ssh <user>@<vps> \
     --mail-host imap.example.com --bridge-url https://<bridge host> \
     --bridge-secret-command '<command that prints IMAP_BRIDGE_SECRET>' \
     --dns-token-command '<command that prints the DNS token>'
   ```

   The command:

   - builds `relay.js`;
   - adds the route to the host's `routes.json`, keeping the others;
   - writes `certbot.env`, `compose.yaml` and an `.env` naming the directory into `~/cubby-relay` (`--dir`), the
     secret files mode 600 and never echoed;
   - runs `docker compose up -d`;
   - waits for each mail host's certificate (certbot takes about a minute each);
   - probes 993 and 465 on each mail host by name.

   Its report has one row per mail host. Any `missing` certificate or `failed` probe exits 1 with the checks to make.
   A host without Docker and the Compose plugin, or a login outside the `docker` group, is named and left untouched.
4. **To add another deployment's mail host or update the relay**, run the command again with that host's route, or
   with none to ship a new `relay.js`. `certbot.env` is kept unless a DNS token flag is given.

   The command recreates the containers only when a file changed. That closes open IMAP and SMTP sessions, so run it
   at a quiet hour. The certificates are kept in the Compose volume. certbot retries every 12 hours and signals the
   relay to reload a renewed certificate.

   A relay already run by another tool, such as a deployment tool's compose app, stays with that tool. The command
   would start a second Compose project on the same ports. Update such a relay by hand:

   1. Copy the new files into its directory (`routes.json` and `certbot.env` mode 600).
   2. Restart the relay container.
   3. Restart certbot's. It shares the relay's process namespace and reads the hosts when it starts.

   A redeploy with an unchanged compose file keeps the running containers, and they keep the old files.
5. **Turn the services on**, if the bridge has not already (each isolate reads the settings within 60 s). Clients
   are not told about them yet:

   ```sh
   cubby settings patch --data '{"imap.enabled":true,"smtp.enabled":true}'
   ```

   Run the IMAP and SMTP checks of "Verify" below against the mail host by hand before going on.

6. **Set the mail host.** This is the go-live step: within a minute autoconfig answers for every Domain.

   ```sh
   cubby settings patch --data '{"mail.host":"imap.example.com"}'
   ```

7. **Publish the SRV records** for every Domain. A rerun of `domain add` on a ready Domain creates only what it
   lacks:

   - `_imaps._tcp.<domain>` (`0 1 993 <mail host>`) while IMAP is on;
   - `_submissions._tcp.<domain>` (`0 1 465 <mail host>`) while SMTP is on;
   - the `<domain>/.well-known/autoconfig/*` Worker route, if the Domain was set up before it existed.

   An SRV record already at one of those names with another target or port is left alone. So is an autoconfig route
   bound to another Worker. Nothing is created beside it, and the plan's warnings name it. Resolve it by hand and
   rerun.

   ```sh
   cubby domain add <domain> --apply
   cubby doctor --env <env>      # no "is not published" warning for any Domain
   ```

## Verify

```sh
# IMAP greeting, then a login with an app password (type it, do not put it in the shell history).
openssl s_client -quiet -connect imap.example.com:993 -servername imap.example.com
#   expect: * OK [CAPABILITY IMAP4rev1 IMAP4rev2 ...] cubby IMAP ready
#   send:   a LOGIN user@example.com <app password>   -> a OK
#   send:   b LOGOUT

# SMTP submission greeting and EHLO.
openssl s_client -quiet -connect imap.example.com:465 -servername imap.example.com
#   expect: 220 ... ESMTP
#   send:   EHLO client.example   -> 250-AUTH PLAIN LOGIN ...
#   send:   QUIT

# Discovery.
dig +short SRV _imaps._tcp.example.com            # 0 1 993 imap.example.com.
dig +short SRV _submissions._tcp.example.com      # 0 1 465 imap.example.com.
curl -s 'https://example.com/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=user@example.com'
#   expect: incomingServer imap 993 SSL and outgoingServer smtp 465 SSL at imap.example.com
```

### Client checklists

Then the client checklists against the public host: [Thunderbird](../checklists/imap-thunderbird.md) and
[its SMTP](../checklists/smtp-thunderbird.md), [Apple Mail](../checklists/imap-apple-mail.md) and
[its SMTP](../checklists/smtp-apple-mail.md), [iOS Mail](../checklists/imap-ios-mail.md) and
[Android](../checklists/imap-android.md).

Apple Mail on a Mac, iPhone or iPad finds nothing by itself. Its automatic setup asks only Apple's own lookup, never
autoconfig, the SRV records or a guessed host (measured 2026-11-28, macOS 27.2, Mail 16.0). Its User therefore either
types `mail.host` for both servers or installs the profile that `cubby address mobileconfig <address> --out <file>`
writes.

The profile is unsigned. AirDrop or mail it to the device, or on a Mac add it in System Settings > General > Device
Management. The device shows it as "Not Signed" and asks for the app password while installing it, unless
`--password-stdin` embedded one.

### Monitoring

Watch for a day: `cubby doctor`, the IMAP and SMTP session metrics, and Workers Logs for `connect()` errors.

From now on the Directory's 5-minute alert job probes `mail.host` on 993 (while `imap.enabled`) and 465 (while
`smtp.enabled`) over TLS and expects `* OK` and `220`. A port that fails two probes in a row raises
`mailHostUnreachable:<port>:<reason>` on the webhook, in Operator mail and in `doctor`. Workers Logs carry each
failure's error as `mailHostProbeFailed`. The probe catches a down relay and an expired or invalid certificate.

The warning before expiry comes from the relay. Each connection, the probe's among them, reports its certificate's
expiry. `certExpiringSoon` is raised while the latest in the hour is under 21 days away. That alert means certbot's
renewal or the relay's reload has failed, since certbot renews at 30 days.

## Rollback

1. Stop advertising: `cubby settings patch --data '{"mail.host":null}'`. Within a minute autoconfig answers 404,
   and `address mobileconfig` refuses.
2. To stop the services as well, turn them off:
   `cubby settings patch --data '{"imap.enabled":false,"smtp.enabled":false}'`. Within a minute new IMAP
   connections are refused and live sessions end with `BYE [UNAVAILABLE]`; SMTP answers `421 4.3.2`
   ([imap.md](imap.md)). This stops the bridge too.
3. Stop the relay (`docker compose down` in its directory on the VPS), which closes 993 and 465.
4. Delete the `_imaps._tcp.<domain>` and `_submissions._tcp.<domain>` SRV records in the dashboard, then run
   `cubby domain add <domain> --apply`, which drops their entries since `mail.host` is unset. Until then the Domain
   check warns that they are missing; it never degrades the Domain or stops sending for a discovery record.

## Changing the mail host later

1. Set the new `mail.host`.
2. For each Domain, delete its `_imaps._tcp` and `_submissions._tcp` records in the dashboard, then rerun
   `cubby domain add <domain> --apply`, which makes them again at the new host.

Editing a record's target in place also works and keeps its entry. The plan then reports it as not Cubby's, since its
target no longer matches what Cubby wrote.

`domain add --apply` never rewrites a record itself. The Domain check warns while a target differs from the setting.
Clients set up by hand, and Apple profiles, keep the old host until they are changed or the profile is reinstalled.
