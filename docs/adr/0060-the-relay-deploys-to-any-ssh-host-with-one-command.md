# The relay deploys to any SSH host with one command

Status: Accepted (decided 2026-12-01)

Decided 2026-12-01 by the owner.

## Context

The relay of ADR 0058 needs:

- inbound TCP on 993 and 465 at a stable public IPv4;
- a process that stays up for hours (IMAP IDLE; nothing may scale to zero);
- somewhere to keep its certificates and `routes.json`;
- preferably, a place near the Workers' `weur` placement.

Setting it up was steps 3 and 4 of `docs/ops/go-live.md` by hand:

1. build `relay.js`;
2. write `routes.json` and `certbot.env` with mode 600 without echoing secrets;
3. run `compose.yaml` under a deployment tool;
4. restart both containers after any change.

The owner asked for something close to one click, and whether a free host exists. The owner keeps their relay on an
existing VPS under a deployment tool. So the question is what other Operators, and a later move of the owner's own
relay, should get.

Hosts checked against those needs, from each provider's own pages, read 2026-12-01:

| Host | Fixed 993 and 465 on a stable IPv4 | Always on | Monthly cost | One click | Catches |
| --- | --- | --- | --- | --- | --- |
| Oracle Cloud Always Free [1][2] | Yes: VM with one public IP, ports opened in the VCN security list | Yes, but see catches | 0 | "Deploy to Oracle Cloud" button: a Terraform zip opened in Resource Manager [3] | Always Free instances only in the home region, chosen once (Frankfurt, Amsterdam, Paris, London exist); "out of host capacity" errors; idle instances "may be reclaimed" when, over 7 days, CPU p95, network and (A1) memory are all under 20%, which a quiet relay is; whether the policy spares Pay As You Go accounts and whether a reserved IPv4 is free are not stated on the pages read |
| Fly.io [4][5][6] | Yes, raw TCP with no handlers, but only on a dedicated IPv4 | Yes (`auto_stop_machines` defaults to off) | Dedicated IPv4 $2, shared-cpu-1x 256 MB $2.19 (US price; EU higher, not listed), volume $0.15/GB | `fly deploy` from a `fly.toml` | Not free: $1 credit without a card, $5 of usage a month with one, and whether the IPv4 counts against it is not stated; needs relay and certbot repackaged into one image with a volume |
| Google Cloud free e2-micro [7] | Yes | Yes | 0 for the VM; the external IPv4's price could not be read [8] | No | Free only in us-west1, us-central1 and us-east1: every European client's IMAP command would cross the Atlantic twice to reach `weur` |
| Railway [9][10] | No: a TCP proxy on a Railway-chosen port | Hobby and up | $5 and up | Yes | Port 993 and 465 cannot be had |
| Render [11][12] | No: public traffic is HTTP to one port; private services are not public | Yes | | Yes | No inbound TCP |
| Koyeb [13][14] | No: TCP proxy (preview) on a random port | Free instance scales to zero after an hour | | Yes | No fixed ports |
| Hetzner Cloud [15][16][17] | Yes | Yes | CPX02 from EUR 5.49 (HEL1) or 6.49 (FSN1, NBG1), priced "incl. IPv4"; primary IPv4 listed at EUR 0.50 | No | CPX02 marked "currently unavailable" on the page read; "we block ports 25 and 465 by default", in a FAQ entry about sending mail, unblocked by request after a paid month; whether inbound 465 is affected is not stated |
| Any VPS the Operator has (the owner's, today) | Yes | Yes | What it already costs | `cubby relay deploy` below | The Operator keeps the box |
| Cloudflare Spectrum [18][19][20] | Free zones: no Worker origin; Pro and Business: one Worker-origin port, TLS passed through; arbitrary TCP and edge TLS (`tls: "flexible"`) only with Spectrum Enterprise | | Enterprise contract | | Unchanged since ADR 0058; the Workers `connect()` handler is reached only through Spectrum, Tunnel exposes public TCP only through Spectrum, and Containers show only HTTP access from a Worker; the changelog's entries from 2026-11-23 to 2026-11-30 add nothing |

So the one free host that fits is Oracle's Always Free tier, and its reclamation rule targets exactly an idle relay.
Fly.io fits for about USD 4 to 5 a month. Everything else either cannot listen on 993 and 465 or costs a VPS.
[docs/ops/relay-hosting.md](../ops/relay-hosting.md) presents the options that fit, side by side, for Operators to
choose from.

## Decision

- **`cubby relay deploy --ssh <user@host>` deploys the relay to any host that runs Docker with Compose**, from a
  checkout. The command:
  1. builds `relay.js` from `packages/relay`;
  2. merges the route given by `--mail-host`, `--bridge-url` and `--bridge-secret-command` or `--bridge-secret-env`
     into the host's `routes.json`;
  3. writes `certbot.env` from `--dns-token-command` or `--dns-token-env` (required only when the host has none);
  4. uploads `compose.yaml`, an `.env` naming `RELAY_DIR`, `relay.js` and the two secret files (mode 600) into `--dir`
     (default `cubby-relay` in the login's home);
  5. runs `docker compose up -d`;
  6. waits up to 5 minutes for each mail host's certificate;
  7. probes 993 and 465 on each mail host by name with a verified TLS handshake;
  8. prints a row per host.

  It exits 1 when a certificate is missing or a probe fails.
- **Secrets are sourced as a profile's token is**, from one of:
  - a command whose trimmed stdout is the secret (a Keychain lookup), run with no input and a 30 s timeout;
  - an environment variable.

  They travel only on ssh's standard input, never in an argument, a script or the output.
- **The host's `routes.json` is the record of routes.** The command reads it over SSH and replaces only the named
  host's entry. So a second deployment's route is one more run, and the deployer need not hold the other deployment's
  secret.
- **One deploy at a time, and no half-written file.**
  - The read, merge and write of `routes.json` and the Compose start run under `flock` on a lock file in the relay
    directory. An ssh session holds the lock, and its end (normal or not) releases it. A second deploy meanwhile fails
    at once and names the lock.
  - Each deploy's temporary files carry its own name.
  - Every upload is checked on the host against the length and SHA-256 the CLI sent with the script, before it
    replaces anything. The reason: `cat` takes an ssh cut off mid-file for the end of it.
- **Idempotent.** A file whose bytes are unchanged is not replaced. Only when one changed are the containers recreated
  (`--force-recreate`). The reason is that the relay and certbot read their files when they start, and a replaced
  bind-mounted file reaches a container only when it is created again. The certificates live in the Compose volume,
  which recreation keeps.
- **The seam is the shell.** All remote work is a POSIX script run through `ssh -T <target> sh -c '<script>'`, either
  to its end or held open (the lock). So the tests replace the host with a fake and `spawn` with a fake child, and the
  host needs nothing but ssh, sh, Docker, `flock` and `sha256sum`.
- **Options, not one host.** The project documents every host that fits, with its cost and catches, and leaves the
  choice to each Operator (`docs/ops/relay-hosting.md`); the command is the common part.
- **No provider target now.** A `--fly` target or an Oracle deploy button is not built: neither is clearly free and
  viable.
  - Oracle's button would carry a Terraform zip that makes the VM, opens 993 and 465 and installs Docker via
    cloud-init. After that, this command deploys to it over SSH. The button is worth building once Operators want it
    despite the reclamation risk, or once Pay As You Go is confirmed to end it.
  - A Fly target would need relay and certbot in one image with a volume for `/etc/letsencrypt`, and the bridge
    secrets as Fly secrets instead of `routes.json`.

## Consequences

- The owner's relay stays on their VPS as a deployment tool's compose app, updated by hand (go-live.md, step 4). The
  command serves other Operators, and the owner's relay if it ever moves to a host of its own. It is not pointed at a
  host where another Compose project holds 993 and 465.
- A host for the command needs `flock` and `sha256sum` besides Docker, which every mainstream Linux has.
- Each deploy that changes a file closes every open IMAP and SMTP session, as restarting the container by hand did;
  clients reconnect. Deploy at a quiet hour.
- Firewalls stay the Operator's: the command reports a failed probe with the checks to make (DNS-only A record,
  `ufw` and provider firewall, Fail2Ban) and changes none of them.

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
