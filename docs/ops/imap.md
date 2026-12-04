# IMAP and SMTP submission secrets and switches

IMAP and SMTP submission are each off until the Operator turns them on, and `connect()` takes no connection until its
preamble secret is set ([ADR 0034](../adr/0034-imap-runs-in-the-worker-holding-the-socket.md),
[ADR 0036](../adr/0036-smtp-submission-runs-in-the-worker-holding-the-socket.md)). Public clients reach it through the TLS relay
and the WebSocket bridge (`packages/worker/src/imap/bridge.ts`), as set up in [go-live.md](go-live.md); the other
caller is a Worker on a service binding. Behind Spectrum Enterprise, with `SPECTRUM_EDGE_TLS` set, Spectrum's
connections need no preamble ([spectrum.md](spectrum.md)). A binding caller dials `imap:993` for
IMAP and `submission:465` for SMTP; the bridge's first frame names the service (`"service": "submission"`, IMAP when
absent).

## Secrets

| Secret | Worker | What it does |
| --- | --- | --- |
| `IMAP_PREAMBLE_SECRET` | `cubby`, and the same value on the bridge | Authenticates the preamble line a forwarding Worker sends before any IMAP or SMTP byte, asserting the client's TLS and address; one secret serves both protocols |
| `IMAP_BRIDGE_SECRET` | the bridge only | The bearer token the relay presents on `GET /imap/bridge` |

Generate each as a long random value, never reuse `INTERNAL_MARKER` or another secret, and set it with wrangler, not
in a config file. From `packages/worker`, with the configs `bun run wrangler:config --env <env>` renders:

```sh
openssl rand -base64 48 | bunx wrangler secret put IMAP_PREAMBLE_SECRET -c environments/<env>.wrangler.jsonc
openssl rand -base64 48 | bunx wrangler secret put IMAP_BRIDGE_SECRET -c environments/<env>.bridge.wrangler.jsonc
# The bridge needs the preamble secret too, with the same value as Cubby's:
bunx wrangler secret put IMAP_PREAMBLE_SECRET -c environments/<env>.bridge.wrangler.jsonc
```

For `wrangler dev`, put placeholders in `packages/worker/.dev.vars` (not committed):

```sh
IMAP_PREAMBLE_SECRET=<a random value>
IMAP_BRIDGE_SECRET=<another random value>
```

Rotate one by setting the new value on every Worker that holds it; connections open under the old value keep running
until they end, and new ones need the new value.

## Turning IMAP on and off

```sh
cubby settings patch --data '{"imap.enabled":true}'    # false, or null, turns it off
```

Each isolate reads the setting at most every 60 s. Turning it off refuses new connections and ends live sessions with
`* BYE [UNAVAILABLE] IMAP is not enabled` at their next command, or within the minute for a session in IDLE.

## The mail host and discovery

```sh
cubby settings patch --data '{"mail.host":"imap.example.com"}'   # null: advertise nothing
```

`mail.host` is the public host clients are sent to for IMAP on 993 and SMTP on 465. It has no default: the switches
above also gate the bridge, so until it is set nothing tells clients about IMAP or SMTP. Once it is set, autoconfig
(`https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml`) lists IMAP while `imap.enabled` and SMTP while
`smtp.enabled`; `cubby domain add <domain> --apply` publishes the `_imaps._tcp` and `_submissions._tcp` SRV
records for the switches that are on, and on a ready Domain adds the ones it lacks; `doctor` warns about any
missing. `cubby address mobileconfig <address> --out <file>` writes an unsigned Apple profile once both switches
are on; Apple Mail, on macOS as on iOS, reads neither autoconfig nor the SRV records, so the profile is its only setup
without typed hosts. The go-live runbook is [go-live.md](go-live.md); the decision,
[ADR 0045](../adr/0045-mail-client-discovery-follows-the-switches.md).

While `mail.host` is set, and `SPECTRUM_EDGE_TLS` is not, the alert job probes it on each port whose switch is on
and raises `mailHostUnreachable` after two failed probes in a row (go-live.md, Verify). It sees a down relay or a bad
certificate; one under 21 days from expiry, as the relay reports it, raises `certExpiringSoon`.

## Connections per User

```sh
cubby settings patch --data '{"imap.maxConnections":24}'   # the default; null restores it
```

Each IMAP session holds one watch on its User's Push hub. Past `imap.maxConnections` the hub closes the oldest, whose
session ends with `* BYE [LIMIT]`. JMAP push connections have their own `push.maxConnections`; neither evicts the
other.

## The local mail bridge for desktop clients and ImapTest

`wrangler dev` takes no TCP connection itself, so real clients reach it through the local mail bridge of
`packages/conformance/src/mail-bridge.ts`. `bun run conformance --serve` starts a fresh, seeded `wrangler dev` with
IMAP and SMTP on and the bridge on 127.0.0.1:1993 (IMAP) and 127.0.0.1:1465 (submission), both implicit TLS behind
the run's throwaway CA, and prints the CA's path, the test Users and their app passwords (packages/conformance
README, "The smtp suite"). The IMAP checklists (`docs/checklists/imap-*.md`) run against it, and the ImapTest suite
(`bun run conformance --suite imaptest`) starts the same setup itself; [docs/imap-conformance.md](../imap-conformance.md)
has its results.

## Turning SMTP submission on and off

```sh
cubby settings patch --data '{"smtp.enabled":true}'    # false, or null, turns it off
```

Each isolate reads the setting at most every 60 s. Turning it off answers new connections `421 4.3.2` and ends live
sessions with `421 4.3.2` at their next MAIL, within that minute. SMTP needs no secret beyond the preamble's; it
signs in with app passwords, as IMAP does.

### Port 587

Cubby offers submission on 465 with implicit TLS only: the relay (`packages/relay`) ends TLS before the first
byte and the Worker has no server-side TLS. A client or device that only speaks STARTTLS on 587 needs a relay that
terminates STARTTLS on 587 and forwards to Cubby through the bridge with `"secure": true` and
`"service": "submission"`. Never forward plaintext submission: an app password
would cross in clear, and the session refuses AUTH on a connection asserted not secure.
