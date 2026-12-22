# @cubby/conformance

JMAP conformance against `wrangler dev`, and for jmapio, fastmail, smtp, cubby-mcp, imaptest and caldav against a deployed test
Worker too (see "The staging target"). Six suites run, each once with Basic and once with Bearer authentication, and
every outcome is compared with the suite's checked-in table:

| Suite | What it is | Table |
| --- | --- | --- |
| [jmapio/jmap-test-suite](https://github.com/jmapio/jmap-test-suite) | Node; the Tier 3 gate | `expected/jmapio.json` |
| [fastmail/JMAP-TestSuite](https://github.com/fastmail/JMAP-TestSuite) | Perl; the breadth pass, through our adapter `perl/lib/Cubby/Adapter.pm` | `expected/fastmail.json` |
| [stalwartlabs/jmap-client](https://github.com/stalwartlabs/jmap-client) | Rust client library, driven by our crate `interop/jmap-client/`; the only run covering RFC 8887 WebSocket | `expected/jmap-client.json` |
| [aerc](https://git.sr.ht/~rjarry/aerc), [meli](https://github.com/meli/meli) | Terminal clients on a pseudo-terminal | `expected/aerc.json`, `expected/meli.json` |
| [Bulwark Webmail](https://github.com/bulwarkmail/webmail) | Browser client: the Lite release from its own HTTPS origin in Playwright's headless Chromium | `expected/bulwark.json` |

A seventh suite, `smtp`, checks SMTP submission: our transcripts, [swaks](https://www.jetmore.org/john/code/swaks/)
and Python's smtplib against `wrangler dev` through the local mail bridge, locally and under `basic` only (see "The
smtp suite"); its table is `expected/smtp.json`.

An eighth, `cubby-mcp`, runs Cubby's own CLI as a process: `cubby mcp` driven over stdio by the MCP SDK's client, and
a few plain commands, under `bearer` only (see "The cubby-mcp suite"); its table is `expected/cubby-mcp.json`.

[docs/jmap-conformance.md](../../docs/jmap-conformance.md) says where Cubby departs from the JMAP RFCs and how runs
are judged, and [docs/smtp-conformance.md](../../docs/smtp-conformance.md) the same for SMTP submission; the reason for
each failing or skipped test is in its table.

IMAP has one suite, run only when named: [Dovecot ImapTest](https://github.com/dovecot/imaptest)'s
scripted tests and a short stress run (`--suite imaptest`, table `expected/imaptest.json`), once as advertised
(`rev1`) and once with IMAP4rev2 advertised (`rev2`), through the local mail bridge or, on
staging, the public mail host (see "ImapTest"). [docs/imap-conformance.md](../../docs/imap-conformance.md) is its record.

CalDAV has one suite, also run only when named: python-caldav's
[caldav-server-tester](https://github.com/python-caldav/caldav-server-tester) (`--suite caldav`, table
`expected/caldav.json`), under `basic` only (see "caldav-server-tester");
[docs/caldav-conformance.md](../../docs/caldav-conformance.md) is its record.

It is a separate gate: `bun run test` does not run it, and covers only the harness's own logic (`test/`). Tier 3 is a local run (`wrangler dev`); Tier 4 is the nightly run against
staging (see "The nightly run").

## Acceptance bars

- Conformance: every `required` jmapio test passes under Basic and Bearer, except `binary/blob-copy-not-found`, the
  one reviewed exception (RFC 8620 §6.3 names `notFound` for a missing Blob/copy source, which Cubby returns; the
  test expects `blobNotFound`). `recommended` failures are pinned and explained.
- Clients: aerc, meli and Bulwark match their tables (run on demand until a nightly CI job exists), and the
  client checklists in [docs/checklists/](../../docs/checklists/) carry a Record for the release. Two had no run for
  0.1.0: [Thunderbird over JMAP](../../docs/checklists/thunderbird.md), since no Thunderbird channel ships JMAP yet
  (checked 2026-12-04), and [Ltt.rs](../../docs/checklists/ltt-rs.md), which needs an Android emulator.
- Guard: the `guard` step passes with fresh seeds (the 7-night gate before the IMAP phase was waived on 2026-10-25,
  [ADR 0012](../../docs/adr/0012-imap-readiness.md)).

## Licence note

The two conformance suites declare no licence. They are **never vendored or committed** here, and we will ask their
maintainers for a licence before the first release. The harness runs them from the Operator's own checkout
(`CUBBY_JMAPIO_DIR`, `CUBBY_FASTMAIL_DIR`) or clones them into the gitignored `.conformance/` cache at the repository
root, at the commit pinned in the table. The suites' files are not modified: the harness only passes each a config
file, and preloads `src/smee-shim.mjs` into jmapio (see "Push"). jmapio commits no `package-lock.json`, so the harness
writes ours (`jmapio/package-lock.json`) into the checkout before it builds; that file is generated from npm metadata,
not taken from the suite.

The Fastmail suite needs a per-server adapter. Its bundled adapters (including the Stalwart one, which lives in the
suite itself, not in Stalwart) fall under the suite's missing licence, so none is copied.
`perl/lib/Cubby/Adapter.pm` is our own (MIT, like the rest of the repository), written against the suite's adapter
guide and modelled on the Stalwart adapter's approach: a fresh User per account through an admin API.

Bulwark is AGPL-3.0. It is only run here: the release zip, unzipped, and Playwright (Apache-2.0) with its Chromium live
in the gitignored `.conformance/bulwark/`, fetched by `--fetch-bulwark`. Our driver (`src/bulwark/driver.mjs`) and the
lockfile pinning playwright-core (`bulwark/package-lock.json`) are our own.

swaks is GPL-2.0-or-later. It is never vendored or committed: the smtp suite uses the Operator's `swaks` on PATH, or
fetches the released script once into the gitignored `.conformance/swaks/` and refuses it unless its SHA-256 matches
the pin in `src/swaks.ts`. Our transcripts and `smtp/smtplib-checks.py` are our own.

caldav-server-tester is AGPL-3.0-or-later. It only runs here, as a separate process: it is installed into the
gitignored `.conformance/caldav-server-tester/` venv from our lock (`caldav/requirements.txt`, every package pinned by
version and SHA-256) and is never vendored, imported or copied from. The harness reads only its printed report, with a
standard-library one-liner of our own (ADR 0061).

jmap-client is licensed (Apache-2.0 OR MIT). The crate in `interop/jmap-client/` (our own code, MIT) depends on it from
crates.io at an exact version; only our `Cargo.toml`, `Cargo.lock` and `src/` are committed, and cargo fetches the
library into its own registry cache.

## Prerequisites

- Bun, git and openssl.
- jmapio: Node.js 20 or later and npm (the suite is a Node program built with `tsc`), and a DNS name that resolves to
  127.0.0.1 for the push relay; `127.0.0.1.nip.io` by default (see "Push").
- fastmail: Perl 5.14 or later on PATH with `LWP::Protocol::https` (the macOS system Perl has both) and a C compiler
  for the XS dependencies (Xcode Command Line Tools on macOS). cpanm is not needed (see "Pins"). `--lock-perl` also
  needs curl.
- jmap-client: Rust and cargo (tested with cargo 1.91) and a C compiler (the TLS backend, aws-lc-rs, builds C code).
- aerc and meli: the clients on PATH, installed by the Operator (`brew install aerc meli`; the tables were made with
  aerc 0.22.0 and meli 0.8.13), and Bun with PTY support in `Bun.spawn` (tested with Bun 1.4.3). On macOS, aerc also
  needs a C compiler for the trust shim (`src/trust-anchor.ts`).
- Bulwark: Node.js 20 or later, npm and unzip; the release, playwright-core and Chromium are fetched once with
  `bun run conformance --fetch-bulwark`.
- smtp: Python 3 on PATH (tested with 3.15), and Perl with `Net::SSLeay` (the macOS system Perl has it) unless swaks
  is on PATH.
- caldav: Python 3.10 or later on PATH as `python3`, with `venv` and `pip` (tested with 3.15); the pinned packages
  install as wheels only, so no compiler is needed.
- Network access the first time, to clone the suites and install their dependencies.

## Running

`bun run conformance --help` lists the suites, modes, targets, flags and environment variables. Exit codes: 0 when
every outcome matches the table, 1 on any difference or an entry still marked `UNTRIAGED`, 2 when the harness or the
suite could not run (a client asked for by name and not installed included; under `--suite all` it is skipped and
named in the summary). Each run leaves its logs, configs, state and the suite's output in
`.conformance/run/<suite>-<mode>/` (`-staging` appended for the staging target).

Child processes never get the harness's own environment: wrangler, the suites, the clients and the build steps get an
allowlist from `src/env.ts`, so credentials in the Operator's shell, such as `CLOUDFLARE_API_TOKEN`, reach none of
them. `wrangler dev` gets freshly generated local secrets only and never reads real ones. Nothing is trusted
system-wide: a local run makes a throwaway CA and hands it to each child alone.

`Principal/get/basic` runs alone after the other files: it fetches a Principal it did not make, which another file's
adapter may delete between its two requests.

fastmail prints each test file's result as it finishes (`[fastmail basic staging] 12/166 <test>: pass (4 s)`). Before
its first test, each mode runs a preflight on the tests' own Perl stack (`perl/preflight.pl`): it connects to the
target once over IPv6 and once over IPv4, then times one admin request through the adapter. Perl's IO::Socket::IP
tries a host's addresses one after another, each with the full 60 s timeout, so when the host's IPv6 addresses do not
connect from this machine but IPv4 does, the tests run over IPv4 (`CUBBY_IP_FAMILY=inet`, read by the adapter for
every LWP agent in the process). The run stops (exit 2) when neither family connects, or when the request takes more
than 10 s, naming the family it went over and how to check it.

## Push

jmapio tests PushSubscription callbacks through smee.io. The harness keeps this local: `src/smee-shim.mjs` sends the
suite's one `fetch("https://smee.io/new")` to a local relay, which hands out channel URLs on `CUBBY_PUSH_RELAY_HOST`
(default `127.0.0.1.nip.io`). That host must resolve to 127.0.0.1; `127.0.0.1.sslip.io` or an `/etc/hosts` entry
avoids nip.io. The Worker's push URL check is unchanged, and no dev-only allowance exists in the server: the relay URL
passes because its host is a DNS name, which Miniflare lets resolve to a private address locally. If the host does not
resolve, the push callback tests fail or skip and the run reports them as differences.

## The expected tables

Each table names its suite repository and the pinned `commit`. For the two suites that commit is the only place the
suite revision is recorded, and the clone is checked out at it. For jmap-client the version is pinned in
`interop/jmap-client/Cargo.toml` and `Cargo.lock`; `commit` is the source commit crates.io records for that release
(`.cargo_vcs_info.json`), and the harness warns when the resolved crate was published from another one. For aerc and
meli, `commit` is the release's tag commit, and the harness warns when the installed version differs from
`AERC_VERSION` or `MELI_VERSION`.

Under each mode (`basic`, `bearer`) every test id maps to `"pass"` or to `{ "reason": "...", "result": "fail" |
"skip" }`. A failure also pins `"failing"`, the sorted list of what failed inside it: for Fastmail every failed
assertion and caught exception (`src/tap.ts`); for jmapio, which stops at its first failed assertion, that one
message; for jmap-client and the client runs, which stop each check at its first failed step, the check's error.

A table may also carry `targets.staging.<mode>`, overrides mapping a test id to `{ "result", "reason", "failing"? }`.
A `--target staging` run is compared with the mode's entries with these laid over them; locally they are ignored, so
an override never loosens a local pin. Every override needs a reason, a pass included, saying why the target differs
(real R2, real routing, no push relay, the outbound sandbox).

Every non-pass needs a reason that starts with its triage class (docs/jmap-conformance.md, Part 2), except the fixed
"not in scope (...)" of a test the harness does not run. The reason accounts for every entry in `failing`; when one test fails for
several causes, it leads with the most serious and names the others.

A run fails on any difference: a newly failing test, a newly passing test, a test the table lacks, a table entry the
run did not report, or a failure whose failed assertions differ from its `failing` list. So a new failure inside a
test that already fails for a known reason is reported, not hidden by its pin. Any change to a table is a reviewed
diff.

To update a table, run `bun run conformance --suite <suite> --update` (`--update --target staging` rewrites only the
overrides). Unchanged outcomes keep their reasons. A new non-pass is written as `UNTRIAGED: <suite error>`, and a
failure whose assertions changed as `UNTRIAGED: the failed assertions changed (...)` with the old reason quoted; the
run keeps failing until each is replaced with a triaged reason.

## Pins

To move to a newer revision, change the pin below, run with `--update`, and triage the differences:

- jmapio: change `commit` in the table, then regenerate `jmapio/package-lock.json` with
  `npm install --package-lock-only --ignore-scripts` next to that commit's `package.json`; `npm ci` refuses a lockfile
  that does not match it. The suite's own lockfile is used instead if a later commit adds one.
- fastmail: change `commit`, then run `bun run conformance --lock-perl`, which resolves the cpanfile at that commit
  from CPAN over HTTPS and rewrites `perl/cpan.lock` (each distribution's path and SHA-256, in install order). Review
  its diff like any dependency update. The lock was made against the macOS system Perl (5.34), whose bundled LWP and
  `IO::Socket::SSL` it relies on, with one distribution added by hand (Cpanel-JSON-XS, marked in the file) for a
  Perl without `JSON::XS`, so that it also installs on Ubuntu 24.04 (Perl 5.38) with `liblwp-protocol-https-perl`
  and `libnet-ssleay-perl`; `--lock-perl` drops that line, so put it back. Another Perl may need a distribution it
  lacks, and the install then fails naming the module. cpanm itself (1.7049) is pinned by SHA-256 in `src/perl.ts`. Everything stays in the cache; to start
  over, delete `.conformance/perl5`, `.conformance/cpan-dists`, `.conformance/bin` and `.conformance/cpanm-home`.
- aerc or meli: install the new release and set `AERC_VERSION` or `MELI_VERSION` and the table's `commit` to the
  release's tag commit.
- Bulwark: set `BULWARK_VERSION` and `ZIP_SHA256` in `src/bulwark/install.ts`, checking the hash against the release's
  `.sha256` asset, GitHub's asset digest and `gh attestation verify --repo bulwarkmail/webmail`, and the table's
  `commit` to the release's tag commit; then run `--fetch-bulwark`. A zip with another hash is never served. To start
  over, delete `.conformance/bulwark/`.
- jmap-client: change the version in `Cargo.toml`, run `cargo update -p jmap-client` in the crate, and set `commit` to
  the release's source commit.
- imaptest: set `IMAGE` in `src/imaptest.ts` to the new `dovecot/imaptest` digest and the table's `commit` to the
  repository commit it was built from (the image's creation time against the commits that touched `src/`).
- caldav-server-tester: change the version in `caldav/requirements.in` and, in `caldav/`, run the
  `uv pip compile` command at the head of `requirements.txt`, which resolves it and its dependencies with every
  file's SHA-256 from PyPI; review its diff like any dependency update. Set the table's `commit` to the release tag's
  commit. The next run reinstalls the venv, since the lock changed.
- swaks: set `SWAKS_VERSION` and `SWAKS_SHA256` in `src/swaks.ts`, checking the hash against the script in the
  release tarball, and the table's `commit` to the release tag's commit in jetmore/swaks; delete `.conformance/swaks/`.

## The smtp suite

`bun run conformance --suite smtp` drives SMTP submission the way a client reaches port 465: over implicit TLS to a
local listener on 127.0.0.1, each connection piped as one WebSocket to the bridge Worker
(`packages/worker/src/imap/bridge.ts`), whose first frame names the `submission` service, and on to `connect()`.
`src/mail-bridge.ts` sets this up for any run whose suite asks for it:

- The bridge runs as a second config in Cubby's own `wrangler dev`, with secrets generated for the run in a
  `.dev.vars` beside its generated config: a service binding between two `wrangler dev` processes forwards fetch but
  not a `connect()` socket. `wrangler dev` serves only its first config, so a second, small `wrangler dev`
  (`src/bridge-worker.mjs`) fronts the bridge for the listener. The two find each other through a registry of the
  run's own (`WRANGLER_REGISTRY_PATH`), never another checkout's `wrangler dev`.
- The same helper Worker, beside Cubby, queues an Email Sending event on `cubby-dev-send-events` when the suite
  posts one, so a bounce or a delivery of a message the dev send stub accepted reaches the Account as the event
  subscription would deliver it.

The run turns `smtp.enabled` on, raises the run Users' recipient budgets (Account settings) past what it submits, and
starts `wrangler dev` with the outbound sandbox on (`OUTBOUND_RECIPIENT_SCOPE`), so a recipient outside the seeded
Domain is refused before any send and nothing leaves Miniflare's send_email stub. It runs once, under `basic` (AUTH
takes the same app password Basic does). On the staging target it dials the Worker's `mail.host` on 465 instead of a
local listener (see "The staging target"). The checks are described in docs/smtp-conformance.md, Part 2; swaks's and
smtplib's output is left in `.conformance/run/smtp-basic/` (`smtp-basic-staging/` on staging).

`bun run conformance --serve` starts the same setup for the client checklists (`docs/checklists/smtp-*.md`) and keeps
it running until Ctrl-C: `wrangler dev` with the seeded Users, IMAP and SMTP on, and the bridge on 127.0.0.1:1465
(submission) and 127.0.0.1:1993 (IMAP), both implicit TLS behind the run's throwaway CA. It prints the CA's path, the
Users' Addresses and their app passwords. State lives in `.conformance/serve/`, wiped at each start.

## The cubby-mcp suite

`bun run conformance --suite cubby-mcp` tests the `cubby` CLI as a released program, against `wrangler dev` or a
staging Worker. The program is the host binary `packages/cli/dist/cubby`, built from the checkout at the start of each
run (`bun run --filter @cubby/cli build`, so an older binary is never tested), or the binary `CUBBY_CLI_BIN` names;
`CUBBY_CLI_BIN=source` runs `bun packages/cli/src/index.ts`, which is also the fallback when the build fails. The run
prints which one it used. The CLI gets `CUBBY_URL`, `CUBBY_TOKEN`, the run's CA and a home directory of its own, so
the Operator's `profiles.json` is never read.

The `mcp/*` checks start `cubby mcp` through the MCP SDK's `StdioClientTransport` (the SDK release pinned in the
workspace catalog; the table's `commit` is that release's tag), as the primary User with an app password limited to
their Personal Account (ADR 0056). They check the server's name and version, the tool names against the list pinned
in `src/cubby-mcp/cubby-mcp.ts` (a public contract: a rename fails the run), the Session the scope allows, the
Mailboxes, an Email made with `jmap_request` and then found, read, flagged and read again, a weekly event made in the
default Calendar and then found expanded in its window, read, one occurrence changed through its synthetic id and
deleted, a contact made, found, changed, read and deleted, blob round trips (one at
`upload_blob`'s 144,000-byte limit, and one byte past it refused), and `send_email` to the secondary User: locally
the message is read from Miniflare's send_email stub and delivered back, on staging it comes back through Email
Routing within two minutes. The `cli/*` checks run `--version`, `user list` as the Operator, the same as the scoped
password (refused, exit 4) and `identity list`. `doctor` is left out: it posts a Domain check and a token check,
which reach Cloudflare's API, and its health depends on the deployment. Each subject carries a tag unique to the run,
so earlier mail on a staging User never matches. The CLI's stderr is left in `cli.log` and `mcp-stderr.log` in
`.conformance/run/cubby-mcp-bearer/`.

## ImapTest

ImapTest is MIT. Its binary runs from the official Docker image, pinned by digest in `src/imaptest.ts` and pulled
when missing; its scripted tests (`src/tests/` of the repository) come from a clone in `.conformance/imaptest/` at the
table's commit, or `CUBBY_IMAPTEST_DIR`, mounted read-only into the container. Nothing of it is committed. It needs
Docker with host networking (OrbStack, Docker Desktop or Linux); without Docker it is unavailable (exit 2).

It runs through the local mail bridge, set up as for the smtp suite (see "The smtp suite"): the harness turns
`imap.enabled` on and listens for `imap` on a free loopback port. On the staging target it dials the Worker's
`mail.host` on 993 instead (see "The staging target"). Each scripted test then runs in its own container
as the primary User, its output in `<test>.log`; the test `stress` is 5 connections for 30 s with seed 1, appending
from the tests' `default.mbox`. The rev2 run passes ImapTest's `imap4rev2`, so each connection sends `ENABLE QRESYNC`
and `ENABLE IMAP4rev2` after its login; the scripted tests' expected responses are IMAP4rev1's.

A scripted test passes when ImapTest reports no failed command and its state tracking no error, and is skipped when
ImapTest skips it for a capability the server does not advertise. A failure pins `failing`: each failed command as
`line <n>: <ImapTest's first line about it>`, less its count of mismatches, which varies with timing, and each
state-tracking error. The stress run's pins are its errors,
with numbers written as N. `required` (the summary's count) is a test whose header names no capability, ImapTest's
"base protocol".

ImapTest can start a test before its last connection has logged in: under `imap4rev2` it may count one connection's
late ENABLE reply as another's login, so `list` (3 connections) fails with `BAD ... is not valid in this state` when a
greeting comes late, as on staging. A failed test whose raw logs show a connection that sent a command before any
login is run again, up to 5 times in all, and the log says so; any other failure stands the first time.

## caldav-server-tester

`bun run conformance --suite caldav` runs `caldav-server-tester --format hints --caldav-calendar Calendar` once, as
the primary User with Basic and its app password, against `<origin>/dav/`: the tool finds the principal through
`current-user-principal` and tests inside the default calendar every Account is made with, since MKCALENDAR never
reaches the deployed Worker. It deletes only the objects it made there, and on staging the User goes with the run.
The URL and the credentials reach it as `CALDAV_URL`, `CALDAV_USERNAME` and `CALDAV_PASSWORD`, never as arguments, and
`CALDAV_SSL_VERIFY_CERT` names the CA to trust (the run's CA locally, the system bundle on staging). Its report and
log are `report.txt` and `tester.log` in `.conformance/run/caldav-basic/` (`caldav-basic-staging/` on staging).

Each feature the report names is a test, by its dotted name (`create-calendar`, `search.time-range.event`, ...). A
support level of `full` passes, `unknown` skips, and any other (`unsupported`, `quirk`, `fragile`, `broken`,
`ungraceful`) fails with the level pinned in `failing`. An observation passes when true and fails when false. An
entry with neither is a setting the tool recorded, and skips. A check that raised ends the tool early: its report
still counts, and the test `(exit)` fails with the exit code.

The table was seeded from a local run (`--update`); staging pins only what differs there (`--update --target
staging`). Version 1.8.0 ends early on Cubby: it stores a VTODO before its fixture events and, when that is refused
and no calendar can be made, raises before writing any, so the checks that search the fixtures fail or skip as the
`(exit)` entry explains. docs/caldav-conformance.md, Part 2, records what a run with that step guarded showed.

## The staging target

`--target staging` runs jmapio and fastmail, in both modes, smtp and caldav under `basic`, cubby-mcp under `bearer`
and imaptest under `rev1` and `rev2`, against the Worker of a test deployment instead of `wrangler dev`
([docs/ops/test-deployment.md](../../docs/ops/test-deployment.md) says how to set one up). It creates Users, app
passwords, Addresses and Email Routing rules on a live Cloudflare zone, so its safety rules and cleanup are part of the
harness.

- **Credential.** The Operator's app password comes from the `staging` CLI profile (`CUBBY_STAGING_PROFILE`) through
  its `tokenCommand`, with `CUBBY_URL` and `CUBBY_TOKEN` ignored (`src/staging/credential.ts`). It is never
  printed, and only the harness's own admin calls use it: the run mints one Operator app password for the suites,
  labelled `ct-<time>-<random>-operator`, and revokes it at the end, so the profile's credential never reaches
  third-party test code. The suites' config files holding credentials (`fastmail-adapter.json`, mode `0600`, and
  `jmapio-config.json`) are deleted when each mode ends and again at the end of the run, after a failure or Ctrl-C too.
- **Refusals.** The run stops (exit 2) before creating anything unless `GET /admin/settings` reports
  `deployment.environment` `staging` and `deployment.outboundRecipientScope` `own-domains`: the suites submit to
  arbitrary addresses, and only the outbound sandbox (`packages/worker/src/outbound/sandbox.ts`; docs/ops/test-deployment.md,
  "Outbound sandbox and test runs") keeps that mail in. aerc, meli and Bulwark need Miniflare's `/cdn-cgi/local/email`
  and `send_email` stub, which a deployed Worker lacks, and jmap-client is not wired for a deployed target; each is
  skipped under `--suite all`, or ends the run when asked for by name.
- **The sandbox probe.** Before any suite, a probe User submits one message to `sandbox-probe@example.com` and to
  itself. The first must come back `delivered: "no"` with `E_RECIPIENT_OUTSIDE_SANDBOX`, never attempted; the second
  must come back through Email Routing within two minutes. Either failure stops the run before any suite.
- **Users.** Everything the run makes is named under one prefix, `ct-<time>-<random>-` (`src/staging/names.ts`: the
  run's start in base-36 milliseconds and four random base-36 digits), under `CUBBY_STAGING_DOMAIN` or the server's
  one `ready` Domain. After making every mode's Users and the probe User, the run calls `POST /admin/domains/:id/check`
  once to sync the Domain's routing rules and waits for them to route; a Domain left other than `ready` stops the run.
- **Cleanup.** The Fastmail adapter deletes its own Users with `eraseAfterMs: 0` as each test file ends. The rest is
  cleaned up once at the end of the run, after a failure or Ctrl-C too: the suites' app password is revoked, every
  User and Shared Account under the prefix is deleted with `eraseAfterMs: 0` (one a suite deleted with the default
  window is undeleted and deleted again), and the harness waits up to five minutes for the Directory to erase them
  (which removes their Addresses and routing rules), then checks the Domain once more. Anything left is listed and
  makes the run exit 1. A second Ctrl-C joins the cleanup already running.
- **Sweep.** A run that was killed, lost its network or ran out of time leaves its Users behind. So each run, once the
  refusals pass and before it makes anything, retires every User (by primary Address), Shared Account (by name) and
  Operator app password (by label) whose name has the exact `ct-<time>-<random>-` shape with a start more than six
  hours ago, through the same admin delete. It never touches an Operator, a Domain's catch-all Account or any other
  name, and no live run is six hours old. The summary counts what it retired, what was already being erased, what it
  skipped and the app passwords it revoked, and names any delete or revoke that failed. Names in the older
  `ct-<run id>-` form are not matched; remove them by hand (docs/ops/test-deployment.md, "The nightly run").
- **Push.** No relay is reachable from a deployed Worker, so the smee shim refuses the suite's channel: jmapio's push
  callback tests skip, and nothing is posted to the public smee.io.
- **IMAP and SMTP.** smtp and imaptest dial the public mail host the Worker's settings name (`mail.host`), on 465 and
  993, through the TLS relay (ADR 0058), and verify its certificate against the system's CA bundle (`SSL_CERT_FILE`,
  else `/etc/ssl/cert.pem`), which ImapTest gets mounted into its container. They set `smtp.enabled` and
  `imap.enabled`, already on there, and never turn them off. The budgets they raise are the run Users' own Account
  settings, so they go with the Users. smtp's `flow/*` checks read Miniflare's send_email stub and queue forged
  Email Sending events through the local bridge, so on staging they report skip, as `targets.staging` pins.
- **Rate.** Fastmail runs 2 test files at a time on staging (`CUBBY_FASTMAIL_JOBS` overrides it), since every User it
  makes or erases writes a routing rule to Cloudflare.

## The nightly run

`bun run nightly` (`src/nightly.ts`) is Tier 4's entry point. It is not scheduled here; the Operator schedules it. Its
prerequisites are the staging target's and the benches': a test deployment, the `staging` CLI profile with an
Operator app password (given as `token`, `tokenEnv` or `tokenCommand`), and the suites' toolchains. It runs these steps in order, each even when an earlier one failed:

1. `guard`: the guard tests, `packages/store/test/guard.test.ts` (node:sqlite, 1,000 runs) and
   `packages/store/test/workerd/guard.test.ts` (inside workerd, its fixed 8 runs), with a fresh `GUARD_SEED`.
   `GUARD_SEED` and `GUARD_RUNS` override the seed and the node:sqlite runs; a value that is set, not empty and not an
   integer stops the run at once with exit 2.
2. `staging`: `bun run conformance --suite all --target staging`.
3. `imaptest`: `bun run conformance --suite imaptest --target staging`, since `--suite all` leaves it out. It needs
   Docker running.
4. `bench`: `bun run bench:all`, against `packages/worker/bench-baseline.json`.

Each step's output goes to the terminal and to `.conformance/nightly/<time>/<step>.log`. `summary.txt` beside them
holds the seed, each step's result (with `replay with GUARD_SEED=<seed>` when the guard failed), the harness's summary
lines and the end time. A step that cannot start is recorded as failed and the next one still runs. The run exits 0
when every step exited 0, and 1 otherwise.

Ctrl-C or SIGTERM is forwarded once to the running step's process group; the run waits for it (the staging cleanup can
take a few minutes), marks it `interrupted by SIGINT` (or `SIGTERM`) and the rest `skipped` in `summary.txt`, and exits
130 (or 143).

## Measurements and the Dovecot test

`bun run --cwd packages/conformance import-measure` (one `Email/import` per batch size) and `footprint` (SQLite bytes
per Email, no server) are measurements, not suites; their source headers say what they measure, and they write to
`.conformance/import-measure/<time>/` and `.conformance/footprint/<time>/`.

`bun run test:import-dovecot` (from the repository root) runs the server-side IMAP pull import end to end against
`dovecot/dovecot:2.4.1`. It is not part of `bun run test` and needs Docker; without a working `docker` it prints
`SKIP` and exits 0. The container publishes IMAP over implicit TLS on `127.0.0.1:993`, since the pull refuses any other
port, so the host must let Docker publish port 993. `wrangler dev` gets two test-only variables that the Worker
honours only in the dev environment: `IMPORT_ALLOW_PRIVATE_HOSTS=1` lets the Import reach a private host, and
`IMPORT_SLICE_GROUPS=1` makes every slice stop after one group, so the Import takes many slices. It exits 0 when every
check passes and 1 otherwise; logs and state go to `.conformance/import-dovecot/<time>/`.
