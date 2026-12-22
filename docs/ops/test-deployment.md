# A test deployment

A test deployment is a second deployment, beside production, to test releases, run the client checklists
(`docs/checklists/`) and run `bun run nightly` against. It is an environment named `staging` (`docs/install.md`, "Your
own environments"): `ENVIRONMENT` is `staging` and `OUTBOUND_RECIPIENT_SCOPE` is `own-domains`, the outbound sandbox
below. The conformance harness's `--target staging` refuses any other deployment.

This page uses `staging.example.com` as the test Domain, `mail.staging.example.com` as its canonical JMAP and API host
(the Worker's Custom Domain) and `imap.staging.example.com` as its mail host. Record your own names, ids and where
each secret is kept outside the repository ([inventory-template.md](inventory-template.md)); the teardown needs them.

## Choices

- **The Domain.** A subdomain of a zone you already have is enough. A subdomain Domain is routed by one Email Routing
  rule per Address, never by the zone catch-all
  ([ADR 0017](../adr/0017-subdomain-domains-route-by-address-rules.md)), so it leaves the apex's mail alone. Email
  Routing's `support_subaddress` is zone-wide. With it off, plus-addressed mail to a `rules` Domain is refused. Turning
  it on changes every routing rule in the zone, production's included.
- **The account.** The same Cloudflare account as production works; every resource name carries the environment
  (`cubby-staging`, `cubby-staging-*` queues, the `cubby_staging` dataset). Pin `account_id` in the environment so a
  deploy without `CLOUDFLARE_ACCOUNT_ID` fails rather than falling back to the OAuth login's account.
- **Placement.** Put the bucket, the Directory (`DIRECTORY_LOCATION_HINT`) and the test Users (`--location`) in the
  region your own network enters Cloudflare at (`packages/cli/README.md`, "Placement and routing"). Measurements taken
  against it are then not a region away.

## Setup

1. **Two API tokens**, both user tokens: the server's token check calls `/user/tokens/verify`, which an account-owned
   token fails. Limit both to the account and the zone.

   | Token | Permissions |
   | --- | --- |
   | CLI and wrangler (`setup infra`, `doctor`, deploys) | Account: Workers Scripts Write, Workers R2 Storage Write, Queues Write, Access: Apps and Policies Read, Account Analytics Read, Email Sending Read and Write, Workers Tail Read, Workers Observability Read. Zone: Zone Read, Zone Settings Read, DNS Write, Workers Routes Write, Email Routing Rules Write |
   | The Worker's `CLOUDFLARE_API_TOKEN` secret | Account: Email Sending Read and Write, Account Analytics Read, Queues Write (event subscriptions). Zone: Zone Read, Zone Settings Write, DNS Write, Email Routing Rules Write, Workers Routes Write |

2. **The environment** in its overlay, `packages/worker/environments/staging.jsonc` (`docs/install.md`, "Your own
   environments"): its `account_id`, the Custom Domain route (`mail.staging.example.com`), and in `vars`
   `DIRECTORY_LOCATION_HINT` and `"OUTBOUND_RECIPIENT_SCOPE": "own-domains"`.
3. **The infrastructure and the first deploy**, as for any environment (`packages/cli/README.md`, "First deploy"):

   1. `cubby setup infra --env staging --location <hint>`. Add `--replica-bucket cubby-staging-<region>` for the
      replica ([ADR 0041](../adr/0041-the-replica-is-written-by-the-blob-delete.md)).
   2. `bun run wrangler:config --env staging`.
   3. `bunx wrangler deploy -c environments/staging.wrangler.jsonc` from `packages/worker`.
   4. The Worker secrets (`INTERNAL_MARKER`, `CLOUDFLARE_API_TOKEN`, `BACKUP_KEY`, `BOOTSTRAP_TOKEN`).
   5. `cubby setup --save-profile staging`.

   Delete `BOOTSTRAP_TOKEN` from the Worker once setup has spent it
   (`bunx wrangler secret delete BOOTSTRAP_TOKEN -c environments/staging.wrangler.jsonc`). `BACKUP_KEY` is the only
   way to read the deployment's backups: keep a second copy of it.
4. **The Domain**: `cubby domain add staging.example.com --apply`, then `cubby doctor --env staging`. A Domain with no
   A, AAAA or CNAME record of its own gets a proxied placeholder record, so the Worker route answers
   `https://staging.example.com/.well-known/jmap` directly. A resolver that cached the name before it existed may
   need its negative answer to expire.
5. **Test Users**: two, for example `alice@staging.example.com` and `bob@staging.example.com`, each with an app
   password, so checklists and canaries can mail between them inside the sandbox. Wait a few minutes after creating
   an Address before mailing it. Its routing rule takes one to two minutes, and sends before then bounce and count
   toward the sender's bounce rate.
6. **IMAP and SMTP**, if the release touches them: the bridge Worker and the mail host as in [go-live.md](go-live.md).
   One relay can serve production's and the test deployment's mail hosts, chosen by the TLS server name.

A Worker Custom Domain that was just created refuses TLS for roughly 20 s to a few minutes, until its certificate is
issued. This was seen on every Custom Domain recreated on 2026-11-30. A `curl` or doctor run in that window fails the
handshake.

## The session

The runbooks in this directory assume these variables and a CLI profile per environment. The profile lives in
`~/.config/cubby/profiles.json` (mode `0600`, never committed) and should hold no password. Its `tokenCommand` reads
the Operator's app password from wherever you keep secrets (`packages/cli/README.md`, "Credentials and output").

```sh
export CLOUDFLARE_ACCOUNT_ID=<account id>
export CLOUDFLARE_API_TOKEN=<the CLI token, read from your secret store>
export CUBBY_ACCESS_APPLICATION_ID=<the Access application's id, if human login is set up>
cubby() { bun run packages/cli/src/index.ts --profile staging "$@"; }
api() { curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' "$@"; }
CF=https://api.cloudflare.com/client/v4 A=$CLOUDFLARE_ACCOUNT_ID Z=<zone id>
```

`CUBBY_URL` and `CUBBY_TOKEN`, both set, override the profile for ordinary commands.

## Outbound sandbox and test runs

With `OUTBOUND_RECIPIENT_SCOPE=own-domains` the Worker refuses, before any send, every recipient outside its Domains.
`GET /admin/settings` reports it as `deployment.outboundRecipientScope`.

### Refused recipients

A refused recipient shows in the EmailSubmission's `deliveryStatus` as `delivered: "no"`,
`smtpReply: "550 5.7.1 Recipient outside the outbound sandbox (E_RECIPIENT_OUTSIDE_SANDBOX)"`.

A refused recipient of an invitation or reply from CalendarEvent/set shows on the event's participant as
`scheduleStatus: ["5.3"]`. A successful send writes no status, so the 5.3 stays until a client's change removes it,
for example by replacing `participants`. It stays even after the recipient is allowed and a later message reaches
them.

### Allowlist secrets

The Directory's alert mail goes to the Operator's External identity, which is outside the Domain. Under the sandbox
it is sent only when that address is listed in the Worker secret `OUTBOUND_ALERT_RECIPIENTS` (exact addresses, comma
separated). Otherwise it is dropped and logged at error level as `alertMailOutsideSandbox`. The list covers alert mail
only.

For live interop tests, such as calendar invitations to a Gmail account, the secret `OUTBOUND_TEST_RECIPIENTS` lets
any send reach a listed address. Every other recipient outside the Domain is still refused. Delete the secret once the
test is done.

Production has no sandbox, so neither secret has an effect there. Set them from `packages/worker`:

```sh
printf '%s' 'owner@example.net' | bunx wrangler secret put OUTBOUND_ALERT_RECIPIENTS -c environments/staging.wrangler.jsonc
printf '%s' 'tester@example.com' | bunx wrangler secret put OUTBOUND_TEST_RECIPIENTS -c environments/staging.wrangler.jsonc
bunx wrangler secret delete OUTBOUND_TEST_RECIPIENTS -c environments/staging.wrangler.jsonc
```

`GET /admin/settings` then reports `deployment.outboundAlertAllowlist` and `deployment.outboundTestAllowlist` as
booleans, never the addresses.

A `wrangler secret put` deploys a new Worker version. An Account DO that is already running can keep serving the
previous version, with the old secret value, for a while. Measured 2026-10-24: a send job 9 s after the change still
used the old value and refused the newly listed address. Before sending, confirm in Workers Logs that the Account DO's
lines carry the new version id.

## Header canary

Email Sending documents a header allowlist for raw sends that it did not enforce when measured (ADR 0009). SMTP
clients add headers that are neither listed nor `X-`. Once a day, send the canary between two test Users:

```sh
cubby account canary-headers --id <account id> --from alice@staging.example.com --to bob@staging.example.com
```

The command refuses an address outside the deployment's Domains. It sends `User-Agent`,
`Disposition-Notification-To`, `Autocrypt`, `Openpgp`, `Content-Language` and `TLS-Required: No` through the ordinary
send path. It then waits up to two minutes for the provider's answer and prints it.

It exits non-zero when Email Sending refused the headers (`E_HEADER_NOT_ALLOWED`), and with `canaryPending` when no
answer came in time. The refusal also raises doctor's `headerNotAllowed` alert for 24 hours.

Check on the received copy, in the recipient's Inbox, that every header arrived.

## The nightly run

`bun run nightly` (`packages/conformance/README.md`, "The nightly run" and "The staging target") needs:

- The `staging` CLI profile (or the one `CUBBY_STAGING_PROFILE` names) holding an Operator app password, and
  `CUBBY_STAGING_DOMAIN` when the deployment has more than one `ready` Domain.
- The sandbox on, and `mail.host` set with `imap.enabled` and `smtp.enabled` on, for the smtp and imaptest steps.
- The suites' toolchains and Docker (`packages/conformance/README.md`, "Prerequisites").

### What each run creates

Each run makes its own Users and Shared Accounts, `ct-<time>-<random>-…`, each User with a transient routing rule. It
also makes an Operator app password labelled `ct-<time>-<random>-operator`. It erases and revokes them at the end, and
never touches the Operator or your test Users.

Each run first sweeps the leftovers of runs that started more than six hours ago. To remove them by hand, find them by
the `ct-` prefix:

- Users: `GET /admin/users`, then `DELETE /admin/users/<id>` with `{"eraseAfterMs":0}`.
- Shared Accounts (`ct-…-shared`): `GET /admin/accounts`, then `DELETE /admin/accounts/<id>` with
  `{"eraseAfterMs":0}`. One already deleted with the default 30-day window needs
  `POST /admin/accounts/<id>/undelete` first.
- The Operator's app passwords labelled `ct-…`: `GET /admin/app-passwords?userId=<Operator id>`, then
  `DELETE /admin/app-passwords/<id>`.

Erasure removes each Address and its routing rule.

## Redeploy

From `packages/cli`, with the session above: `bun run deploy --env staging`. The script (`packages/cli/README.md`,
"Deploy and rollback"):

1. runs typecheck and the tests;
2. runs `wrangler deploy`;
3. checks that the server reports `deployment.environment` = `staging`;
4. records the version once the new build answers;
5. sets `deployment.version`;
6. runs doctor.

By hand, when the script cannot run, from the repository root:

```sh
H=(-H "Authorization: Bearer $CUBBY_TOKEN" -H 'Content-Type: application/json')
bun run typecheck && bun run test
bun run wrangler:config --env staging
(cd packages/worker && bunx wrangler deploy -c environments/staging.wrangler.jsonc)   # note the "Current Version ID"
V=<version id>
curl -s "${H[@]}" "$CUBBY_URL/admin/settings" | jq -e '."deployment.environment" == "staging"'
# Old isolates answer with their own version for a while: repeat until the answer names V, each time with a fresh
# Idempotency-Key.
for i in $(seq 180); do
  got=$(curl -s -X POST "${H[@]}" -H "Idempotency-Key: $(uuidgen)" "$CUBBY_URL/admin/worker-versions" \
    -d "{\"version\":\"$V\"}" | jq -r .version)
  [ "$got" = "$V" ] && break; sleep 5
done; [ "$got" = "$V" ] || echo "version $V was not recorded"
curl -s -X PATCH "${H[@]}" -H "Idempotency-Key: $(uuidgen)" "$CUBBY_URL/admin/settings" \
  -d "{\"deployment.version\":\"$V\"}"
bun run packages/cli/src/index.ts doctor --env staging
```

## Teardown

`cubby domain remove` answers 409 `domainInUse` while the Domain has Addresses, and the Operator's last Personal
Address cannot be deleted. A teardown therefore deletes each resource by the id you recorded, in the order below.

Before each delete, `GET` the same path and check that the name is the test deployment's. Never delete a record, rule
or setting of the zone apex or of another deployment.

1. **The Domain's discovery records**:

   - its Worker routes (`/.well-known/jmap*`, `autoconfig/*`, `carddav*`, `caldav*`) with
     `api -X DELETE $CF/zones/$Z/workers/routes/<id>`;
   - its SRV records and placeholder with `api -X DELETE $CF/zones/$Z/dns_records/<id>`.

2. **The Email Routing rules** named `cubby[cubby-staging]: …`, and only those. List them from every page:

   ```sh
   p=1; while r=$(api "$CF/zones/$Z/email/routing/rules?page=$p&per_page=50"); do echo "$r" | jq -r '.result[] | select(.name | startswith("cubby[cubby-staging]: ")) | "\(.id) \(.name)"'; [ "$(echo "$r" | jq '.result | length')" -lt 50 ] && break; p=$((p+1)); done
   ```

   Then `api -X DELETE $CF/zones/$Z/email/routing/rules/<id>` for each. The zone catch-all and every other rule stay.
3. **The Email Sending event subscription**:
   `api -X DELETE $CF/accounts/$A/event_subscriptions/subscriptions/<id>`.
4. **The Email Sending subdomain**, only when the deployment is not coming back (a recreation keeps it, with its DNS):
   `api -X DELETE $CF/zones/$Z/email/sending/subdomains/<id>`.
5. **The queue consumers**: a Worker that consumes a queue cannot be deleted, and a queue a Worker binds cannot be
   deleted. For each queue, `api $CF/accounts/$A/queues/<queue id>` names its consumer (`consumers[].consumer_id`).
   Delete it with `api -X DELETE $CF/accounts/$A/queues/<queue id>/consumers/<consumer id>`.
6. **The bridge, then the Worker**, with their Durable Objects and Custom Domains:
   `api -X DELETE "$CF/accounts/$A/workers/scripts/cubby-staging-imap-bridge?force=true"`, then the same for
   `cubby-staging`.

   `wrangler delete -c environments/staging.wrangler.jsonc` sends the same request. It also makes a KV permission
   check the token lacks, and reports an error although the Worker is gone. `GET` the script to confirm (404). If a
   Custom Domain survives, `api -X DELETE $CF/accounts/$A/workers/domains/<id>`.
7. **The queues**, now unbound: `api -X DELETE $CF/accounts/$A/queues/<queue id>`.
8. Only when the deployment is not coming back, **its remaining DNS records** by id:

   - the mail host's A record;
   - the Domain's MX and SPF records;
   - the `cf-bounce`, DKIM and DMARC records, if deleting the sending subdomain left them.

   Never call `DELETE /zones/$Z/email/routing/dns`, which disables Email Routing for the whole zone.

   If Email Routing has locked the subdomain's MX or SPF records and the DNS API refuses the delete, unlock them for
   the subdomain only. Use the Worker token (the CLI token has Zone Settings Read only):
   `api -X PATCH $CF/zones/$Z/email/routing/dns -d '{"name":"staging.example.com"}'`. Then delete them again.
9. **Subaddressing**: leave `support_subaddress` on while any other Domain in the zone relies on it.
10. **The buckets**: empty each (`wrangler r2 object delete`, or a lifecycle rule that expires everything) until it
    lists nothing, then `bunx wrangler r2 bucket delete <bucket>`. A bucket can still answer 409 "not empty" after
    every object and multipart upload is gone (seen 2026-11-30). In that case, leave a clear-everything lifecycle rule
    on it and retry later.
11. Only when the deployment is not coming back: **its Access application and policy**, then the two tokens, the
    profile in `profiles.json` and the stored secrets. Of the two tokens, the CLI token goes last, since every step
    above uses it.

On a shared relay, remove only the test mail host's entry from its `routes.json`. The Analytics Engine dataset cannot
be deleted; its points expire after 90 days.
