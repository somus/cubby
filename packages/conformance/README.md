# @cubby/conformance

The harness runs JMAP conformance against `wrangler dev`. For jmapio, fastmail, smtp, cubby-mcp, imaptest and caldav it
also runs against a deployed test Worker (see "The staging target").

Six suites run, each once with Basic and once with Bearer authentication, and every outcome is compared with the suite's
checked-in table:

| Suite | What it is | Table |
| --- | --- | --- |
| [jmapio/jmap-test-suite](https://github.com/jmapio/jmap-test-suite) | Node; the Tier 3 gate | `expected/jmapio.json` |
| [fastmail/JMAP-TestSuite](https://github.com/fastmail/JMAP-TestSuite) | Perl; the breadth pass, through our adapter `perl/lib/Cubby/Adapter.pm` | `expected/fastmail.json` |
| [stalwartlabs/jmap-client](https://github.com/stalwartlabs/jmap-client) | Rust client library, driven by our crate `interop/jmap-client/`; the only run covering RFC 8887 WebSocket | `expected/jmap-client.json` |
| [aerc](https://git.sr.ht/~rjarry/aerc), [meli](https://github.com/meli/meli) | Terminal clients on a pseudo-terminal | `expected/aerc.json`, `expected/meli.json` |
| [Bulwark Webmail](https://github.com/bulwarkmail/webmail) | Browser client: the Lite release from its own HTTPS origin in Playwright's headless Chromium | `expected/bulwark.json` |

### Other suites

- **smtp.** A seventh suite, `smtp`, checks SMTP submission. It runs our transcripts,
  [swaks](https://www.jetmore.org/john/code/swaks/) and Python's smtplib against `wrangler dev` through the local mail
  bridge. It runs locally and under `basic` only (see "The smtp suite"). Its table is `expected/smtp.json`.
- **cubby-mcp.** An eighth, `cubby-mcp`, runs Cubby's own CLI as a process: `cubby mcp` driven over stdio by the MCP
  SDK's client, and a few plain commands. It runs under `bearer` only (see "The cubby-mcp suite"). Its table is
  `expected/cubby-mcp.json`.
- **imaptest.** IMAP has one suite, run only when named: [Dovecot ImapTest](https://github.com/dovecot/imaptest)'s
  scripted tests and a short stress run (`--suite imaptest`, table `expected/imaptest.json`). It runs once as advertised
  (`rev1`) and once with IMAP4rev2 advertised (`rev2`). It goes through the local mail bridge or, on staging, the public
  mail host (see "ImapTest"). [docs/imap-conformance.md](../../docs/imap-conformance.md) is its record.
- **caldav.** CalDAV has one suite, also run only when named: python-caldav's
  [caldav-server-tester](https://github.com/python-caldav/caldav-server-tester) (`--suite caldav`, table
  `expected/caldav.json`). It runs under `basic` only (see "caldav-server-tester").
  [docs/caldav-conformance.md](../../docs/caldav-conformance.md) is its record.

### Records and gates

[docs/jmap-conformance.md](../../docs/jmap-conformance.md) says where Cubby departs from the JMAP RFCs and how runs are
judged. [docs/smtp-conformance.md](../../docs/smtp-conformance.md) does the same for SMTP submission. The reason for
each failing or skipped test is in its table.

Conformance is a separate gate. `bun run test` does not run it; that command covers only the harness's own logic
(`test/`). Tier 3 is a local run (`wrangler dev`); Tier 4 is the nightly run against staging (see "The nightly run").

## Acceptance bars

- **Conformance.** Every `required` jmapio test passes under Basic and Bearer, except `binary/blob-copy-not-found`. That
  test is the one reviewed exception: RFC 8620 §6.3 names `notFound` for a missing Blob/copy source, which Cubby
  returns, and the test expects `blobNotFound`. `recommended` failures are pinned and explained.
- **Clients.** aerc, meli and Bulwark match their tables; they run on demand until a nightly CI job exists. The client
  checklists in [docs/checklists/](../../docs/checklists/) carry a Record for the release. Two had no run for 0.1.0:
  [Thunderbird over JMAP](../../docs/checklists/thunderbird.md), since no Thunderbird channel ships JMAP yet (checked
  2026-12-04), and [Ltt.rs](../../docs/checklists/ltt-rs.md), which needs an Android emulator.
- **Guard.** The `guard` step passes with fresh seeds. The 7-night gate before the IMAP phase was waived on 2026-10-25
  ([ADR 0012](../../docs/adr/0012-imap-readiness.md)).

## Licence note

### jmapio and fastmail

The two conformance suites declare no licence. They are **never vendored or committed** here, and we will ask their
maintainers for a licence before the first release.

The harness runs them from the Operator's own checkout (`CUBBY_JMAPIO_DIR`, `CUBBY_FASTMAIL_DIR`) or clones them into
the gitignored `.conformance/` cache at the repository root. A clone is at the commit pinned in the table.

The suites' files are not modified. The harness only passes each a config file, and preloads `src/smee-shim.mjs` into
jmapio (see "Push"). The jmapio suite commits no `package-lock.json`, so the harness writes ours
(`jmapio/package-lock.json`) into the checkout before it builds. That file is generated from npm metadata, not taken
from the suite.

### The Fastmail adapter

The Fastmail suite needs a per-server adapter. Its bundled adapters fall under the suite's missing licence, so none is
copied. That includes the Stalwart one, which lives in the suite itself, not in Stalwart.

`perl/lib/Cubby/Adapter.pm` is our own (MIT, like the rest of the repository). It is written against the suite's adapter
guide and modelled on the Stalwart adapter's approach: a fresh User per account through an admin API.

### Bulwark

Bulwark is AGPL-3.0, and it is only run here. The release zip, unzipped, and Playwright (Apache-2.0) with its Chromium
live in the gitignored `.conformance/bulwark/`, fetched by `--fetch-bulwark`. Our driver (`src/bulwark/driver.mjs`) and
the lockfile pinning playwright-core (`bulwark/package-lock.json`) are our own.

### swaks

swaks is GPL-2.0-or-later, and it is never vendored or committed. The smtp suite uses the Operator's `swaks` on PATH,
or fetches the released script once into the gitignored `.conformance/swaks/`. It refuses a fetched script unless its
SHA-256 matches the pin in `src/swaks.ts`. Our transcripts and `smtp/smtplib-checks.py` are our own.

### caldav-server-tester

caldav-server-tester is AGPL-3.0-or-later. It only runs here, as a separate process, and is never vendored, imported or
copied from. It is installed into the gitignored `.conformance/caldav-server-tester/` venv from our lock
(`caldav/requirements.txt`, every package pinned by version and SHA-256). The harness reads only its printed report,
with a standard-library one-liner of our own (ADR 0061).

### jmap-client

jmap-client is licensed (Apache-2.0 OR MIT). The crate in `interop/jmap-client/` is our own code (MIT), and depends on
jmap-client from crates.io at an exact version. Only our `Cargo.toml`, `Cargo.lock` and `src/` are committed, and cargo
fetches the library into its own registry cache.

## Prerequisites

Every run needs Bun, git and openssl. It also needs network access the first time, to clone the suites and install their
dependencies. Each suite adds its own:

- **jmapio:** Node.js 20 or later and npm, since the suite is a Node program built with `tsc`. It also needs a DNS name
  that resolves to 127.0.0.1 for the push relay; `127.0.0.1.nip.io` by default (see "Push").
- **fastmail:** Perl 5.14 or later on PATH with `LWP::Protocol::https`; the macOS system Perl has both. It also needs a
  C compiler for the XS dependencies (Xcode Command Line Tools on macOS). cpanm is not needed (see "Pins").
  `--lock-perl` also needs curl.
- **jmap-client:** Rust and cargo (tested with cargo 1.91), and a C compiler, since the TLS backend, aws-lc-rs, builds C
  code.
- **aerc and meli:** the clients on PATH, installed by the Operator (`brew install aerc meli`). The tables were made
  with aerc 0.22.0 and meli 0.8.13. They also need Bun with PTY support in `Bun.spawn` (tested with Bun 1.4.3). On
  macOS, aerc also needs a C compiler for the trust shim (`src/trust-anchor.ts`).
- **Bulwark:** Node.js 20 or later, npm and unzip. The release, playwright-core and Chromium are fetched once with
  `bun run conformance --fetch-bulwark`.
- **smtp:** Python 3 on PATH (tested with 3.15). Unless swaks is on PATH, it also needs Perl with `Net::SSLeay`; the
  macOS system Perl has it.
- **caldav:** Python 3.10 or later on PATH as `python3`, with `venv` and `pip` (tested with 3.15). The pinned packages
  install as wheels only, so no compiler is needed.

## Running

`bun run conformance --help` lists the suites, modes, targets, flags and environment variables.

### Exit codes and output

| Exit code | When |
| --- | --- |
| 0 | Every outcome matches the table |
| 1 | Any difference, or an entry still marked `UNTRIAGED` |
| 2 | The harness or the suite could not run, a client asked for by name and not installed included |

Under `--suite all`, a client that is not installed is skipped and named in the summary instead.

Each run leaves its logs, configs, state and the suite's output in `.conformance/run/<suite>-<mode>/`. For the staging
target, `-staging` is appended.

### Environment and trust

Child processes never get the harness's own environment. wrangler, the suites, the clients and the build steps get an
allowlist from `src/env.ts`. So credentials in the Operator's shell, such as `CLOUDFLARE_API_TOKEN`, reach none of them.

`wrangler dev` gets freshly generated local secrets only and never reads real ones. Nothing is trusted system-wide: a
local run makes a throwaway CA and hands it to each child alone.

### Test order

`Principal/get/basic` runs alone after the other files. That is because it fetches a Principal it did not make, which
another file's adapter may delete between its two requests.

### fastmail progress and preflight

fastmail prints each test file's result as it finishes (`[fastmail basic staging] 12/166 <test>: pass (4 s)`).

Before its first test, each mode runs a preflight on the tests' own Perl stack (`perl/preflight.pl`). The preflight
connects to the target once over IPv6 and once over IPv4, then times one admin request through the adapter.

Perl's IO::Socket::IP tries a host's addresses one after another, each with the full 60 s timeout. So when the host's
IPv6 addresses do not connect from this machine but IPv4 does, the tests run over IPv4. They do so through
`CUBBY_IP_FAMILY=inet`, which the adapter reads for every LWP agent in the process.

The run stops (exit 2) when neither family connects, or when the request takes more than 10 s. It then names the family
the request went over and how to check it.

## Push

jmapio tests PushSubscription callbacks through smee.io, and the harness keeps this local. `src/smee-shim.mjs` sends the
suite's one `fetch("https://smee.io/new")` to a local relay. The relay hands out channel URLs on `CUBBY_PUSH_RELAY_HOST`
(default `127.0.0.1.nip.io`).

That host must resolve to 127.0.0.1; `127.0.0.1.sslip.io` or an `/etc/hosts` entry avoids nip.io. If the host does not
resolve, the push callback tests fail or skip and the run reports them as differences.

The Worker's push URL check is unchanged, and no dev-only allowance exists in the server. The relay URL passes because
its host is a DNS name, which Miniflare lets resolve to a private address locally.

## The expected tables

### Pinned revision

Each table names its suite repository and the pinned `commit`. What `commit` records depends on the suite:

- **The two suites (jmapio and fastmail):** that commit is the only place the suite revision is recorded, and the clone
  is checked out at it.
- **jmap-client:** the version is pinned in `interop/jmap-client/Cargo.toml` and `Cargo.lock`. `commit` is the source
  commit crates.io records for that release (`.cargo_vcs_info.json`). The harness warns when the resolved crate was
  published from another one.
- **aerc and meli:** `commit` is the release's tag commit. The harness warns when the installed version differs from
  `AERC_VERSION` or `MELI_VERSION`.

### Entries

Under each mode (`basic`, `bearer`), every test id maps to `"pass"` or to
`{ "reason": "...", "result": "fail" | "skip" }`.

A failure also pins `"failing"`, the sorted list of what failed inside it. What that list holds depends on the suite:

- **Fastmail:** every failed assertion and caught exception (`src/tap.ts`).
- **jmapio:** that one message, since jmapio stops at its first failed assertion.
- **jmap-client and the client runs:** the check's error, since they stop each check at its first failed step.

### Staging overrides

A table may also carry `targets.staging.<mode>`: overrides mapping a test id to `{ "result", "reason", "failing"? }`. A
`--target staging` run is compared with the mode's entries with these laid over them. Locally they are ignored, so an
override never loosens a local pin.

Every override needs a reason, a pass included, saying why the target differs (real R2, real routing, no push relay, the
outbound sandbox).

### Reasons

Every non-pass needs a reason that starts with its triage class (docs/jmap-conformance.md, Part 2). The exception is the
fixed "not in scope (...)" of a test the harness does not run. The reason accounts for every entry in `failing`. When
one test fails for several causes, the reason leads with the most serious and names the others.

### What fails a run

A run fails on any difference:

- a newly failing test
- a newly passing test
- a test the table lacks
- a table entry the run did not report
- a failure whose failed assertions differ from its `failing` list

So a new failure inside a test that already fails for a known reason is reported, not hidden by its pin. Any change to a
table is a reviewed diff.

### Updating a table

To update a table, run `bun run conformance --suite <suite> --update`. `--update --target staging` rewrites only the
overrides. Unchanged outcomes keep their reasons.

- A new non-pass is written as `UNTRIAGED: <suite error>`.
- A failure whose assertions changed is written as `UNTRIAGED: the failed assertions changed (...)`, with the old reason
  quoted.

The run keeps failing until each is replaced with a triaged reason.

## Pins

To move to a newer revision, change the pin below, run with `--update`, and triage the differences.

### jmapio

Change `commit` in the table. Then regenerate `jmapio/package-lock.json` with
`npm install --package-lock-only --ignore-scripts` next to that commit's `package.json`; `npm ci` refuses a lockfile
that does not match it. If a later commit adds the suite's own lockfile, that one is used instead.

### fastmail

Change `commit`, then run `bun run conformance --lock-perl`. It resolves the cpanfile at that commit from CPAN over
HTTPS and rewrites `perl/cpan.lock` (each distribution's path and SHA-256, in install order). Review its diff like any
dependency update.

The lock was made against the macOS system Perl (5.34), whose bundled LWP and `IO::Socket::SSL` it relies on. One
distribution was added by hand for a Perl without `JSON::XS`: Cpanel-JSON-XS, marked in the file. With it, the lock also
installs on Ubuntu 24.04 (Perl 5.38) with `liblwp-protocol-https-perl` and `libnet-ssleay-perl`. `--lock-perl` drops
that line, so put it back.

Another Perl may need a distribution the lock lacks, and the install then fails naming the module. cpanm itself (1.7049)
is pinned by SHA-256 in `src/perl.ts`.

Everything stays in the cache. To start over, delete `.conformance/perl5`, `.conformance/cpan-dists`, `.conformance/bin`
and `.conformance/cpanm-home`.

### Bulwark

Set `BULWARK_VERSION` and `ZIP_SHA256` in `src/bulwark/install.ts`. Check the hash against the release's `.sha256`
asset, GitHub's asset digest and `gh attestation verify --repo bulwarkmail/webmail`. Set the table's `commit` to the
release's tag commit, then run `--fetch-bulwark`.

A zip with another hash is never served. To start over, delete `.conformance/bulwark/`.

### caldav-server-tester

Change the version in `caldav/requirements.in`. Then, in `caldav/`, run the `uv pip compile` command at the head of
`requirements.txt`. It resolves the tester and its dependencies with every file's SHA-256 from PyPI; review its diff
like any dependency update.

Set the table's `commit` to the release tag's commit. The next run reinstalls the venv, since the lock changed.

### Other pins

- **aerc or meli:** install the new release and set `AERC_VERSION` or `MELI_VERSION` and the table's `commit` to the
  release's tag commit.
- **jmap-client:** change the version in `Cargo.toml`, run `cargo update -p jmap-client` in the crate, and set `commit`
  to the release's source commit.
- **imaptest:** set `IMAGE` in `src/imaptest.ts` to the new `dovecot/imaptest` digest. Set the table's `commit` to the
  repository commit it was built from, found by comparing the image's creation time against the commits that touched
  `src/`.
- **swaks:** set `SWAKS_VERSION` and `SWAKS_SHA256` in `src/swaks.ts`, checking the hash against the script in the
  release tarball. Set the table's `commit` to the release tag's commit in jetmore/swaks, and delete
  `.conformance/swaks/`.

## The smtp suite

`bun run conformance --suite smtp` drives SMTP submission the way a client reaches port 465. It connects over implicit
TLS to a local listener on 127.0.0.1. Each connection is piped as one WebSocket to the bridge Worker
(`packages/worker/src/imap/bridge.ts`), whose first frame names the `submission` service, and on to `connect()`.

### The local mail bridge

`src/mail-bridge.ts` sets this up for any run whose suite asks for it.

The bridge runs as a second config in Cubby's own `wrangler dev`, with secrets generated for the run in a `.dev.vars`
beside its generated config. It runs there because a service binding between two `wrangler dev` processes forwards fetch
but not a `connect()` socket.

`wrangler dev` serves only its first config, so a second, small `wrangler dev` (`src/bridge-worker.mjs`) fronts the
bridge for the listener. The two find each other through a registry of the run's own (`WRANGLER_REGISTRY_PATH`), never
another checkout's `wrangler dev`.

The same helper Worker, beside Cubby, queues an Email Sending event on `cubby-dev-send-events` when the suite posts one.
So a bounce or a delivery of a message the dev send stub accepted reaches the Account as the event subscription would
deliver it.

### Sandbox, mode and output

The run turns `smtp.enabled` on and raises the run Users' recipient budgets (Account settings) past what it submits. It
starts `wrangler dev` with the outbound sandbox on (`OUTBOUND_RECIPIENT_SCOPE`). So a recipient outside the seeded
Domain is refused before any send, and nothing leaves Miniflare's send_email stub.

It runs once, under `basic`, since AUTH takes the same app password Basic does. On the staging target it dials the
Worker's `mail.host` on 465 instead of a local listener (see "The staging target").

The checks are described in docs/smtp-conformance.md, Part 2. swaks's and smtplib's output is left in
`.conformance/run/smtp-basic/` (`smtp-basic-staging/` on staging).

### Serving for the client checklists

`bun run conformance --serve` starts the same setup for the client checklists (`docs/checklists/smtp-*.md`) and keeps it
running until Ctrl-C. It runs:

- `wrangler dev` with the seeded Users
- IMAP and SMTP on
- the bridge on 127.0.0.1:1465 (submission) and 127.0.0.1:1993 (IMAP), both implicit TLS behind the run's throwaway CA

It prints the CA's path, the Users' Addresses and their app passwords. State lives in `.conformance/serve/`, wiped at
each start.

## The cubby-mcp suite

`bun run conformance --suite cubby-mcp` tests the `cubby` CLI as a released program, against `wrangler dev` or a staging
Worker.

### The binary and its environment

The program is the host binary `packages/cli/dist/cubby`, built from the checkout at the start of each run
(`bun run --filter @cubby/cli build`). So an older binary is never tested. Instead of it, the run can use the binary
`CUBBY_CLI_BIN` names. `CUBBY_CLI_BIN=source` runs `bun packages/cli/src/index.ts`, which is also the fallback when the
build fails.

The run prints which one it used. The CLI gets `CUBBY_URL`, `CUBBY_TOKEN`, the run's CA and a home directory of its own,
so the Operator's `profiles.json` is never read.

### The mcp/* checks

The `mcp/*` checks start `cubby mcp` through the MCP SDK's `StdioClientTransport`. The SDK is the release pinned in the
workspace catalog, and the table's `commit` is that release's tag. The checks run as the primary User, with an app
password limited to their Personal Account (ADR 0056). They check:

- the server's name and version
- the tool names, against the list pinned in `src/cubby-mcp/cubby-mcp.ts`; the list is a public contract, so a rename
  fails the run
- the Session the scope allows
- the Mailboxes
- an Email made with `jmap_request` and then found, read, flagged and read again
- a weekly event made in the default Calendar and then found expanded in its window, read, one occurrence changed
  through its synthetic id and deleted
- a contact made, found, changed, read and deleted
- blob round trips: one at `upload_blob`'s 144,000-byte limit, and one byte past it refused
- `send_email` to the secondary User: locally the message is read from Miniflare's send_email stub and delivered back,
  and on staging it comes back through Email Routing within two minutes

### The cli/* checks

The `cli/*` checks run `--version`, `user list` as the Operator, the same as the scoped password (refused, exit 4) and
`identity list`. `doctor` is left out: it posts a Domain check and a token check, which reach Cloudflare's API, and its
health depends on the deployment.

### Run tags and logs

Each subject carries a tag unique to the run, so earlier mail on a staging User never matches. The CLI's stderr is left
in `cli.log` and `mcp-stderr.log` in `.conformance/run/cubby-mcp-bearer/`.

## ImapTest

ImapTest is MIT, and nothing of it is committed. Its binary runs from the official Docker image, pinned by digest in
`src/imaptest.ts` and pulled when missing. Its scripted tests (`src/tests/` of the repository) come from a clone in
`.conformance/imaptest/` at the table's commit, or from `CUBBY_IMAPTEST_DIR`. They are mounted read-only into the
container.

### How it runs

ImapTest needs Docker with host networking (OrbStack, Docker Desktop or Linux); without Docker it is unavailable (exit
2). It runs through the local mail bridge, set up as for the smtp suite (see "The smtp suite"). The harness turns
`imap.enabled` on and listens for `imap` on a free loopback port. On the staging target it dials the Worker's
`mail.host` on 993 instead (see "The staging target").

Each scripted test then runs in its own container as the primary User, its output in `<test>.log`. The test `stress` is
5 connections for 30 s with seed 1, appending from the tests' `default.mbox`.

The rev2 run passes ImapTest's `imap4rev2`, so each connection sends `ENABLE QRESYNC` and `ENABLE IMAP4rev2` after its
login. The scripted tests' expected responses are IMAP4rev1's.

### Outcomes and pins

A scripted test passes when ImapTest reports no failed command and its state tracking no error. It is skipped when
ImapTest skips it for a capability the server does not advertise. A failure pins `failing`:

- each failed command, as `line <n>: <ImapTest's first line about it>`, less its count of mismatches, which varies with
  timing
- each state-tracking error

The stress run's pins are its errors, with numbers written as N. `required` (the summary's count) is a test whose header
names no capability, ImapTest's "base protocol".

### Retries

ImapTest can start a test before its last connection has logged in. Under `imap4rev2` it may count one connection's late
ENABLE reply as another's login. So `list` (3 connections) fails with `BAD ... is not valid in this state` when a
greeting comes late, as on staging.

A failed test is run again when its raw logs show a connection that sent a command before any login. It runs up to 5
times in all, and the log says so. Any other failure stands the first time.

## caldav-server-tester

`bun run conformance --suite caldav` runs `caldav-server-tester --format hints --caldav-calendar Calendar` once. It runs
as the primary User with Basic and its app password, against `<origin>/dav/`.

### Where it writes

The tool finds the principal through `current-user-principal`. It tests inside the default calendar every Account is
made with, since MKCALENDAR never reaches the deployed Worker. It deletes only the objects it made there, and on staging
the User goes with the run.

### Credentials and output

The URL and the credentials reach it as `CALDAV_URL`, `CALDAV_USERNAME` and `CALDAV_PASSWORD`, never as arguments.
`CALDAV_SSL_VERIFY_CERT` names the CA to trust: the run's CA locally, the system bundle on staging. Its report and log
are `report.txt` and `tester.log` in `.conformance/run/caldav-basic/` (`caldav-basic-staging/` on staging).

### How the report maps to tests

Each feature the report names is a test, by its dotted name (`create-calendar`, `search.time-range.event`, ...).

| Report entry | Outcome |
| --- | --- |
| Support level `full` | Pass |
| Support level `unknown` | Skip |
| Any other support level (`unsupported`, `quirk`, `fragile`, `broken`, `ungraceful`) | Fail, with the level pinned in `failing` |
| Observation that is true | Pass |
| Observation that is false | Fail |
| Neither: a setting the tool recorded | Skip |

A check that raised ends the tool early. Its report still counts, and the test `(exit)` fails with the exit code.

### The table and version 1.8.0

The table was seeded from a local run (`--update`); staging pins only what differs there (`--update --target staging`).

Version 1.8.0 ends early on Cubby. It stores a VTODO before its fixture events. When that is refused and no calendar can
be made, it raises before writing any. So the checks that search the fixtures fail or skip as the `(exit)` entry
explains.

docs/caldav-conformance.md, Part 2, records what a run with that step guarded showed.

## The staging target

`--target staging` runs these suites against the Worker of a test deployment instead of `wrangler dev`:

| Suite | Modes |
| --- | --- |
| jmapio, fastmail | Both (`basic`, `bearer`) |
| smtp, caldav | `basic` |
| cubby-mcp | `bearer` |
| imaptest | `rev1`, `rev2` |

[docs/ops/test-deployment.md](../../docs/ops/test-deployment.md) says how to set up a test deployment. The run creates Users, app
passwords, Addresses and Email Routing rules on a live Cloudflare zone, so its safety rules and cleanup are part of the
harness.

### Credential

The Operator's app password comes from the `staging` CLI profile (`CUBBY_STAGING_PROFILE`) through its `tokenCommand`.
`CUBBY_URL` and `CUBBY_TOKEN` are ignored (`src/staging/credential.ts`). The password is never printed, and only the
harness's own admin calls use it.

The run mints one Operator app password for the suites, labelled `ct-<time>-<random>-operator`, and revokes it at the
end. So the profile's credential never reaches third-party test code.

The suites' config files holding credentials are `fastmail-adapter.json` (mode `0600`) and `jmapio-config.json`. They
are deleted when each mode ends and again at the end of the run, after a failure or Ctrl-C too.

### Refusals

Unless `GET /admin/settings` reports `deployment.environment` `staging` and `deployment.outboundRecipientScope`
`own-domains`, the run stops (exit 2) before creating anything. It refuses because the suites submit to arbitrary
addresses, and only the outbound sandbox keeps that mail in. The sandbox is `packages/worker/src/outbound/sandbox.ts`
(docs/ops/test-deployment.md, "Outbound sandbox and test runs").

aerc, meli and Bulwark need Miniflare's `/cdn-cgi/local/email` and `send_email` stub, which a deployed Worker lacks.
jmap-client is not wired for a deployed target. Each is skipped under `--suite all`, or ends the run when asked for by
name.

### The sandbox probe

Before any suite, a probe User submits one message to `sandbox-probe@example.com` and to itself. The first must come
back `delivered: "no"` with `E_RECIPIENT_OUTSIDE_SANDBOX`, never attempted. The second must come back through Email
Routing within two minutes. Either failure stops the run before any suite.

### Users

Everything the run makes is named under one prefix, `ct-<time>-<random>-`, under `CUBBY_STAGING_DOMAIN` or the server's
one `ready` Domain. The prefix holds the run's start in base-36 milliseconds and four random base-36 digits
(`src/staging/names.ts`).

After making every mode's Users and the probe User, the run calls `POST /admin/domains/:id/check` once to sync the
Domain's routing rules. It then waits for them to route. A Domain left other than `ready` stops the run.

### Cleanup

The Fastmail adapter deletes its own Users with `eraseAfterMs: 0` as each test file ends. The rest is cleaned up once at
the end of the run, after a failure or Ctrl-C too:

- The suites' app password is revoked.
- Every User and Shared Account under the prefix is deleted with `eraseAfterMs: 0`. One a suite deleted with the
  default window is undeleted and deleted again.
- The harness waits up to five minutes for the Directory to erase them, which removes their Addresses and routing
  rules. Then it checks the Domain once more.

Anything left is listed and makes the run exit 1. A second Ctrl-C joins the cleanup already running.

### Sweep

A run that was killed, lost its network or ran out of time leaves its Users behind. So each run sweeps once the
refusals pass and before it makes anything. It retires each of these whose name has the exact `ct-<time>-<random>-`
shape with a start more than six hours ago:

- every User, by primary Address
- every Shared Account, by name
- every Operator app password, by label

It retires them through the same admin delete. It never touches an Operator, a Domain's catch-all Account or any other
name, and no live run is six hours old.

The summary counts what it retired, what was already being erased, what it skipped and the app passwords it revoked. It
also names any delete or revoke that failed.

Names in the older `ct-<run id>-` form are not matched; remove them by hand (docs/ops/test-deployment.md, "The nightly
run").

### Suite behaviour on staging

**Push.** No relay is reachable from a deployed Worker, so the smee shim refuses the suite's channel. jmapio's push
callback tests skip, and nothing is posted to the public smee.io.

**IMAP and SMTP.** smtp and imaptest dial the public mail host the Worker's settings name (`mail.host`), on 465 and 993,
through the TLS relay (ADR 0058). They verify its certificate against the system's CA bundle (`SSL_CERT_FILE`, else
`/etc/ssl/cert.pem`), which ImapTest gets mounted into its container. They set `smtp.enabled` and `imap.enabled`,
already on there, and never turn them off.

The budgets smtp and imaptest raise are the run Users' own Account settings, so they go with the Users. In smtp, the
`flow/*` checks read Miniflare's send_email stub and queue forged Email Sending events through the local bridge. So on
staging they report skip, as `targets.staging` pins.

**Rate.** Fastmail runs 2 test files at a time on staging (`CUBBY_FASTMAIL_JOBS` overrides it), since every User it
makes or erases writes a routing rule to Cloudflare.

## The nightly run

`bun run nightly` (`src/nightly.ts`) is Tier 4's entry point. It is not scheduled here; the Operator schedules it.

Its prerequisites are the staging target's and the benches':

- a test deployment
- the `staging` CLI profile with an Operator app password (given as `token`, `tokenEnv` or `tokenCommand`)
- the suites' toolchains

### Steps

The nightly run runs these steps in order, each even when an earlier one failed:

1. `guard`: the guard tests, with a fresh `GUARD_SEED`. They are `packages/store/test/guard.test.ts` (node:sqlite, 1,000
   runs) and `packages/store/test/workerd/guard.test.ts` (inside workerd, its fixed 8 runs). `GUARD_SEED` and
   `GUARD_RUNS` override the seed and the node:sqlite runs. A value that is set, not empty and not an integer stops the
   run at once with exit 2.
2. `staging`: `bun run conformance --suite all --target staging`.
3. `imaptest`: `bun run conformance --suite imaptest --target staging`, since `--suite all` leaves it out. It needs
   Docker running.
4. `bench`: `bun run bench:all`, against `packages/worker/bench-baseline.json`.

### Output and exit codes

Each step's output goes to the terminal and to `.conformance/nightly/<time>/<step>.log`. `summary.txt` beside them holds
the seed, each step's result, the harness's summary lines and the end time. When the guard failed, its result carries
`replay with GUARD_SEED=<seed>`.

A step that cannot start is recorded as failed and the next one still runs. The run exits 0 when every step exited 0,
and 1 otherwise.

### Interruption

Ctrl-C or SIGTERM is forwarded once to the running step's process group. The run waits for it; the staging cleanup can
take a few minutes. It then marks that step `interrupted by SIGINT` (or `SIGTERM`) and the rest `skipped` in
`summary.txt`, and exits 130 (or 143).

## Measurements and the Dovecot test

### Measurements

`bun run --cwd packages/conformance import-measure` and `footprint` are measurements, not suites. Their source headers
say what they measure.

- `import-measure` runs one `Email/import` per batch size and writes to `.conformance/import-measure/<time>/`.
- `footprint` measures SQLite bytes per Email, with no server, and writes to `.conformance/footprint/<time>/`.

### The Dovecot import test

`bun run test:import-dovecot` (from the repository root) runs the server-side IMAP pull import end to end against
`dovecot/dovecot:2.4.1`. It is not part of `bun run test` and needs Docker. Without a working `docker`, it prints `SKIP`
and exits 0.

The container publishes IMAP over implicit TLS on `127.0.0.1:993`, since the pull refuses any other port. So the host
must let Docker publish port 993.

`wrangler dev` gets two test-only variables that the Worker honours only in the dev environment:

- `IMPORT_ALLOW_PRIVATE_HOSTS=1` lets the Import reach a private host.
- `IMPORT_SLICE_GROUPS=1` makes every slice stop after one group, so the Import takes many slices.

The test exits 0 when every check passes and 1 otherwise. Logs and state go to `.conformance/import-dovecot/<time>/`.
