# Where to run the relay

Public IMAP (993) and SMTP submission (465) reach the Worker through the TLS relay
([ADR 0058](../adr/0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md)), and the relay needs a host
of its own. This page compares the hosts that can run it; [go-live.md](go-live.md) is the procedure once one is
chosen, and [ADR 0060](../adr/0060-the-relay-deploys-to-any-ssh-host-with-one-command.md) the reasons. Prices and
terms are as read on the providers' own pages on 2026-12-01 (sources at the end); check them again before you pay.

## What the relay needs

- Inbound TCP on 993 and 465 at a stable public IPv4, reaching the relay itself: no proxy in front that ends TLS or
  hides the client's address.
- A process that stays up. An IMAP client in IDLE holds its connection for hours, so a platform that scales to zero
  or stops idle machines does not fit.
- A few files that survive restarts: `routes.json` and `certbot.env` (secrets, mode 600) and the Let's Encrypt
  certificates.
- Outbound HTTPS to the bridge Worker and to Let's Encrypt and Cloudflare's API (certbot's DNS-01 challenge).
- Preferably a region near the Workers' Durable Objects (`weur` for a deployment placed in western Europe): every
  IMAP command travels client, relay, bridge Worker, Account.
- For `cubby relay deploy`: SSH, Docker Engine with the Compose plugin, a login in the `docker` group, and `flock`
  and `sha256sum` (util-linux and coreutils, on every mainstream Linux).

One relay serves every deployment's mail host on the same address, picked by the name clients send in TLS, so
staging and production can share one.

## The options

| Option | Monthly cost | Setup | Main catch |
| --- | --- | --- | --- |
| A VPS you already run | What it costs now | `cubby relay deploy`, or your own tooling | The ports and the box are yours to keep |
| A small EU VPS (Hetzner as the example) | About EUR 5.50 to 6.50 | Create the server, then `cubby relay deploy` | Hetzner blocks port 465 by default; whether that touches inbound 465 is unstated |
| Fly.io | About USD 4 to 5 | Not built: needs repackaging | A dedicated IPv4 is required, so it is not free |
| Oracle Cloud Always Free | 0 | Create the instance, then `cubby relay deploy` | A quiet relay meets Oracle's definition of an idle instance, which it may reclaim |

### A VPS you already run (the default)

Any Linux server with a public IPv4 that you already keep, sharing it with other apps. Nothing new to pay for.

- **Setup**: open 993 and 465 in every firewall in front of it (a host firewall such as `ufw` applies, since the
  relay uses the host's network), then run `cubby relay deploy --ssh <user@host>` as in
  [go-live.md](go-live.md), step 3. A second deployment's mail host is one more run with its route.
- **Already managed by another tool**: keep it there. A relay run as a compose app by a deployment tool from
  `packages/relay/compose.yaml`, with the files in the directory its `RELAY_DIR` names, is updated by hand
  ([go-live.md](go-live.md), step 4). Do not point `cubby relay deploy` at a host whose ports another Compose
  project holds: it would start a second one.
- **Catches**: a Fail2Ban jail that bans port probes can ban clients and you (go-live.md, "Before"); the relay is
  down whenever the box is.

### A small EU VPS (Hetzner as the example)

A dedicated small server for the relay alone, in Falkenstein, Nuremberg or Helsinki.

- **Cost**: CPX02 (1 vCPU, 1 GB, 20 GB) from EUR 5.49 a month in HEL1 and EUR 6.49 in FSN1 and NBG1, excluding VAT,
  listed as "incl. IPv4"; the IPv4 price list separately names a Primary IPv4 at EUR 0.50 a month [15][16]. On
  2026-12-01 the page showed CPX02 as "currently unavailable"; other sizes cost more.
- **Setup**: create an Ubuntu or Debian server with your SSH key and a public IPv4, install Docker Engine with the
  Compose plugin (https://docs.docker.com/engine/install/), add your login to the `docker` group, then
  `cubby relay deploy --ssh <user>@<address>` with the first route and the DNS token.
- **Catch, port 465**: Hetzner's FAQ says "we block ports 25 and 465 by default on all cloud servers", in an entry
  about sending mail, and unblocks them on request after the first paid month, case by case [17]. Whether inbound
  465 is affected is not stated. Check before relying on it: once the relay runs, from another network,
  `openssl s_client -quiet -connect <mail host>:465 -servername <mail host>` should print `220`; the command's own
  probe does the same. If it times out while 993 answers, ask Hetzner to unblock 465 or host elsewhere.
- Other EU providers fit the same way; check their mail-port policy the same way.

### Fly.io

A Machine with a dedicated IPv4 forwarding raw TCP to the relay, with TLS left to the relay.

- **Fit**: a service with no handlers "forward[s] TCP to your app as-is", which is what the relay needs, but only on a
  dedicated IPv4; the free shared IPv4 serves other ports only through Fly's own TLS handler [4]. Machines stay on
  unless `auto_stop_machines` is set [6]. EU regions include `ams`, `fra`, `cdg` and `lhr`.
- **Cost**: dedicated IPv4 USD 2 a month, shared-cpu-1x 256 MB Machine USD 2.19 a month (the US price; EU prices are
  higher and not listed), volume USD 0.15 per GB a month [5]: about USD 4 to 5. New accounts get USD 1 of credit, and
  USD 5 of usage a month once a card is added; whether the IPv4 counts against that is not stated.
- **Not built**: `cubby relay deploy` does not target Fly. A Fly deploy needs relay and certbot in one image (or
  certbot replaced by an ACME client in the relay), a volume mounted at `/etc/letsencrypt`, the bridge secrets as Fly
  secrets instead of `routes.json`, and a `fly.toml` with one `[[services]]` block of `protocol = "tcp"` and no
  handlers per port. ADR 0060 records it as a possible later target.

### Oracle Cloud Always Free

An Always Free VM in an EU home region.

- **Fit**: up to two VM.Standard.E2.1.Micro instances (1/8 OCPU, 1 GB, one public IP, up to 50 Mbps) or Ampere A1
  capacity of 2 OCPUs and 12 GB in total, with 200 GB of block storage [1]. EU regions include Frankfurt, Amsterdam,
  Paris and London [2].
- **Setup**: create the tenancy with the home region you want (Always Free compute exists only in the home region,
  and a free tenancy has one region) [1][2]; create an Ubuntu instance with your SSH key and a public IP; allow TCP
  993 and 465 in the VCN's security list and in the image's own firewall; install Docker; then
  `cubby relay deploy`. Oracle's "Deploy to Oracle Cloud" button opens a Terraform zip in Resource Manager [3], so
  the instance, the security list and a cloud-init that installs Docker could be one click; no such zip exists yet.
- **Catch, idle reclamation**: Oracle may reclaim an Always Free instance that is idle over 7 days, idle meaning the
  95th percentile of CPU under 20%, network utilization under 20%, and (A1 only) memory utilization under 20% [1].
  A relay forwarding a few mailboxes uses almost no CPU or network, so it meets all of them.
- **Mitigations, none verified**: upgrading the tenancy to Pay As You Go keeps Always Free resources free [1], but
  the pages read do not say whether reclamation then stops. Keeping utilization above the thresholds with a
  synthetic load defeats the rule's purpose and may breach Oracle's terms. Treat this option as one that can
  disappear and keep the relay's files (`routes.json`, `certbot.env`) reproducible: `cubby relay deploy` rebuilds a
  lost host in one run, certbot issuing new certificates.
- **Other catches**: A1 capacity is often short ("out of host capacity") [1]; whether a reserved public IPv4 is free
  is not stated on the pages read.

## Not options

| Host | Why not |
| --- | --- |
| Google Cloud free e2-micro | Free only in us-west1, us-central1 and us-east1 [7], so a European client's every IMAP command crosses the Atlantic twice; the external IPv4's price could not be read [8] |
| Railway | Public TCP goes through a proxy on a port Railway chooses, never 993 or 465 [9][10] |
| Render | Public traffic is HTTP to one port; private services are not public [11][12] |
| Koyeb | TCP proxy (preview) on a random port; the free instance scales to zero after an hour [13][14] |
| Cloudflare Spectrum | No Worker origin on Free zones; on Pro and Business one port, with TLS passed through to the Worker; ending TLS on both ports needs Spectrum Enterprise [18][19][20] |

## Sources (read 2026-12-01)

1. https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
2. https://docs.oracle.com/en-us/iaas/Content/General/Concepts/regions.htm
3. https://docs.oracle.com/en-us/iaas/Content/ResourceManager/Tasks/deploybutton.htm
4. https://docs.fly.io/networking/services
5. https://docs.fly.io/about/pricing
6. https://docs.fly.io/reference/configuration
7. https://docs.cloud.google.com/free/docs/free-cloud-features
8. https://cloud.google.com/vpc/network-pricing (its content could not be read)
9. https://docs.railway.com/reference/tcp-proxy
10. https://railway.com/pricing
11. https://render.com/docs/web-services.md
12. https://render.com/docs/private-services.md
13. https://www.koyeb.com/docs/run-and-scale/tcp-proxy
14. https://www.koyeb.com/docs/run-and-scale/scale-to-zero
15. https://www.hetzner.com/cloud/regular-performance/
16. https://docs.hetzner.com/general/others/ipv4-pricing/
17. https://docs.hetzner.com/cloud/servers/faq/
18. https://developers.cloudflare.com/spectrum/protocols-per-plan/
19. https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/
20. https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/
