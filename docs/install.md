[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/somus/cubby)

# Installing Cubby

Cubby runs in your own Cloudflare account. There are two ways in: the Deploy to Cloudflare button above, then the
released `cubby` binary to finish setup, or a checkout of this repository. Both end with a Domain that receives
mail, a User who can sign in, and a CLI profile for administration.

A step marked **unverified** has not been run against a real Cloudflare account in that form. On the button path,
the button's form, the build and the first deploy were run on 2026-12-04 from the public repository, with the
resources renamed because the account already held a deployment; the steps after it (3 to 10) have been run only on
the checkout path, the one the maintainers' own deployments were set up with.

## Before either path

### Cloudflare plan and products

| Need | Why | Source |
| --- | --- | --- |
| Workers Paid | The Worker sets `limits.cpu_ms` to 300,000 and `subrequests` to 1,000,000; the CPU limit can be raised only on Workers Paid and Free allows 50 subrequests. Email Sending on Free sends only to verified addresses | [Limits](https://developers.cloudflare.com/workers/platform/limits/), [Wrangler `limits`](https://developers.cloudflare.com/workers/wrangler/configuration/#limits), [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/) |
| A domain on Cloudflare DNS | Email Routing, the Custom Domain and the Access application all need an active zone in the account | [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), [Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) |
| Workers Analytics Engine, enabled | The `METRICS` binding; without it the first deploy fails with code 10089 ("You need to enable Analytics Engine") | Measured on staging; enable it at `https://dash.cloudflare.com/<account id>/workers/analytics-engine` |
| Email Sending, enabled on the account | Outbound mail; `cubby doctor` reports a problem until it is | `packages/cli/README.md` |
| Cloudflare Zero Trust (the free plan is enough for a few people) | Humans sign in through an Access application ([ADR 0006](adr/0006-human-login-through-cloudflare-access.md)) | [Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) |

Durable Objects (SQLite), R2, Queues, Email Routing and Cron Triggers come with the account and need no switch.

### The `cubby` binary

Download it from the [releases](https://github.com/somus/cubby/releases) as `packages/cli/README.md` ("Install")
describes, or run `bun run packages/cli/src/index.ts` from a checkout in its place.

### Two API tokens

Both are **user** tokens (My Profile > API Tokens), limited to your account and the mail zone: the server checks the
Worker's token with `/user/tokens/verify`, which an account-owned token fails, and OAuth tokens from wrangler or the
cf CLI are not accepted by the Email Sending API. These are the sets the maintainers' staging tokens carry.

The **Worker token** becomes the Worker's `CLOUDFLARE_API_TOKEN` secret, for Domain setup, routing, sending and the
metrics views:

| Scope | Permissions |
| --- | --- |
| Account | Email Sending Read and Write; Account Analytics Read; Queues Write (the Email Sending event subscription) |
| Zone | Zone Read; Zone Settings Read and Write; DNS Read and Write; Email Routing Rules Read and Write; Workers Routes Write |

The **Operator token** stays on your machine, for `cubby setup infra` and `cubby doctor`, and on the checkout path
for wrangler:

| Scope | Permissions |
| --- | --- |
| Account | Workers Scripts Write; Workers R2 Storage Write; Queues Write; Access: Apps and Policies Read; Account Analytics Read; Email Sending Read and Write; Workers Tail Read; Workers Observability Read |
| Zone | Zone Read; Zone Settings Read; DNS Write; Workers Routes Write; Email Routing Rules Write |

### Secrets

Generate each with `openssl rand -base64 32` and keep it in a password manager:

| Secret | What it is |
| --- | --- |
| `INTERNAL_MARKER` | Marks calls between the Worker's own parts, and keys the address HMACs in logs |
| `BACKUP_KEY` | A base64 256-bit key that encrypts the Directory backups; a backup cannot be read without it |
| `BOOTSTRAP_TOKEN` | Authorizes `cubby setup`, once; delete it afterwards |
| `CLOUDFLARE_API_TOKEN` | The Worker token above |

Optional, set later with `wrangler secret put` or the dashboard: `IMAP_PREAMBLE_SECRET` for public IMAP and SMTP
([ops/imap.md](ops/imap.md)), `ALERT_WEBHOOK_URL` for alerts, `DQS_KEY` for Spamhaus DQS.

### Choices fixed at the first deploy

- **The Directory's region**, `DIRECTORY_LOCATION_HINT`: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`,
  `apac-se`, `oc`, `afr` or `me`, nearest your users. The first cron tick, within five minutes of the first deploy,
  creates the Directory there, and only a Directory switch moves it
  ([ADR 0002](adr/0002-single-directory-durable-object.md), [ops/directory-switch.md](ops/directory-switch.md)).
- **The bucket's R2 location**, the same region (R2 has `apac`, `eeur`, `enam`, `weur`, `wnam` and `oc`; pick the
  nearest for the others). A bucket's location is fixed when it is created; moving is
  [ops/bucket-move.md](ops/bucket-move.md).
- **The hosts**: the mail Domain (for example `example.com`) and the canonical host the Worker answers on (for
  example `mail.example.com`, a name of its own in the zone).

## Path 1: Deploy button and the cubby binary

The button copies this repository into your GitHub or GitLab account, provisions what the root `wrangler.jsonc`
binds and deploys it with Workers Builds, which then redeploys on every push to your copy. That config is
environment `production`, Worker `cubby`, with no route, so the Worker starts on `workers.dev`. The resource names
it proposes (`cubby-production`, `cubby-production-delivery-retry` and the other queues, the dataset
`cubby_production`) are the names `cubby setup infra --env production` and `cubby doctor` look for: keep them, and
keep the Worker name. The form rewrites a renamed queue everywhere but in a consumer's `dead_letter_queue`, which
keeps the name in this repository (measured 2026-12-04): a renamed deployment dead-letters into
`cubby-production-delivery-dlq` and `cubby-production-send-events-dlq`, which then do not exist or belong to another
deployment. If the account already has a Cubby deployment, the form selects its bucket and queues: do not deploy a
second one over them.

1. Do everything in "Before either path".
2. Press the button. Its form asks for a Git account (the first time, it installs Cloudflare's GitHub App, which
   needs access to at least one repository of yours), a project name, the R2 bucket and the five queues, the four
   secrets, `DIRECTORY_LOCATION_HINT` and `ENVIRONMENT`, and the build, deploy and preview commands. In it:
   - leave the project name `cubby` and `ENVIRONMENT` `production`, and let it create the bucket and each queue
     under the name it proposes.
   - for the bucket, choose the location hint of your region. The bucket is created there (measured: `WEUR` chosen,
     `WEUR` created).
   - set `DIRECTORY_LOCATION_HINT` to your region. The form writes it into your copy's `wrangler.jsonc`.
   - fill the four secrets. The form takes their names from `.dev.vars.example`, whose values are empty on purpose:
     an empty `BOOTSTRAP_TOKEN` keeps setup closed.
   - keep the deploy command it proposes, `bun run deploy`: under Workers Builds and with no arguments it runs
     `wrangler deploy` on the root `wrangler.jsonc` and nothing else. The build command stays empty.
   - preview builds are on by default, with `npx wrangler preview`; turn them off unless you want a preview of
     every branch you push.

   The build installs the Bun and Node this repository pins and deploys in about a minute. The dashboard's build
   log stopped updating at the deploy command although the deploy had finished (seen 2026-12-04): look at the
   Worker's Deployments for the result. The Worker then answers 401 on its `workers.dev` name.
3. Add the Custom Domain: Workers & Pages > cubby > Settings > Domains & Routes > Add > Custom Domain, enter
   `mail.example.com`. Its certificate takes a minute or two.
4. Create the Access application: Zero Trust > Access controls > Applications > Create new application >
   Self-hosted and private > Add public hostname, domain `mail.example.com`, path `auth/login`, with a policy that
   allows your own email address. Note its **Application Audience (AUD) Tag** (Edit > Additional settings), its
   application id (in the URL of its page), and your team name: the certs URL is
   `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`.
5. Note the account id (Workers & Pages overview) and the id of the queue `cubby-production-send-events`
   (Storage and databases > Queues; **unverified** location of the id on that page).
6. Reconcile what the button made, with the Operator token. This adds the R2 lifecycle rules and the 14-day queue
   retention the button does not set, and creates any queue it did not create:

   ```sh
   export CLOUDFLARE_API_TOKEN=<Operator token> CLOUDFLARE_ACCOUNT_ID=<account id>
   export CUBBY_ACCESS_APPLICATION_ID=<Access application id>
   cubby setup infra --env production --location <R2 region>
   ```

   `--location` cannot move a bucket the button already created; the button places it where its form's location
   hint says.
   `cubby doctor` warns when the bucket's location differs from `DIRECTORY_LOCATION_HINT`.
7. Bootstrap, which creates your User at `--address`, records the Access settings and plans the first Domain:

   ```sh
   CUBBY_URL=https://mail.example.com BOOTSTRAP_TOKEN=<bootstrap token> cubby setup \
     --domain example.com --address you@example.com --canonical-host mail.example.com \
     --access-audience <AUD tag> --access-certs-url https://<team>.cloudflareaccess.com/cdn-cgi/access/certs \
     --cloudflare-account-id <account id> --worker-name cubby --send-events-queue-id <queue id> \
     --save-profile production
   ```

   It prints the first app password once and saves it as the CLI profile `production`. `--external-identity` sets
   the email Access signs you in with, when it is not `--address`.
8. Apply the Domain: `cubby domain add example.com --apply`. It creates the routing, sending and discovery records
   Cubby owns and never touches others ([ADR 0017](adr/0017-subdomain-domains-route-by-address-rules.md)); rerun it
   until the Domain is `ready`.
9. `cubby doctor --env production` until it reports healthy.
10. Delete `BOOTSTRAP_TOKEN`: Workers & Pages > cubby > Settings > Variables and Secrets.
11. Continue at "First User and client".

To update, pull this repository's changes into your copy; Workers Builds deploys each push. The `bun run deploy`
release flow (tests, version record, doctor) is the checkout path's.

## Path 2: From a checkout

1. Do everything in "Before either path". Then `git clone https://github.com/somus/cubby && cd cubby && bun install`.
2. Write your environment's overlay, `packages/worker/environments/<env>.jsonc` (see "Your own environments"). The
   name is lowercase letters, never `dev`; `production` is the usual one.
3. Create the bucket in your region, the queues, the lifecycle rules and the retention, with the Operator token and
   `CLOUDFLARE_ACCOUNT_ID` and `CUBBY_ACCESS_APPLICATION_ID` exported as in path 1 (create the Access application,
   path 1 step 4, first):

   ```sh
   bun run packages/cli/src/index.ts setup infra --env <env> --location <R2 region>
   ```

4. Render the configs and deploy the first time with the secrets in one step, from a file only you can read:

   ```sh
   bun run wrangler:config --env <env>
   cd packages/worker
   bunx wrangler deploy -c environments/<env>.wrangler.jsonc --secrets-file <path to a .env file of the four secrets>
   ```

   Delete the secrets file afterwards. The overlay's `routes` create the Custom Domain.
5. Bootstrap as in path 1 step 7, with `--worker-name` your overlay's `name` and `--save-profile <env>`.
6. `cubby domain add <domain> --apply`, then `cubby doctor --env <env>`.
7. `bunx wrangler secret delete BOOTSTRAP_TOKEN -c environments/<env>.wrangler.jsonc`.
8. Every later release: `bun run deploy --env <env>` (`packages/cli/README.md`, "Deploy and rollback").

## Your own environments

An Operator keeps what is theirs (account, routes, names, region, rate limit namespaces) out of the repository, in a
gitignored overlay on the local `packages/worker/wrangler.jsonc`. Every binding stays in that file; the overlay only
changes or adds. `bun run wrangler:config --env <env>` and `bun run deploy --env <env>` render
`environments/<env>.wrangler.jsonc` and `environments/<env>.bridge.wrangler.jsonc` from it, with the queue, bucket
and dataset names `cubby-<env>` that `setup infra --env <env>` provisions. `packages/worker/README.md` ("Wrangler
configs") has the merge rules. Keep the overlay somewhere durable too: it is the only copy of those settings.

```jsonc
// packages/worker/environments/production.jsonc
{
  "name": "cubby",
  "account_id": "<account id>",
  "vars": { "DIRECTORY_LOCATION_HINT": "weur" },
  "routes": [{ "pattern": "mail.example.com", "custom_domain": true }],
  "workers_dev": false,
  "preview_urls": false,
  // Optional: the blob replica, created by `setup infra --replica-bucket cubby-production-eeur` (ADR 0041).
  "r2_buckets": [{ "binding": "MAIL_REPLICA", "bucket_name": "cubby-production-eeur" }],
  // Rate limit namespace ids are unique per account: give a second environment on the same account its own.
  "unsafe": { "bindings": [{ "name": "AUTH_LIMIT", "namespace_id": "1003" }] },
  // The bridge Worker for public IMAP and SMTP through the relay (ops/go-live.md).
  "bridge": { "routes": [{ "pattern": "imap-bridge.example.com", "custom_domain": true }] },
}
```

A deployment made with the button can move to this path: an overlay with `"name": "cubby"` and no `routes` (the
Custom Domain added in the dashboard stays; **unverified**) deploys the same Worker. Disconnect Workers Builds first,
or both will deploy it.

Run every other wrangler command against the rendered file: `bunx wrangler tail -c environments/<env>.wrangler.jsonc`,
`bunx wrangler secret put <NAME> -c environments/<env>.wrangler.jsonc`.

## First User and client

`cubby setup` made your own User. Mail to its address arrives once the Domain is `ready`; a new Address on a Domain
below its zone's apex routes one to two minutes after it is created, and bounces until then (ADR 0017).

1. Add other people: `cubby user create alice@example.com --display-name "Alice"` (`--location <region>` when you
   know where they are; `packages/cli/README.md`, "Placement and routing").
2. Give each client its own app password: `cubby user list` for the id, then
   `cubby app-password create <label> --user-id <id>`. It is printed once.
3. Connect the client: [clients.md](clients.md). JMAP, CalDAV and CardDAV work at once on `https://mail.example.com`;
   IMAP and SMTP submission need one of the next two sections.
4. Send a message to the new address from another provider and check that it arrives, then reply.

## Public IMAP and SMTP submission

- Through a TLS relay on any small VPS: [ops/go-live.md](ops/go-live.md). Its bridge Worker is the overlay's
  `bridge`, deployed with `bunx wrangler deploy -c environments/<env>.bridge.wrangler.jsonc` from `packages/worker`.
  The button does not deploy it.
- Through Cloudflare Spectrum on an Enterprise plan, without a relay: [ops/spectrum.md](ops/spectrum.md).

## What the button cannot do

What the button provisions and what is left is recorded here from Cloudflare's documentation as of 2026-12-03
([Deploy to Cloudflare buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/),
[Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)):

- It provisions R2 buckets, Durable Objects and Queues, and prompts for `vars` and for the secrets in
  `.dev.vars.example`. It does not list Analytics Engine, rate limits or `send_email` among what it provisions: the
  dataset is created by the first write, and the other two need no resource. Measured on 2026-12-04: the
  `unsafe` rate limit bindings deploy as written, the queues are created with 4 days' retention until `setup infra`
  sets 14, and a consumer's `dead_letter_queue` keeps the name in this repository even when its queue was renamed in
  the form.
- It does not enable Analytics Engine or Email Sending, create the Access application, add the Custom Domain, set
  R2 lifecycle rules or queue retention, or set up the Domain: those are the steps above.
- It treats a subdirectory URL as the whole repository, so the Worker in `packages/worker` cannot be deployed from
  one (its workspace packages would be missing). The button therefore points at the repository root, whose
  `wrangler.jsonc` is rendered from `packages/worker/wrangler.jsonc`.
- It does not deploy the IMAP bridge: one button deploys one Worker.
- It records no Worker version. `bun run deploy --rollback` needs the version record a checkout deploy writes
  (`POST /admin/worker-versions`) and refuses a version absent from it, so a button deployment has no
  schema-checked rollback, only Cloudflare's own, which does not compare Durable Object schema versions.
