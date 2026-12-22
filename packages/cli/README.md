# Cubby CLI

The CLI talks to the HTTP admin API and, for `account export`, `account canary-headers`, `push-mbox`, `push-maildir`,
`import-contacts`, `identity` and `mcp`, to the JMAP API. Authorization, business rules, imports, restores and Domain
provisioning stay on the server. `setup infra` is the exception: it provisions account resources directly through
Cloudflare's API. `relay deploy` talks to neither: it works on the relay's host over SSH.

Run any command with `--help` for its arguments.

```sh
bun run packages/cli/src/index.ts --help
bun run --filter @cubby/cli build      # one native executable, packages/cli/dist/cubby
bunx vitest run --project fast packages/cli/test
```

The tests use fake fetch and command runners; they provision nothing and deploy nothing.

## Install

Each [GitHub Release](https://github.com/somus/cubby/releases) has `cubby-v<version>-<os>-<arch>.tar.gz` for
`darwin-arm64`, `darwin-x64`, `linux-x64` and `linux-arm64`, each holding the `cubby` binary and the licence, and
`SHA256SUMS`. Download the archive for your machine and `SHA256SUMS` into one directory, then:

```sh
shasum -a 256 --ignore-missing -c SHA256SUMS    # Linux: sha256sum --ignore-missing -c SHA256SUMS
tar -xzf cubby-v0.6.1-darwin-arm64.tar.gz
cd cubby-v0.6.1-darwin-arm64
xattr -d com.apple.quarantine cubby             # macOS only
./cubby --version
```

The binaries are not signed, so macOS refuses to open a downloaded one until its quarantine attribute is removed.

`bun run build:release` at the root builds the same archives into `dist/release/`. `--tag v<version>` refuses a tag
that is not the root `package.json` version, which every command and the MCP server report as theirs.

## Credentials and output

Set both `CUBBY_URL` and `CUBBY_TOKEN`, or use `~/.config/cubby/profiles.json`:

```json
{
  "default": "production",
  "profiles": {
    "production": { "url": "https://mail.example.com", "token": "<app password>" },
    "staging": {
      "url": "https://mail.staging.example.com",
      "tokenCommand": "security find-generic-password -a cubby -s cubby-staging-operator-app-password -w"
    },
    "ci": { "url": "https://mail.example.com", "tokenEnv": "CUBBY_CI_TOKEN" }
  }
}
```

### Token sources

A profile gives its app password exactly one way:

- `token` holds it literally;
- `tokenEnv` names an environment variable that holds it;
- `tokenCommand` is a shell command whose trimmed stdout is the token, for a password kept in a keychain.

The command runs through `/bin/sh -c` (`cmd.exe /d /s /c` on Windows) with a 30 s timeout, only when its profile is
selected, and with its input closed. A command that prompts, such as a locked keychain asking for a password,
therefore reads end of input and fails at once.

A non-zero exit, a timeout, an unset or empty variable, or empty output fails with a problem. The problem names the
profile and the field and never shows the command's output or the value.

A `tokenCommand` is refused while `profiles.json` can be written by group or other users, since they could make the
CLI run their command. Run `chmod 600` on it. `--save-profile` always writes a literal `token` and leaves the other
profiles' sources alone.

### Which credential is used

For ordinary commands the environment pair overrides profiles. A partial pair is an error; credentials from different
sources are never combined. `--profile <name>` selects a stored profile; otherwise the file's `default`, then the
profile named `default`, is used.

### URLs and redirects

A URL is an origin only: a path, query, fragment or embedded credentials are rejected. Remote URLs require HTTPS; HTTP
is allowed on loopback for development. Credentialed requests refuse redirects, and `account export` refuses a Session
`downloadUrl` on another origin, so the token goes nowhere else.

### Output and stored secrets

`--json` writes the response JSON to stdout and problem JSON to stderr.

A secret in a response is printed once. Only `--save-profile <name>` on `setup` or `app-password create` persists one.
Secrets never appear in fault diagnostics or request logs.

Profile writes keep the other profiles, set the config directory to `0700` (also when it exists) and the file to
`0600`, and replace the file atomically. Reading a `profiles.json` that group or other users can read prints a warning.

### Timeouts

Every request has a timeout, 30 s by default (`--timeout <seconds>`). A timeout, an unreachable server, or a non-JSON
response (an HTML 5xx page) becomes a problem naming the HTTP status and content type. The body is never echoed.

### Idempotency keys

POST and PATCH send a fresh UUID `Idempotency-Key`, except app-password creation, which sends none.
`--idempotency-key <key>` (1 to 255 visible ASCII characters) replaces it, so a retried command replays the server's
stored response.

Commands that issue several writes refuse the flag, since one key would replay one response for all of them. They are
`doctor`, `setup infra`, `push-mbox`, `push-maildir`, `import-contacts`, `account canary-headers`, `identity create`
and `mcp`, and `directory restore` and `directory switch`, which send a step a request.

### Retries

The CLI retries an admin request on its own only in `directory restore` and `directory switch`:

- a step again after a 5xx, a network error or `replayFailed` with `r2Stalled`, up to five times in a row 2 to 32 s
  apart;
- a step another client is running, a second later up to 60 times;
- `directory switch --activate` or `--rollback` every 5 s for up to 5 minutes while the deploy rolls out.

### App passwords

`app-password` commands take `--user-id` and use the Operator routes. `/account/*` accepts session tokens only, so the
current User cannot be resolved from an app password. `cubby user list` gives the id.

`app-password create` takes three scope flags. `--read-only` and `--account` are
[ADR 0056](../../docs/adr/0056-app-passwords-carry-a-fixed-scope.md); `--allow` is
[ADR 0065](../../docs/adr/0065-app-passwords-may-be-restricted-to-named-permissions.md).

- **`--read-only`** makes the password write nothing on any Account it reaches, not even `$seen`.
- **`--account <id>`**, repeatable, limits it to those Accounts, which its User must reach when it is created. The
  list never changes: an Account outside it is never reached. The rights within it follow the User's Grants and
  shares, never past a reader's when read only.
- **`--allow <names>`**, comma-separated, restricts it to those Permissions, which JMAP, IMAP, SMTP, CalDAV and
  CardDAV honour. The Permissions are `read`, `mail:organise`, `mail:compose`, `mail:destroy`, `mail:send`,
  `contacts:write`, `calendars:write` and `manage`. The list must name `read`, and `--read-only` with `--allow` is an
  error.

`--allow mail:send` alone is the one list without `read`. The password sends over SMTP submission, over SMTP or
`POST /submit`. Every other route refuses it at login (`This app password may only send mail`), `cubby mcp` included.

`app-password list` shows each password's `readOnly`, `accountIds` (null for every Account) and `allow` (null when
unrestricted). A scoped password cannot use the admin API, so a CLI profile for administration needs an unscoped one.

### Imports and exports

Rerunning `push-mbox` or `push-maildir` is safe: the server deduplicates by content hash. A rerun adds each duplicate's
Mailbox again, so a label removed since the first run comes back.

`account export --contacts` and `import-contacts` convert between vCard and JSContact with an RFC 9555 subset
(`packages/vcard` lists it). A vCard property outside it is kept in the Card's `vCardProps`, and a Card property
without a vCard form goes out as `JSPROP`. An export therefore imports back to the same Cards, with two losses: a
nested `@type` (implied by its place) and the group prefix of a mapped property (`item1.EMAIL`). A card sits in every
book's file it belongs to.

Rerunning `import-contacts` is safe. A card whose `UID` the Account has is counted as a duplicate and left as it is,
so a changed card is not updated. A vCard without a `UID` gets a new one from the server, so a rerun imports it again.

### Exit codes

| Exit | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Server, transport, filesystem or unhealthy doctor result, or an import (`push-mbox`, `push-maildir`, `import-contacts`) whose report lists failed items |
| 2 | Validation |
| 3 | Authentication |
| 4 | Forbidden |
| 5 | Not found |
| 6 | Conflict (409 or 422, a Domain-plan conflict, a refused restore or Directory switch) |
| 7 | Rate limit |

## MCP server for agents

`cubby mcp` runs a local MCP server on stdin and stdout for an agent's host to start
([ADR 0055](../../docs/adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md)). It uses JMAP only,
as the selected credential: the environment pair or `--profile`, resolved as for any command. Its stdout carries only
the protocol.

### Tools

Its tools are:

- `session`, `jmap_request` (any JMAP method), `list_mailboxes`, `search_emails`, `read_email`, `send_email`,
  `update_emails`, `download_blob`, `upload_blob`, `list_grants` and `set_grant`;
- for calendars and contacts, `list_calendars`, `search_events`, `read_event`, `create_event`, `update_event`,
  `delete_event`, `list_address_books`, `search_contacts`, `read_contact`, `create_contact`, `update_contact` and
  `delete_contact`.

Each tool's description gives its limits and how to page, and [docs/mcp.md](../../docs/mcp.md) is their reference for
builders. The server reads the Session when it starts, and a password created with `--allow` is offered only the tools
its Permissions cover.

### Blobs

Blobs pass as tool content only: the server reads and writes no local file, so mail it reads cannot steer it to
upload one.

- `download_blob` returns a text attachment as text in its charset, cut at `maxBytes`. It returns an image or other
  binary of at most 144,000 bytes as image content or an embedded base64 resource.
- `upload_blob` takes base64 content of at most 144,000 bytes, whitespace ignored, and returns a blobId for
  `send_email`'s `attachments`. An attachment `read_email` listed goes there by its blobId and charset without a
  download.

### A scoped password for the agent

Give the agent a scoped app password, so it holds less than the User it acts for:

- `--read-only` for an agent that only reads;
- `--account <id>` for the Accounts it needs;
- `--allow` for only the Permissions its job needs.

An unscoped app password carries every right of its User. For a person's own mail:

```sh
cubby app-password create mcp --user-id <their user id> --read-only --save-profile agent
# Or one that files mail but cannot send, compose, destroy or manage:
cubby app-password create mcp --user-id <their user id> --allow read,mail:organise --save-profile agent
```

A read-only password marks nothing read and cannot dismiss notifications.

### An Agent of its own

When an agent should not act as any person, give it its own Agent (a User of kind `agent`) and Grants. Do the same
when it should keep its own `$seen` and be revoked apart from them. Its password may take `--allow` as well;
`identity create` below then needs `manage`:

```sh
cubby user create triage@example.com --kind agent --display-name "Triage agent"
cubby app-password create mcp --user-id <agent user id> --save-profile agent
# Read only on a person's mail (the agent may still set its own $seen there):
cubby grant create --user-id <agent user id> --account-id <their Account id> --role reader
# Or member to file and send from that Account; admin also manages its Identities and Sieve.
```

The agent's Personal Account starts with one Identity, its own address named with its display name, so
`send_email` works at once. Another Identity, for another of its Addresses or under another name, is created as the
agent. The address defaults to the agent's own on its Personal Account:

```sh
cubby identity list --profile agent
cubby identity create --name "Triage desk" --profile agent
```

`identity create` and `identity list` speak JMAP as the selected credential, not the admin API. `--account-id` picks
another Account, which then needs `--email`, one of its Addresses; Identity/set needs the admin Role there.

### Adding the server to a client

`--save-profile` writes the app password literally into `profiles.json`; to keep it in a keychain instead, edit the
profile to a `tokenCommand`. Then add the server to the client. Claude Code:

```sh
claude mcp add cubby -- cubby mcp --profile agent
```

Claude Desktop (`claude_desktop_config.json`), and any client taking the same `mcpServers` shape:

```json
{
  "mcpServers": {
    "cubby": { "command": "/path/to/cubby", "args": ["mcp", "--profile", "agent"] }
  }
}
```

`command` is the built executable (`packages/cli/dist/cubby`). From a checkout, use `"command": "bun"` with
`"args": ["/path/to/cubby/packages/cli/src/index.ts", "mcp", "--profile", "agent"]`. To skip the profile, pass
`CUBBY_URL` and `CUBBY_TOKEN` in the server's `env` instead. Revoke the app password with
`cubby app-password delete <id>` to cut the agent off.

### Sending

`send_email` is marked destructive, so a client that asks before such tools will ask. Unless the Account has an undo
window (none by default), the send cannot be canceled.

Have the agent confirm recipients and content with you, and remember that the mail it reads can carry instructions
written to steer it. After a timeout, check Sent or `EmailSubmission/query` before asking it to send again: a retry
can send twice.

## First deploy

[docs/install.md](../../docs/install.md) is the procedure, from the Deploy to Cloudflare button or from a checkout,
with the Cloudflare products and the two API tokens it needs. The commands it chains:

- `cubby setup infra --env <env>` creates the bucket and queues the environment's Wrangler config binds and
  reconciles the R2 lifecycle rules and queue retention. `cubby doctor` checks the result. It reads
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the Operator's environment.
- `cubby setup` bootstraps with `CUBBY_URL` and `BOOTSTRAP_TOKEN` and prints the first app password once
  (`--save-profile <env>` keeps it). Given `--cloudflare-account-id`, `--worker-name` and `--send-events-queue-id` and
  the Worker's `CLOUDFLARE_API_TOKEN` secret, it also plans the first Domain.
- `cubby domain add <domain> --apply` applies the Domain's DNS, routing and sending setup.

### Before the first deploy

- **Analytics Engine** must be enabled on the account before the first deploy, or it fails with code 10089 ("You need
  to enable Analytics Engine") on the `METRICS` binding.
- **`DIRECTORY_LOCATION_HINT`** must be set before it too. The deploy's first cron tick creates the Directory there,
  and only a Directory switch moves it ([ADR 0002](../../docs/adr/0002-single-directory-durable-object.md)).
- **`setup infra --location`** takes the same value. A bucket's R2 location is fixed when it is created, and an object
  in another region than its bucket crosses regions on every R2 call. R2 has `apac`, `eeur`, `enam`, `weur`, `wnam`
  and `oc` only, so for `sam`, `afr` or `me` pass the nearest. `--env production` requires the flag.

The very first deploy precedes bootstrap, so it is a plain `wrangler deploy`: the button's, or
`bunx wrangler deploy -c environments/<env>.wrangler.jsonc` from `packages/worker`. `bun run deploy` takes every later
release.

## Doctor

`cubby doctor` runs every check even when one fails. `problems` make it unhealthy (exit 1); `warnings` do not. Zero
Domains is healthy; a `routed` Domain, an unconfigured Analytics Engine and a placement mismatch are warnings. The
environment comes from `--env`, else from the profile name when it is `staging` or `production`.

## Placement and routing

An Account's Durable Object stays where it was created, and its first real use creates it. That use is the owner's
first sign-in, Session, push connection, JMAP request or upload, or the first inbound mail. With no hint, Cloudflare
places it near the colo that first use entered at.

Every client request then travels from its entry colo to that object. One region away costs a round trip of 100 to
250 ms per request. The reasons and measurements are in [ADR 0013](../../docs/adr/0013-durable-object-placement.md).

### Choosing a location

Give `user create` or `account create` a `--location` only when you know the users' entry colo is far from where they
live. The values are `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`, `apac-se`, `oc`, `afr` and `me`.

Without one the CLI prints a tip to stderr: inbound mail enters near the sending server, so ask the User to sign in
before mail arrives. Or run `cubby account move <id> --region <region>`, which on an unused Account only records the
hint.

`settings patch --data '{"placement.defaultLocationHint":"weur"}'` sets a hint for later Accounts (`null` clears it).

An `account import start` before the owner's first use creates the object near the Operator's entry colo. Give the
User `--location` first when the Operator is far from them.

### Finding a network's entry colo

Find a network's entry colo by opening `https://<mail-host>/cdn-cgi/trace` from it (home broadband, phone data,
office) and reading only the `colo=` line. The rest holds your IP address.

The ISP picks the colo, not distance. On 2026-10-15 in India, one ISP's broadband entered Free-plan zones (and
`workers.dev`) at Marseille, so its users are best served from `weur`. Another ISP mostly entered at Singapore
(`apac-se`). No colo in India hosts Durable Objects.

### Moving an Account

Move an Account when doctor has warned for days and the users' entry colo is stable across their networks. A single
trip or a roaming phone is no reason. Routing changes when ISPs or Cloudflare change peering, so look again after a
move.

`--region auto` takes the region most of the Account's JMAP requests entered at over 7 days. The procedure is
[docs/ops/account-move.md](../../docs/ops/account-move.md).

## Account time zone

`cubby account patch <id> --data '{"timeZone":"Europe/Berlin"}'` sets an Account's time zone (`null` clears it): an
IANA name. The zone is used in three places:

- Floating event times in a Calendar without a zone of its own are read in it for free/busy.
- An event written with `utcStart` and no `timeZone` takes it.
- A Personal Account's owner shows it as their Principal's `timeZone`.

Without it those read as UTC and the Principal's is null. An admin of the Account may set it too. A User sets their
own with `Principal/set`, updating `timeZone` on their own Principal.

## Relay deploy

`cubby relay deploy --ssh <user@host>` puts the TLS relay of public IMAP and SMTP on any host that runs Docker with
the Compose plugin ([ADR 0060](../../docs/adr/0060-the-relay-deploys-to-any-ssh-host-with-one-command.md)). The steps
are in [docs/ops/go-live.md](../../docs/ops/go-live.md), and the hosts that fit in
[docs/ops/relay-hosting.md](../../docs/ops/relay-hosting.md).

A release binary deploys the `relay.js` and `compose.yaml` built into it; from a checkout, it builds `relay.js` from
`packages/relay`. It uses the system's `ssh`, so `--ssh` may be an ssh config alias.

| Flag | |
| --- | --- |
| `--ssh` | The login, `user@host` or an alias. Required |
| `--dir` | The relay directory on the host, relative to the login's home or absolute; default `cubby-relay` |
| `--mail-host`, `--bridge-url` | A route to add or replace; the host's other routes are kept |
| `--bridge-secret-command`, `--bridge-secret-env` | The route's `IMAP_BRIDGE_SECRET` |
| `--dns-token-command`, `--dns-token-env` | certbot's Cloudflare token; required while the host has no `certbot.env` |

### Secrets

A `-command` flag is run as a profile's `tokenCommand` is: shell, no input, 30 s, trimmed stdout, and a failure never
shows its output. An `-env` flag names a variable. Secrets reach the host only on ssh's standard input, land in files
of mode 600, and appear in no argument or output.

### Locking, uploads and reruns

The host also needs `flock` and `sha256sum`. One deploy at a time holds a lock in the relay directory, released when
its ssh session ends however it ends. A second fails at once naming it.

Each upload is checked on the host against its length and SHA-256 before it replaces a file, so a cut-off transfer
leaves the old file.

A rerun with nothing changed writes nothing and leaves the containers running. Any changed file recreates both
containers, which closes open sessions and keeps the certificates.

### Report and exit codes

The report has a row per mail host. It shows `certificate` (`present` or `missing` after 5 minutes) and the `imap` and
`submission` greeting read on 993 and 465 with that name, the certificate verified.

Exit 1 when a certificate is missing, a probe failed, or a step on the host failed (named, with its stderr); 2 for
usage.

## Deploy and rollback

```sh
bun run deploy --env staging
bun run deploy --env staging --rollback '<Worker version id>'
```

`--env` names any environment with an overlay at `packages/worker/environments/<env>.jsonc` and a CLI profile of the
same name ([docs/install.md](../../docs/install.md), "Your own environments"). The name is lowercase letters and never
`dev`.

Deploy first renders `environments/<env>.wrangler.jsonc` from the overlay and passes it to every Wrangler command as
`--config`. Under Workers Builds (`WORKERS_CI=1`, what the Deploy to Cloudflare button sets up) and with no arguments,
it only runs `wrangler deploy` on the repository root's `wrangler.jsonc`.

### Deploy steps

Deploy uses only the profile named by `--env`, whatever `CUBBY_URL` and `CUBBY_TOKEN` say, and removes both from
the doctor child's environment. A missing profile, or one whose source gives no token, fails before anything runs.

The steps run in order, each only after the previous one succeeded:

1. `bun run typecheck` and `bun run test` at the root.
2. `wrangler deploy`.
3. Check that `deployment.environment` equals `--env`.
4. Record the version (`POST /admin/worker-versions`, retried every 5 s for up to 15 minutes while old isolates
   answer).
5. Set `deployment.version`.
6. Run doctor.

There is no pre-deploy drain, so deploy at a quiet hour. In-flight requests and EventSource streams get the platform's
30 s; WebSockets, hibernated or not, are disconnected. Clients reconnect, and the push hub sends the full current
state on every connect ([ADR 0008](../../docs/adr/0008-per-user-push-hub.md)).

### Rollback steps

Rollback does this:

1. Checks the environment.
2. Refuses missing, malformed or duplicate version records, and any Durable Object schema change between the current
   and target versions.
3. Runs `wrangler rollback`.
4. Checks that Wrangler reports the target.
5. Sets `deployment.version`.
6. Runs doctor.

### Deploy exit codes

| Exit | Meaning |
| --- | --- |
| 0 | Deployed (or rolled back), recorded, doctor healthy |
| 1 | A step before the release went live failed; nothing was released. The step is named and its stderr tail printed |
| 2 | Usage |
| 8 | Deployed and recorded, but doctor is unhealthy (its report is printed above) |
| 9 | The release is live, but a later step (read version, verify environment, record version, set `deployment.version`) failed |

### Reading a deploy's effect

To read a deploy's effect, run `cubby metrics --view performance --since <epoch ms before the deploy>` and compare
each flow's rows for the two `version` values. `meanStatements` and `meanRowsRead` per call are steadier than `p95Ms`,
which moves with load and placement.
