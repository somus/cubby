# Cubby relay

Terminates implicit TLS for IMAP and SMTP submission and forwards each connection to the bridge Worker
(`packages/worker/src/imap/bridge.ts`) as one WebSocket.

```sh
bun run --filter @cubby/relay build    # one native executable, packages/relay/dist/cubby-relay
bunx vitest run --project fast packages/relay
```

Each release also has `cubby-relay-v<version>.tar.gz`: `relay.js` (`src/main.ts` bundled with
`bun build --target=bun`), the `compose.yaml` that runs it in the stock `oven/bun` image beside certbot, and this
README. It holds the same two files `cubby relay deploy` uploads, for a host set up by hand
([docs/ops/go-live.md](../../docs/ops/go-live.md)).

Where it can run, with costs and catches: [docs/ops/relay-hosting.md](../../docs/ops/relay-hosting.md).
`cubby relay deploy` puts it on any host with SSH and Docker Compose
([packages/cli](../cli/README.md#relay-deploy)).

## Configuration

One relay serves every mail host on the same ports: the name a client sends in TLS (SNI) picks the host's
certificate and its bridge, so production and staging share one relay on one address.

| Variable | Default | |
|---|---|---|
| `ROUTES_FILE` | required | JSON naming each mail host's bridge (below). |
| `TLS_DIR` | required | certbot's `live` directory: each host's `<TLS_DIR>/<host>/fullchain.pem` and `privkey.pem`. |
| `LISTEN_HOST` | `0.0.0.0` | |
| `IMAP_PORT` | `993` | |
| `SUBMISSION_PORT` | `465` | |
| `BRIDGE_OPEN_TIMEOUT_MS` | `10000` | How long the bridge WebSocket may take to open before the client is closed. |

```json
{
  "imap.example.com": { "bridgeUrl": "https://imap-bridge.example.com", "bridgeSecret": "<IMAP_BRIDGE_SECRET>" },
  "imap.staging.example.com": { "bridgeUrl": "https://imap-bridge.staging.example.com", "bridgeSecret": "<...>" }
}
```

`bridgeUrl` is the bridge Worker's origin (the relay connects to `<bridgeUrl>/imap/bridge`) and `bridgeSecret` its
`IMAP_BRIDGE_SECRET`. The file holds the secrets, so it is the server's only copy of them (mode 600), and certbot
reads its host names to keep one certificate per host. The relay exits with status 1 when a required variable is
missing or the file names no host or a host without both fields. It listens once any host's certificate exists,
serving the hosts that have one and logging `waiting for the certificate of <host>` for each other; certbot's SIGHUP
on writing a host's first certificate adds that host. One host whose certificate never comes holds back no other.

## Contract

- The relay tells the bridge every connection is secure (`secure: true`) and names the address it accepted it
  from. Run it only where it terminates the client's TLS itself, with clients connecting to it directly; behind a
  proxy that terminates TLS or hides the client's address, the server would trust what it should not.
- A client that sends no name, or a name no route has, fails the TLS handshake and reaches no bridge; it is logged
  as `refuse <address> name <name or (none)>`. No host is a default, so a client of one deployment never reaches
  another's.
- The first frame on each bridge WebSocket is `{secure, remoteAddress, service, certExpiresAt}`, `certExpiresAt`
  being the notAfter of the certificate that connection was served (the chain's first certificate) in epoch
  milliseconds. The server records it per connection and raises `certExpiringSoon` under 21 days.
- On `SIGHUP` it re-reads every host's certificate and key, adding a host not served yet. New connections get the new certificate and report its
  expiry; open sessions keep their connection and the certificate they started with, and the listener stays. A host
  whose new files fail to load or parse keeps its old certificate, and an error is logged for it.
- One client address holds at most 20 open connections per listener, across hosts; a further one is closed at
  once, before its handshake, and logged as `refuse`.
- A bridge WebSocket that has not opened within `BRIDGE_OPEN_TIMEOUT_MS` is closed, and so is its client
  connection, logged as `bridge timeout`.
- It logs one line per connection opened (with the host it named) and closed, with the service and the client's
  address.
- `relay()` also takes one certificate and bridge for every connection, whatever name it sends or none: the local
  conformance harness (`packages/conformance/src/mail-bridge.ts`), whose clients dial an address.
