# Upgrading a deployment

How an Operator moves a deployment to a new release. Cubby is alpha: before 1.0 a minor version may break
compatibility, and each release's section in [CHANGELOG.md](../CHANGELOG.md) says what changed. The CLI's flags,
the configuration and the stored schemas may change during 0.x without a compatibility path; the protocols and the
MCP tools are the contract ([building.md](building.md), "Stability").

## From a checkout

1. Fetch the release and check it out:

   ```sh
   git fetch --tags origin
   git checkout v<version>
   bun install
   ```

   Your overlay, `packages/worker/environments/<env>.jsonc`, is gitignored and stays as it is.
2. Read the release's section in `CHANGELOG.md`, and the sections of every release you are skipping, for anything
   that asks for a step of yours.
3. Deploy, at a quiet hour:

   ```sh
   bun run deploy --env <env>
   ```

   It uses only the CLI profile named `<env>`, renders `environments/<env>.wrangler.jsonc` from the overlay, then runs
   each step after the previous one succeeded: `bun run typecheck` and `bun run test`, `wrangler deploy`, a check that
   the server's `deployment.environment` equals `<env>`, the version record (`POST /admin/worker-versions`, retried
   for up to 15 minutes while old isolates answer), `deployment.version`, and `cubby doctor`. Exit 0 means deployed,
   recorded and healthy; 1 means nothing was released; 8 deployed but doctor is unhealthy; 9 live but a later step
   failed. The full table is in [packages/cli/README.md](../packages/cli/README.md), "Deploy and rollback".

   There is no drain. In-flight requests get the platform's 30 s, WebSockets are disconnected, and clients
   reconnect.
4. `bun run deploy` does not deploy the IMAP bridge Worker. If you run public IMAP and SMTP through the relay,
   deploy the bridge from the same checkout with
   `bunx wrangler deploy -c environments/<env>.bridge.wrangler.jsonc` in `packages/worker`. The bridge is its own
   Worker, built from `src/imap/bridge.ts` and the preamble module it imports, and it reaches the Cubby Worker through
   a service binding, which always calls the live version. So it needs a redeploy only when a release changes those
   files or `wrangler.bridge.jsonc` (`git diff <old tag> <new tag> -- packages/worker/src/imap/bridge.ts
   packages/worker/src/mail-session/preamble.ts packages/worker/wrangler.bridge.jsonc`); redeploying it anyway is
   harmless.

### Migrations

There is no migration step. Each Durable Object (the Directory, each Account, each Push hub) runs its pending
migrations itself when it first wakes after the deploy: an Account in its first request, delivery or alarm, before it
serves anything. Each
migration is built to fit that one wake, and a rewrite of many rows runs afterwards as a job, a page per alarm
([ADR 0052](adr/0052-a-migration-fits-a-wake.md)). Accounts that are never used stay at their old version until they
are. An Account that cannot finish its migration answers 503 and raises `accountMigrationStuck` from its third wake;
[ops/account-migration-stuck.md](ops/account-migration-stuck.md) is the runbook.

### Rollback

```sh
bun run deploy --env <env> --rollback '<Worker version id>'
```

It refuses when the current or target version has no record, and when any Durable Object's schema version differs
between the two: migrations are forward-only, so a release that adds a migration cannot be rolled back past, and the
way out is a release that fixes forward. Within one schema it runs `wrangler rollback`, checks the version Wrangler
reports, sets `deployment.version` and runs doctor. The schema check is in this command only: a rollback from the
Cloudflare dashboard or a bare `wrangler rollback` does not make it. A rollback to a Worker that lacks a job kind
the newer one queued leaves that job failing until a roll forward ([ADR 0052](adr/0052-a-migration-fits-a-wake.md),
Consequences).

## From the Deploy button

The button clones the repository into your GitHub or GitLab account, and Workers Builds deploys your copy on each
push to the branch it watches ([install.md](install.md)). To upgrade, bring the release's commits into your copy and
push; Workers Builds runs the root `deploy` script, which under Workers Builds runs only `wrangler deploy`: no tests,
no version record and no doctor. Run `cubby doctor --env production` afterwards.

Your copy is not a fork: the button makes a new repository with one commit, "source repo import", on `main`, without
this repository's `.github/workflows/` (measured 2026-12-04). GitHub's "Sync fork" is therefore not offered; pull
from `https://github.com/somus/cubby` into a local clone of your copy and push. Your copy's `wrangler.jsonc` differs
from this repository's in what the form wrote (`DIRECTORY_LOCATION_HINT`, any renamed resource), so expect to keep
your side of that file when a release changes it. **Unverified**: an upgrade done this way, and which branch Workers
Builds watches when a copy has more than one; check it at Workers & Pages > cubby > Settings > Builds.

Migrations run on first wake as above. `bun run deploy --rollback` needs the version records that
`bun run deploy` writes and Workers Builds does not, so a deployment updated through Workers Builds has no
schema-checked rollback; moving it to
the checkout path is described in [install.md](install.md), "Your own environments".

## The `cubby` binary

Download the new release's archive and `SHA256SUMS`, check and unpack them as in
[packages/cli/README.md](../packages/cli/README.md), "Install", and replace the old binary. `cubby --version` reports
the release. Use the binary of the release the deployment runs: the CLI's commands and the admin API may change
together during 0.x.

## The relay

A release binary carries the relay (`relay.js` and `compose.yaml`) of its release; from a checkout, `relay deploy`
builds `relay.js` from `packages/relay`. To update the relay on its host, run the same command again:

```sh
cubby relay deploy --ssh <user@host>
```

Without `--mail-host` it keeps the host's routes and ships the new files. A changed file recreates both containers,
which closes open IMAP and SMTP sessions, so run it at a quiet hour; the certificates are kept. A rerun with nothing
changed writes nothing ([ops/go-live.md](ops/go-live.md), step 4).
