# Admin HTTP API

The admin HTTP API is the routes under `/admin/*` and `/account/*` that administer a deployment: Users, Accounts,
Addresses, Domains, Grants, app passwords, settings, the audit log, backups, restores and moves. The `cubby` CLI is
their main client. This page describes what it sends and gets back, for builders who want to call them directly.

## How this page was verified

The page describes the code of 0.6.1 as read on 2026-12-07. Nothing here was run against a deployed Worker.

- **Run by hand.** Every `GET` under `/admin` and the writes marked **run** below were called with curl as the
  Operator, with the common errors. That was on 2026-12-06 against a local deployment
  (`bun run conformance --serve`, see [building.md](building.md#a-local-deployment)).
- **Covered by tests.** The answers changed since then are covered by tests and were not called by hand again. They
  are the error shape, 405, and the routes the CHANGELOG lists for 0.3.0.
- **Written from the code.** The rest, including what needs Cloudflare or Access or would end the local run:
  - the Domain writes;
  - the metrics views;
  - the Directory restore and switch;
  - `/auth/login` with a real Access JWT;
  - `/account/*` with a session token.

`packages/worker/test/admin/admin-api-doc.test.ts` reads this file. It fails when the route table, or the required
fields of a body or query table, stop matching what the Worker answers (see
[How this page is checked](#how-this-page-is-checked)).

## What you can depend on

Nothing on this page is in the contract yet. The admin API (`/admin/*`, `/account/*`) is among what
[building.md section 8](building.md#8-stability) lists as not covered: its routes, fields, response shapes and error
codes may change during 0.x. This page describes the API as it is; it does not promise it.

Build on it the way the CLI does:

- read a response by the fields you need;
- ignore fields you do not know;
- match an error on its `code`, never on its `message`.

Most likely to change, from the [roadmap](../README.md#roadmap):

- the audit log, which gains sends, moves and destroys, and has no paging over HTTP today;
- app password scopes (`allow`, enforced on every route);
- Shared Account management, planned from JMAP and MCP as well.

## Calling it

Every route is on the canonical host (the `canonicalHost` setting), for example `https://mail.example.com/admin/users`.
Placeholders below: `$CUBBY_URL` is that origin and `$CUBBY_TOKEN` an Operator's app password.

```sh
curl -s -H "Authorization: Bearer $CUBBY_TOKEN" "$CUBBY_URL/admin/users"
```

### Who may call

| Credential | How it is sent | `/admin/*` | `/account/*` |
|---|---|---|---|
| An unscoped app password | `Authorization: Bearer <secret>`, or `Basic base64(<address>:<secret>)` with one of its User's Personal Account Addresses | yes | no, 403 `forbidden` ("Session token required") |
| A scoped app password (`readOnly` or `accountIds`, [ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md), or `allow`, [ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)) | as above | no, 403 `forbidden` ("A scoped app password cannot use the admin API") | no, 403 |
| A session token from `POST /auth/login` | `Authorization: Bearer <token>` only; Basic is refused | yes | yes |
| The bootstrap token (the `BOOTSTRAP_TOKEN` secret) | `Authorization: Bearer <token>` | only `POST /admin/setup` and, on a local deployment, `POST /admin/dev/seed` | no |

What a credential may do then depends on its User:

- **An Operator** (`isOperator: true`) may call every `/admin/*` route.
- **An admin of an Account** (a Grant with the `admin` Role, or the owner of a Personal Account) may call a few routes
  on that Account only:

  - `GET /admin/accounts/:id`;
  - `PATCH /admin/accounts/:id` with the keys listed under [Accounts](#accounts);
  - the Grant routes;
  - the Address routes;
  - the Share link routes.

  The Account is the one the path names, or the record the path names (a Grant, an Address), or else the `accountId`
  of the body or the query. A list route without `accountId` is refused.

  An Address move needs an admin of both Accounts, the one that holds it and the body's. Only the owner moves or
  deletes a Personal Account's Primary Address ([ADR 0070](adr/0070-an-accounts-admins-manage-its-addresses.md)).

  Everything else is 403 `forbidden` ("This operation requires an Operator", or "Operator or Account admin permission
  is required").
- **Any User** with a session token may manage their own app passwords under `/account/app-passwords` and read
  their own external identity.

A revoked app password may still be accepted for up to 60 s by an isolate that cached it. A session token lapses
after 30 days unused; each use extends it.

### Cloudflare Access and the local deployment

The admin API does not sit behind Cloudflare Access ([ADR 0006](adr/0006-human-login-through-cloudflare-access.md)):
programs cannot complete an Access flow, so they use app passwords. Access is involved only in `POST /auth/login`,
which turns an Access JWT into a session token. The CLI uses an app password, so a broken Access setup does not lock
the Operator out.

On a local deployment (`bun run conformance --serve`) there is no Access. `POST /auth/login` answers 401, so no
session token can be made and `/account/*` cannot be used.

The Operator's app password it prints works on every `/admin/*` route; the two Users' app passwords are not Operators
and get 403. Trust its CA with `curl --cacert <ca path>`. Its bootstrap token is random and never printed, and setup
has already run, so `POST /admin/setup` is never needed there.

### Requests

- A `POST`, `PATCH` or `DELETE` body is JSON, typed `Content-Type: application/json`. Another type is 400
  `notJSON`, and so is a body with no type at all; an empty body reads as `{}`. Unparseable JSON is 400
  `invalidArguments` ("Invalid JSON"); a body past 10,000,000 bytes or the JSON value bound is the JMAP API's 413
  problem.
- A `GET` takes its arguments from the query string. A `DELETE` may carry a body (`eraseAfterMs`, the Grant check).
- A path segment is URL-decoded once: an Address in a path is the address itself
  (`/admin/addresses/team@example.com`).
- A write from a browser on another origin is 403 `forbidden` ("Cross-origin writes are refused"). That is a request
  whose `Origin` is another origin's, or whose `Sec-Fetch-Site` is neither `same-origin` nor `none`. The CLI and other
  non-browser clients send neither header and pass. There is no CORS on these routes.
- Unknown body fields are ignored, except by the settings routes, which validate every key.

### Responses

A success is JSON with the status the route lists, usually 200, 201 for a create and 202 for work the Directory's
alarm continues. Every response carries an `X-Request-Id`, which the audit log records as `requestId`.

### Errors

An error is JSON with an HTTP status, a `code` and a one-line `message`. It has `details` only when there is
something in it (the conflicts of a Domain plan, the properties an Import refused):

```json
{"code": "notFound", "message": "unknown User x1"}
{"code": "invalidProperties", "details": {"properties": ["host"]}, "message": "Invalid import: host"}
```

The admin dispatch inside the Directory and the Worker's edge before it answer the same shape. The edge answers 401
`unauthorized`, 429 `rateLimit`, 400 `notJSON`, 400 `invalidArguments` ("Invalid JSON"), 403 `forbidden`
(cross-origin, scoped password, session token required), and 503 `unavailable`.

A refusal of the Durable Object itself (a frozen Directory during a switch, a migration) is an
`application/problem+json` body (`{"detail", "status", "type": "about:blank"}`), 503 with `Retry-After: 2`.

Common codes:

| Status | Code | When |
|---|---|---|
| 400 | `invalidArguments` | A required field is missing or has the wrong type, or a query argument is missing |
| 400 | `notJSON` | The body is not typed `application/json` |
| 401 | `unauthorized` | No credential, or an unknown, revoked or expired one; carries `WWW-Authenticate: Basic realm="cubby", Bearer realm="cubby"` |
| 403 | `forbidden` | The credential's User may not do this, or a scoped password, or a cross-origin write |
| 404 | `notFound` | An unknown record (`unknown User x1`), resource (`Unknown resource x`) or action (`Unknown action x`) |
| 405 | `invalidMethod` | A method the route does not take (`PUT /admin/users`, or `GET /admin/accounts/:id/hold`: "Use POST for hold") |
| 409 | various | A state conflict: `duplicateAddress`, `alreadySetup`, `accountDisabled`, `accountNotDeleted`, `personalAccount`, `ownerGrant`, `moveInProgress`, `grantTargetMismatch`, `idempotencyMismatch`, ... |
| 429 | `rateLimit` | More than 10 failed authentications a minute from one IP; `Retry-After: 60` |
| 501, 502, 503 | `metricsNotConfigured`, `accountProtocolError`, `cloudflareUnavailable`, `unavailable` | A dependency is missing or failed; `Retry-After: 1` on a lost Durable Object call |

### Idempotency

A `POST` or `PATCH` may carry `Idempotency-Key: <any string>`. The first answer is stored for 24 hours per User and
key. The same request again (same method, path and body) gets the stored status and body back without running again.
A different request with the same key is 409 `idempotencyMismatch`.

The app password routes refuse a key with 400 `idempotencyNotSupported`, because their answer holds a secret. `DELETE`
ignores the key. **run**

Without a key nothing is deduplicated: two `POST /admin/accounts` with the same `name` make two Shared Accounts.

### Side effects

Every write that succeeds appends an audit row in the same transaction ([Audit](#audit)).

Some writes change what an Account or a Push hub must know: a Grant, an Address, a setting, a deletion. They are
written to an outbox in that transaction and pushed to them right after the answer. The alarm retries what fails.

A credential, Grant or setting change is seen at once by the isolate that answered and by others within 60 s.

## Routes

The Who column:

- **Op** is an Operator;
- **Admin** also allows an admin of the Account concerned;
- **Self** is any User with a session token;
- **Boot** is the bootstrap token.

The CLI column names the `cubby` command that calls the route.

| Method | Path | Who | CLI | Answers |
|---|---|---|---|---|
| `POST` | `/admin/setup` | Boot | `cubby setup` | 201, the first Operator and their app password |
| `POST` | `/admin/dev/seed` | Boot | `cubby dev seed` | 200, local fixtures; 403 unless `ENVIRONMENT` is `dev` |
| `POST` | `/auth/login` | Access JWT | none | 200, a session token |
| `POST` | `/auth/logout` | Self | none | 204 |
| `GET` | `/account/app-passwords` | Self | none | 200, the caller's app passwords |
| `POST` | `/account/app-passwords` | Self | none | 201, a new app password with its secret |
| `DELETE` | `/account/app-passwords/:id` | Self | none | 200, `null` |
| `GET` | `/account/external-identity` | Self | none | 200, `{externalIdentity}` |
| `GET` | `/admin/users` | Op | `user list` | 200, User[] |
| `POST` | `/admin/users` | Op | `user create` | 201, `{user, account}` |
| `GET` | `/admin/users/:id` | Op | `user get` | 200, User |
| `PATCH` | `/admin/users/:id` | Op | `user patch` | 200, User |
| `DELETE` | `/admin/users/:id` | Op | `user delete` | 200, the Personal Account, deleted |
| `GET` | `/admin/accounts` | Op | `account list` | 200, Account[] |
| `POST` | `/admin/accounts` | Op | `account create` | 201, Account (Shared) |
| `GET` | `/admin/accounts/:id` | Admin | `account get` | 200, Account |
| `PATCH` | `/admin/accounts/:id` | Admin | `account patch` | 200, Account |
| `DELETE` | `/admin/accounts/:id` | Op | `account delete` | 200, Account, deleted |
| `POST` | `/admin/accounts/:id/undelete` | Op | `account undelete` | 200, Account |
| `POST` | `/admin/accounts/:id/hold` | Op | `account hold` | 200, Account |
| `POST` | `/admin/accounts/:id/unhold` | Op | `account unhold` | 200, Account |
| `POST` | `/admin/accounts/:id/trace` | Op | `account trace on`, `off` | 200, Account |
| `GET` | `/admin/accounts/:id/trace` | Op | `account trace get` | 200, a day's trace as `application/x-ndjson` |
| `POST` | `/admin/accounts/:id/suspend` | Op | `account suspend` | 200, Account |
| `POST` | `/admin/accounts/:id/unsuspend` | Op | `account unsuspend` | 200, Account |
| `POST` | `/admin/accounts/:id/import/start` | Op | `account import start` | 201, the Import |
| `POST` | `/admin/accounts/:id/import/status` | Op | `account import status` | 200, `{imports}` |
| `POST` | `/admin/accounts/:id/import/cancel` | Op | `account import cancel` | 200, `{importId, status}` |
| `GET` | `/admin/accounts/:id/move` | Op | `account move` | 200, `{account, move}` |
| `POST` | `/admin/accounts/:id/move` | Op | `account move` | 202 or 200, `{account, move}` |
| `DELETE` | `/admin/accounts/:id/move` | Op | `account move --cancel` | 202, `{move}` |
| `GET` | `/admin/accounts/:id/restore` | Op | `account restore` | 200, `{account, restore}` |
| `POST` | `/admin/accounts/:id/restore` | Op | `account restore` | 202, `{account, restore}` |
| `DELETE` | `/admin/accounts/:id/restore` | Op | `account restore --cancel` | 202, `{restore}` |
| `GET` | `/admin/accounts/:id/backups` | Op | `account backups` | 200, `{accountId, backups}` |
| `POST` | `/admin/accounts/:id/backup` | Op | `account backup` | 202, `{accountId, dueAt}` |
| `GET` | `/admin/placement` | Op | `doctor` | 200, every Account's placement |
| `GET` | `/admin/directory` | Op | `directory status` | 200, the Directory object's state |
| `POST` | `/admin/directory/restore` | Op | `directory restore` | 202 per step, then 200 |
| `DELETE` | `/admin/directory/restore` | Op | `directory restore --cancel` | 200 |
| `POST` | `/admin/directory/freeze` | Op | `directory switch` | 200 |
| `DELETE` | `/admin/directory/freeze` | Op | `directory switch --rollback` | 200 |
| `POST` | `/admin/directory/switch` | Op | `directory switch` | 202 per step, then 200 |
| `POST` | `/admin/directory/activate` | Op | `directory switch --activate` | 200 |
| `GET` | `/admin/addresses` | Admin | `address list` | 200, Address[] |
| `POST` | `/admin/addresses` | Admin | `address create` | 201, Address |
| `GET` | `/admin/addresses/:address` | Admin | `address mobileconfig` | 200, Address |
| `DELETE` | `/admin/addresses/:address` | Admin | `address delete` | 200, Address, as it was |
| `POST` | `/admin/addresses/:address/move` | Admin | `address move` | 200, `{address, fromAccountId}` |
| `GET` | `/admin/domains` | Op | `domain list` | 200, Domain[] |
| `POST` | `/admin/domains` | Op | `domain add` | 201 or 200, `{domain, plan}`; with `apply`, the apply's answer |
| `GET` | `/admin/domains/:id` | Op | none | 200, Domain |
| `POST` | `/admin/domains/:id/add` | Op | none | the apply's answer |
| `POST` | `/admin/domains/:id/check` | Op | `domain check` | 200, Domain with `warnings` |
| `POST` | `/admin/domains/:id/check-token` | Op | `domain check-token` | 200, the token check |
| `POST` | `/admin/domains/:id/catch-all` | Op | `domain set-catch-all` | 200, Domain |
| `POST` | `/admin/domains/:id/remove` | Op | `domain remove` | 200, `null` |
| `DELETE` | `/admin/domains/:id` | Op | none | 200, `null`, as `remove` |
| `GET` | `/admin/grants` | Admin | `grant list` | 200, Grant[] |
| `POST` | `/admin/grants` | Admin | `grant create` | 201 or 200, Grant |
| `PATCH` | `/admin/grants/:id` | Admin | `grant patch` | 200, Grant |
| `DELETE` | `/admin/grants/:id` | Admin | `grant delete` | 200, `null` |
| `GET` | `/admin/app-passwords` | Op | `app-password list` | 200, AppPassword[] |
| `POST` | `/admin/app-passwords` | Op | `app-password create` | 201, AppPassword with `secret` |
| `DELETE` | `/admin/app-passwords/:id` | Op | `app-password delete` | 200, `null` |
| `GET` | `/admin/shares` | Admin | `share list` | 200, a JMAP `Share/get` response |
| `GET` | `/admin/shares/:id` | Admin | none | 200, a JMAP `Share/get` response |
| `DELETE` | `/admin/shares/:id` | Admin | `share delete` | 200, a JMAP `Share/set` response |
| `GET` | `/admin/object-shares` | Op | `object-share list` | 200, `{shares}` |
| `DELETE` | `/admin/object-shares/:accountId` | Op | `object-share delete` | 200, `{revoked: true}` |
| `GET` | `/admin/settings` | Op | `settings get` | 200, the settings |
| `PATCH` | `/admin/settings` | Op | `settings patch` | 200, the settings |
| `GET` | `/admin/audit` | Op | `audit list` | 200, AuditRow[] |
| `GET` | `/admin/metrics` | Op | `metrics`, `doctor` | 200, a metrics view |
| `POST` | `/admin/check-token` | Op | `doctor` | 200, the token check |
| `GET` | `/admin/worker-versions` | Op | `bun run deploy` | 200, `{currentVersion, versions}` |
| `POST` | `/admin/worker-versions` | Op | `bun run deploy` | 200, the version record |

## Records

The shapes the routes answer with. Times are epoch milliseconds; ids are opaque strings.

**User**: `id`, `kind`, `isOperator`, `displayName`, `primaryAddress`, `personalAccountId`, `externalIdentity`,
`disabled`, `createdAt`.

| Field | Notes |
|---|---|
| `kind` | `human` or `agent` |
| `externalIdentity` | The email an Access login maps to |

**Account**: `id`, `kind`, `name`, `displayName`, `ownerUserId`, `disabled`, `eraseAfter`, `erasing`, `hold`,
`traceUntil`, `settings`, `usageBytes`, `usageUpdatedAt`, `generation`, `locationHint`, `placement`, `createdAt`.

| Field | Notes |
|---|---|
| `kind` | `personal` or `shared` |
| `name` | A Personal Account's is its owner's address; a Shared Account's is not unique |
| `ownerUserId` | Null for a Shared Account |
| `eraseAfter` | When a deleted Account is erased, else null |
| `settings` | The Account's own settings; keys not set take the server's |
| `generation` | Bumped by each move or restore |
| `placement` | Null until the Account's object is first used, then `{at, colo, continent, via}` |

**Address**: `address`, `localPart`, `domainId`, `accountId`, `createdAt`.

**Domain**: `id`, `name`, `zoneId`, `status`, `statusBeforeDegraded`, `stepResults`, `createdRecords`,
`catchAllAccountId`, `dkimSelector`, `returnPathDomain`, `sendingSubdomainId`, `eventSubscriptionId`,
`lastCheckedAt`, `lastError`, `createdAt`.

| Field | Notes |
|---|---|
| `status` | `planned`, `routing`, `routed`, `sending`, `ready`, `degraded` or `removing` |
| `stepResults` | Each setup step's `{at, ok, detail}` or error |

**Grant**: `id`, `userId`, `accountId`, `role`, `implicit`.

| Field | Notes |
|---|---|
| `id` | Null for an owner's implicit Grant |
| `role` | `reader`, `member` or `admin` |
| `implicit` | True for the owner of a Personal Account, who holds `admin` without a Grant row |

**AppPassword**: `id`, `userId`, `label`, `readOnly`, `accountIds`, `allow`, `createdAt`, `lastUsedAt`. The create
answer adds `secret`, shown only then.

| Field | Notes |
|---|---|
| `accountIds` | Null for every Account the User reaches |
| `allow` | Null when unrestricted, else the sorted Permissions |

**AuditRow**: `id`, `time`, `actorUserId`, `action`, `resourceType`, `resourceId`, `before`, `after`, `requestId`,
`clientIp`.

| Field | Notes |
|---|---|
| `action` | The method in lower case (`post`, `patch`, `delete`) or the action name (`hold`, `move`, `restore`, `seed`, ...) |
| `resourceType` | The path's resource (`users`, `accounts`, ...) |
| `before`, `after` | The record before and after; secrets are redacted |

## Setup and sessions

`POST /admin/setup` creates the first Operator, their Personal Account and Address, the first Domain, the VAPID key
pair and the server settings in one transaction. It then plans the Domain when Cloudflare is configured. Only the
bootstrap token may call it; once any User exists it is 409 `alreadySetup`.

It answers 201 with `user`, `account`, `appPassword` (the Operator's first secret), `domain` and `domainPlan`
(`{deferred: true, reason}` when the plan could not run).

#### `POST /admin/setup` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `canonicalHost` | string | yes | The deployment's host |
| `accessAudience` | string | yes | The Access application's audience tag |
| `accessCertsUrl` | string | yes | The Access certs URL, `https:` |
| `domain` | string | yes | The first Domain |
| `address` | string | yes | The Operator's address, on `domain` |
| `displayName` | string | no | |
| `externalIdentity` | string | no | Defaults to `address` |
| `zoneId` | string | no | The Domain's zone; looked up by the plan otherwise |
| `cloudflareAccountId` | string | no | Stored as `cloudflare.accountId` |
| `workerName` | string | no | Stored as `cloudflare.workerName` |
| `sendEventsQueueId` | string | no | Stored as `cloudflare.sendEventsQueueId` |

`POST /admin/dev/seed` is the local fixture loader. It is 403 unless the Worker's `ENVIRONMENT` is `dev`, and takes
the bootstrap token. It does setup, a `ready` Domain with no Cloudflare call, Users and one Shared Account in one
transaction. `bun run conformance --serve` calls it.

#### `POST /admin/dev/seed` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `setup` | object | yes | The setup body above |
| `users` | array | no | At most 10 bodies of `POST /admin/users` |
| `account` | object | no | A body of `POST /admin/accounts` |

`POST /auth/login` takes the Access JWT in `Cf-Access-Jwt-Assertion` (Access adds it) and checks it against the
`accessAudience` and `accessCertsUrl` settings. It answers `{token, userId, recentShares}` for the User whose
`externalIdentity` is the JWT's email. Its refusals:

- no JWT or a bad one is 401;
- Access not configured is 503 `accessNotConfigured`;
- an email no User has is 403 `notLinked`.

`POST /auth/logout` revokes the session token it is called with and answers 204; any other credential is 403. **run**
(the 401 and 403 cases only)

`/account/app-passwords` is a User's own list: `GET` lists, `POST` creates (the `POST /admin/app-passwords` body
without `userId`), `DELETE /account/app-passwords/:id` revokes one of the caller's own.
`GET /account/external-identity` answers `{externalIdentity}`.

Only a session token is accepted, so no shipped client calls these; in practice the Operator issues app passwords
through `/admin/app-passwords`. **run** (the 401 and 403 cases only)

#### `POST /account/app-passwords` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `label` | string | yes | |
| `readOnly` | boolean | no | Default false |
| `accountIds` | array of string | no | 1 to 100 Accounts the User reaches; null or absent for all |
| `allow` | array of string | no | As on `POST /admin/app-passwords` |

## Users

A User is a person or an Agent with a Personal Account. **run**: every route.

`POST /admin/users` creates the User, their Personal Account and its first Address in one transaction, and answers
201 with `{user, account}`. Its Account's object is created where it is first used, unless `locationHint` (or the
`placement.defaultLocationHint` setting) names a region. Its refusals:

- an address that exists is 409 `duplicateAddress`;
- one on a Domain the deployment does not serve is 404 `notFound`;
- on a Domain routed by Address rules, an address longer than a rule can match is 422 `routingAddressTooLong`;
- on such a Domain, one past the zone's rule cap is 409 `routingRuleLimit`.

#### `POST /admin/users` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `address` | string | yes | The User's primary Address, on a served Domain |
| `displayName` | string | no | |
| `externalIdentity` | string | no | An email; defaults to `address` |
| `kind` | string | no | `human` (default) or `agent` |
| `isOperator` | boolean | no | Default false |
| `locationHint` | string | no | A Durable Object location hint: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`, `apac-se`, `oc`, `afr`, `me` |

`PATCH /admin/users/:id` changes the fields it is given and answers the User.

#### `PATCH /admin/users/:id` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `displayName` | string | no | |
| `externalIdentity` | string | no | |
| `kind` | string | no | `human` or `agent` |
| `isOperator` | boolean | no | |

`DELETE /admin/users/:id` is a soft delete, and destructive after its window. It:

- disables the User's Personal Account;
- removes the Grants on it and those the User holds (remembered for an undelete);
- revokes their session tokens;
- drops their Object shares.

It answers the Personal Account, now `disabled` with `eraseAfter` set. The Account, its mail and its Addresses are
erased at that time: `retention.erasureDays` (30 by default) after the delete, unless `eraseAfterMs` says otherwise.
`eraseAfterMs: 0` erases within a second.

Until then, `POST /admin/accounts/:id/undelete` on the Personal Account brings the User and their Grants back. A hold
on the Account delays the erasure. The User record stays readable with `disabled: true`.

#### `DELETE /admin/users/:id` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `eraseAfterMs` | number | no | Milliseconds until erasure, at least 0 |

## Accounts

**run**:

- list, get, create, patch, delete, undelete, hold, unhold, trace on and off, unsuspend;
- import status, and the refusals of import start;
- move (an Account never used);
- restore and backup (an Account never used, 409);
- backups, and the trace download.

`POST /admin/accounts` creates a Shared Account and answers it, 201. It gets no Address, no Identity and no Grants:
add them with `POST /admin/addresses` (whose first Address becomes its Identity) and `POST /admin/grants`.

#### `POST /admin/accounts` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | Not unique |
| `displayName` | string | no | Defaults to `name` |
| `locationHint` | string | no | As for Users |

`PATCH /admin/accounts/:id` sets `displayName` and the Account's own settings, merged into `settings`. The keys and
their bounds are `ACCOUNT_NUMBER_SETTINGS` and the typed Account settings in
`packages/worker/src/directory/settings-schema.ts`. A key that is not an Account setting is 400 `unknownSetting`, a
value out of bounds 400 `invalidArguments`.

An admin of the Account may set only the keys below, and only within the server's limits; anything else is 403. The
limits: `shareLimit` may only go down, `undoWindowSeconds` up to `outbound.undoWindowMaximumSeconds`, spam thresholds
within `spam.thresholdMinimum` and `spam.thresholdMaximum`. The keys:

<!-- account admin patch keys -->
- `displayName`
- `undoWindowSeconds`
- `spamThresholds`
- `shareLimit`
- `itipAutoAdd`
- `timeZone`

`DELETE /admin/accounts/:id` soft-deletes a Shared Account as `DELETE /admin/users/:id` does a Personal one: Grants
removed and remembered, `eraseAfter` set, erased then. A Personal Account is 409 `personalAccount` (delete its User);
a deleted one 409 `accountDisabled`. It takes the same `eraseAfterMs` body.

#### `DELETE /admin/accounts/:id` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `eraseAfterMs` | number | no | Milliseconds until erasure, at least 0 |

`POST /admin/accounts/:id/undelete` restores a deleted Account and its remembered Grants while `eraseAfter` has not
passed (or a hold is set). After the window it is 403; on an Account that is not deleted it is 409
`accountNotDeleted`.

`hold` and `unhold` set and clear a legal hold: a deleted Account is not erased while it is held, and a restore is
refused while it is held. They take no body and answer the Account.

`POST /admin/accounts/:id/trace` switches message tracing on until `until` (at most 24 hours from now, the default)
or off with `enabled: false`. `GET /admin/accounts/:id/trace?date=YYYY-MM-DD` downloads that UTC day's trace (today
by default) as `application/x-ndjson` with `Content-Disposition: attachment`; an empty day is an empty 200 body.

#### `POST /admin/accounts/:id/trace` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `enabled` | boolean | no | `false` switches tracing off |
| `until` | number | no | Epoch ms; capped at 24 hours from now |

#### `GET /admin/accounts/:id/trace` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `date` | string | no | `YYYY-MM-DD`, UTC; today by default |

`POST /admin/accounts/:id/suspend` suspends the Account's sending by hand, as a send budget trigger does. It sets
`sendingSuspended`, `suspendedAt` and `suspensionReason: "operator"`. The settings push makes the Account refuse new
sends and cancel the queued ones. An Account already suspended is answered unchanged, keeping its time and reason. It
takes no body; only `unsuspend` lifts it.

`POST /admin/accounts/:id/unsuspend` lifts a sending suspension (the send budgets' latch): it clears
`sendingSuspended`, `suspendedAt` and `suspensionReason` and raises `unsuspendSeq`. With `revokeAppPasswords: true` it
also revokes the app passwords of every User with a Grant on the Account.

#### `POST /admin/accounts/:id/unsuspend` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `revokeAppPasswords` | boolean | no | Default false |

### Import

These routes are the pull import from another IMAP server, run as the Account's `Import/set` with the Operator as
`admin`. All three routes are `POST`. An Account member can start the same import through JMAP; see
[parity.md](parity.md) note 18.

- **`import/start`** answers 201 with the Import object (without the password). Its fields, port, host and provider
  are checked before the Account is reached, so a refused start never creates the object of an Account never used.
  The Account checks them again, and whether another Import is running.

  A refusal is that SetError, for example 400 `invalidProperties` with `details.properties` and the message
  `Invalid import: host, username`. The reason follows in parentheses when there is a one-line one.
- **`import/status`** answers `{imports: [...]}`, each with its status, per-folder progress and last error.
- **`import/cancel`** answers `{importId, status: "canceled"}` and deletes the stored password.

#### `POST /admin/accounts/:id/import/start` body

<!-- import start fields -->
| Field | Type | Required | Notes |
|---|---|---|---|
| `host` | string | yes | The source IMAP server, 1 to 253 characters; implicit TLS |
| `port` | number | no | Only 993 is accepted |
| `username` | string | yes | 1 to 320 characters |
| `password` | string | yes | 1 to 1,024 characters; stored sealed until the import ends or is canceled, never echoed |
| `folderMap` | object | no | Source folder name to target Mailbox path (`/`-separated), or null to skip it |

#### `POST /admin/accounts/:id/import/cancel` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `importId` | string | yes | |

### Moves, restores and backups

Each is described in its runbook: [ops/account-move.md](ops/account-move.md) and
[ops/account-restore.md](ops/account-restore.md). They are Operator only.

A move or restore answers 202 once recorded. The Directory's alarm drives it, and its `GET` route answers its
progress (`phase`, `progress`, `attempts`, `error`, `committedAt`, `wipeAt`). `DELETE` gives it up before its commit
(409 `moveCommitted` or `restoreCommitted` after).

`POST /admin/accounts/:id/move` takes `region`: a location hint, or `auto` for where most of the Account's requests
enter. Its other answers:

- an Account never used only records the hint and answers 200 with `state: "unplaced"`;
- one already in the region answers 200 with `state: "inRegion"`;
- the same move asked again answers it again;
- another move under way is 409 `moveInProgress`;
- a deleted Account is 409 `accountDisabled`.

#### `POST /admin/accounts/:id/move` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `region` | string | yes | A location hint or `auto` |

`POST /admin/accounts/:id/restore` takes exactly one source; anything else is 400. A held, deleted or never-used
Account is 409 (`accountHeld`, `accountDisabled`, `accountUnplaced`).

#### `POST /admin/accounts/:id/restore` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `from` | string | no | A backup's day, `YYYY-MM-DD`; 404 `backupNotFound` if there is none |
| `at` | string | no | A point in time in the last 30 days, ISO 8601 or epoch ms |
| `bookmark` | string | no | An earlier recovery's undo bookmark |
| `undo` | boolean | no | Back to the object a restore replaced, during its 24-hour grace |
| `recoverNewer` | boolean | no | With `from` or `undo`: newer inbound mail goes back into the Inbox |

`GET /admin/accounts/:id/backups` lists the Account's nightly dumps, `{date, size, uploaded}` oldest first.
`POST /admin/accounts/:id/backup` makes the nightly backup due now and answers 202 `{accountId, dueAt}`; an Account
never used is 409 `accountUnplaced`.

`GET /admin/placement` reports, for every Account, where its object was created and runs and where its requests
enter over 7 days, with `drift` when they are far apart. Without Analytics Engine credentials `entryColos` and
`observed` are `notConfigured`.

## The Directory

`GET /admin/directory` answers the serving Directory object's state: `name`, `objectId`, `live`, `frozen`,
`awaitingActivation`, `switching`. **run**

The rest are the Directory restore rehearsal and the switch to a new Directory object, in
[ops/directory-restore.md](ops/directory-restore.md) and [ops/directory-switch.md](ops/directory-switch.md). They
are written from the code.

`freeze` stops every admin write with 503 until the switch is activated or rolled back. `restore` and `switch` run one
step a request and answer 202 with `pending: true` until done, so the client repeats them.

#### `POST /admin/directory/restore` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `from` | string | yes | A dump's day, or a switch's snapshot key |
| `into` | string | yes | A new object name: lowercase letters, digits and dashes, 1 to 63 characters; never the live one |

`DELETE /admin/directory/restore`, `DELETE /admin/directory/freeze` (the rollback), `POST /admin/directory/switch`
and `POST /admin/directory/activate` take `into` alone; `POST /admin/directory/freeze` takes no body.

#### `POST /admin/directory/switch` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `into` | string | yes | The object to switch to |

## Addresses

**run**: list, get, create, move, delete.

`GET /admin/addresses` lists every Address, or those of one Account or Domain. An Account admin must pass their
`accountId`.

#### `GET /admin/addresses` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `accountId` | string | no | |
| `domainId` | string | no | |

An admin of an Account may add, move and delete its Addresses as the Operator does, on the Domains the Operator set
up. A move needs an admin of both Accounts. A Personal Account's Primary Address, its owner's sign-in name, is moved
or deleted only by its owner or the Operator (403 `forbidden` for another admin;
[ADR 0070](adr/0070-an-accounts-admins-manage-its-addresses.md)). Every write is audited with the caller as actor.

`POST /admin/addresses` adds an Address to an Account, 201. The same refusals as a User's address apply
(`duplicateAddress`, `routingAddressTooLong`, `routingRuleLimit`, an unknown Domain).

On a Shared Account that has no Identity, the Address also becomes one, named with the Account's `displayName`
([ADR 0067](adr/0067-a-shared-accounts-first-address-makes-its-first-identity.md)). That happens when the Account next
applies the change, or at its first use if it was never used. An Address moved into such an Account does the same.

#### `POST /admin/addresses` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `address` | string | yes | On a served Domain |
| `accountId` | string | yes | |

`POST /admin/addresses/:address/move` moves it to another Account and answers `{address, fromAccountId}`.
`DELETE /admin/addresses/:address` removes it at once and answers the Address as it was. Mail to it is then treated as
mail to any unknown address of its Domain.

#### `POST /admin/addresses/:address/move` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `accountId` | string | yes | The Account it moves to |

## Domains

These routes are written from the code. Every route but the list, the read and `catch-all` needs the
`CLOUDFLARE_API_TOKEN` secret and the `cloudflare.accountId` and `cloudflare.workerName` settings. Without them it
answers 400 (`cloudflareConfiguration` or `cloudflareError`), as the local deployment does. **run**:
`GET /admin/domains` and that refusal.

`POST /admin/domains` plans a Domain. It reads the zone, records the Domain as `planned` and answers `{domain, plan}`
(201 the first time, 200 after), changing nothing at Cloudflare.

With `apply: true` it also applies the plan: the DNS records and Email Routing it needs, then Email Sending. It
answers 202 while it waits for routing (the alarm keeps going for 10 minutes), and the Domain once it is `ready`.

A plan with conflicts is 422 `domainConflicts` with the conflicts in `details`. Cubby edits only records it created
([ADR 0017](adr/0017-subdomain-domains-route-by-address-rules.md)).

`POST /admin/domains/:id/add` applies a stored Domain's plan again, as `apply: true` does.

#### `POST /admin/domains` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | The domain name |
| `apply` | boolean | no | Default false: plan only |

`POST /admin/domains/:id/check` compares the Domain with Cloudflare, records any drift (a drifted Domain becomes
`degraded`) and answers the Domain with `warnings`.

`check-token` (on a Domain, or `POST /admin/check-token` without one) reports the API token's missing permissions.
Email Sending off is 409 `emailSendingDisabled`.

`POST /admin/domains/:id/remove` removes what Cubby created at Cloudflare and the Domain row, and answers `null`. A
Domain with Addresses is 409 `domainInUse`. `DELETE /admin/domains/:id` does the same.

`POST /admin/domains/:id/catch-all` sets or clears the Account that receives mail for unknown local parts. A Domain
routed by Address rules has none: 422 `catchAllUnsupported`.

#### `POST /admin/domains/:id/catch-all` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `accountId` | string | yes | An Account id, or `null` to clear the catch-all |

## Grants

A Grant gives a User a Role on an Account: `reader`, `member` (read, change, send) or `admin` (member plus Grants,
Identities, Sieve and Addresses over JMAP). An admin of the Account may manage its Grants. **run**: every route.

`GET /admin/grants` needs `accountId` or `userId` (400 otherwise); with `accountId` it lists that Account's Grants,
else the User's, the owner's implicit Grant included.

#### `GET /admin/grants` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `accountId` | string | no | One of the two is required; an Account admin must pass this |
| `userId` | string | no | |

`POST /admin/grants` creates the Grant and answers 201, or changes the Role of the one the pair already has and
answers 200. A Grant to an Account's owner is 409 `ownerGrant`. A new Grant starts subscribed to the Account's
Mailboxes, Calendars and Address books by default (a Shared Account's all, another User's Personal Account none).

#### `POST /admin/grants` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `userId` | string | yes | |
| `accountId` | string | yes | |
| `role` | string | yes | `reader`, `member` or `admin` |

`PATCH /admin/grants/:id` changes the Role. `DELETE /admin/grants/:id` revokes the Grant and answers `null`. Either
may name `userId` and `accountId`, which must match the Grant's (409 `grantTargetMismatch` otherwise); the CLI sends
them as a check.

#### `PATCH /admin/grants/:id` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `role` | string | yes | `reader`, `member` or `admin` |
| `userId` | string | no | Must be the Grant's |
| `accountId` | string | no | Must be the Grant's |

## App passwords

**run**: every route.

`POST /admin/app-passwords` issues an app password to any User and answers it with its `secret`, 201. The secret is
not stored and cannot be read again. The scope is fixed for the password's life: a different scope is a new password
and a revoke. Idempotency keys are refused on the create.

#### `POST /admin/app-passwords` body

| Field | Type | Required | Notes |
|---|---|---|---|
| `userId` | string | yes | |
| `label` | string | yes | |
| `readOnly` | boolean | no | Default false; writes nothing on any Account |
| `accountIds` | array of string | no | 1 to 100 Accounts the User reaches; absent or null for all |
| `allow` | array of string | no | The only Permissions it holds: `read` (required in the list, unless it is `["mail:send"]` alone), `mail:organise`, `mail:compose`, `mail:destroy`, `mail:send`, `contacts:write`, `calendars:write`, `manage`. Absent or null for every right; with `readOnly: true`, an unknown name or without `read` in any other list, 400 `invalidArguments`. JMAP, IMAP, SMTP, CalDAV and CardDAV enforce them. `["mail:send"]` sends over SMTP submission only, over SMTP or `POST /submit` ([smtp-conformance.md](smtp-conformance.md) H1): every other route refuses it at login, HTTP with 403 `forbidden` ("This app password may only send mail") |

`GET /admin/app-passwords?userId=` lists a User's, without secrets (400 without `userId`).
`DELETE /admin/app-passwords/:id` revokes one and answers `null`.

#### `GET /admin/app-passwords` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `userId` | string | yes | |

## Shares

Two kinds, with separate routes.

### Share links

Share links (`/admin/shares`) are the download links of an Account's `Share` objects. Every route takes `accountId` in
the query and answers the Account's JMAP response as it is. `GET` answers a `Share/get`
(`{methodResponses: [["Share/get", {list, notFound, state, ...}, "admin"]]}`), and `DELETE /admin/shares/:id` a
`Share/set` destroy. A delete of an unknown id is 404 `notFound` and writes no audit row. **run**

#### `GET /admin/shares` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `accountId` | string | yes | |

#### `GET /admin/shares/:id` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `accountId` | string | yes | |

#### `DELETE /admin/shares/:id` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `accountId` | string | yes | |

### Object shares

Object shares (`/admin/object-shares`,
[ADR 0031](adr/0031-objects-are-shared-per-collection-on-top-of-account-grants.md)) are a Mailbox, Calendar or Address
book shared with another User. `cubby object-share list` and `delete` call these routes.

`GET /admin/object-shares?accountId=` answers `{shares: [...]}` (an Account never used has none).
`DELETE /admin/object-shares/:accountId` with `kind`, `objectId` and `principalId` in the query revokes one and tells
the sharee, `{revoked: true}`; an unknown one is 404. **run** (the list, and the 404)

#### `DELETE /admin/object-shares/:accountId` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `kind` | string | yes | |
| `objectId` | string | yes | |
| `principalId` | string | yes | The sharee's Principal (their Personal Account id) |

## Settings

`GET /admin/settings` answers every server setting that is not a secret, keyed by dotted name. The answer also has
read-only `deployment.*` keys the Worker adds: `deployment.environment`, `deployment.directoryLocationHint` and, while
the outbound sandbox is on, `deployment.outboundRecipientScope` and two allowlist flags.

`PATCH /admin/settings` sets the keys it is given and answers the settings. A change reaches every Account through the
outbox. It handles each key by its name:

- a typed key is validated by `packages/worker/src/directory/settings-schema.ts` (400 `invalidArguments` with the
  reason);
- a `deployment.*` key is 400 `readOnlySetting`;
- an unknown key in a namespace the schema owns (`retention.`, `outbound.`, `spam.` and the like) is 400
  `unknownSetting`;
- any other key is stored as given.

Server settings are not in the contract either; the CLI README describes the ones an Operator sets. **run**

## Audit

`GET /admin/audit` answers the 100 newest audit rows that match every filter given, newest first. There is no paging
over HTTP: older rows are out of reach. The log records admin API writes and Object share changes, not sends, moves
or destroys over JMAP. A `since` or `until` that is not an integer is 400 `invalidArguments`. **run**

#### `GET /admin/audit` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `actor` | string | no | A User id |
| `action` | string | no | `post`, `patch`, `delete`, or an action name |
| `resourceType` | string | no | `users`, `accounts`, `grants`, ... |
| `since` | number | no | Epoch ms, inclusive |
| `until` | number | no | Epoch ms, exclusive |

## Metrics and versions

These routes are written from the code, except what is marked **run**.

`GET /admin/metrics` reads a view from Analytics Engine. It needs the `CLOUDFLARE_API_TOKEN` secret (Account Analytics
Read) and `cloudflare.accountId`. Without them it is 501 `metricsNotConfigured`, except `view=alerts`, which always
answers the Directory's own alert conditions and `analytics: "notConfigured"`. **run** (the 501, `view=alerts` and an
unknown view's 400)

#### `GET /admin/metrics` query

| Field | Type | Required | Notes |
|---|---|---|---|
| `view` | string | no | `summary` (default), `backups`, `deliveries`, `domainReconcile`, `jobs`, `push`, `quota`, `sendAttempts`, `spamBands`, `sqliteFull`, `performance` or `alerts` |
| `since` | number | no | Epoch ms; default 24 hours before `until`, at most 90 days ago |
| `until` | number | no | Epoch ms; default now; a range spans at most 31 days |

`GET /admin/worker-versions` answers `{currentVersion, versions}`, the Worker versions deploys have recorded, which
`bun run deploy` reads for a rollback. `POST /admin/worker-versions` records the running version with its schema
versions and answers the record; recording it again answers the stored one. Its body is ignored. **run**

## Example: an agent with its own credential

Create an Agent, give it a read-only app password limited to its own Account, read the password back, and check
what it reaches. This was run against the local deployment on 2026-12-06, with `conformance.test` for `example.com`
and `--cacert <ca path>` added to each curl. The ids are from that run.

```sh
H="Authorization: Bearer $CUBBY_TOKEN"
J="Content-Type: application/json"

# 1. The Agent: a User of kind agent, with its Personal Account and Address.
curl -s -H "$H" -H "$J" "$CUBBY_URL/admin/users" \
  -d '{"address": "triage@example.com", "kind": "agent", "displayName": "Triage agent"}' > agent.json
USER_ID=$(jq -r .user.id agent.json)          # kh6adw663taujx3obnzxle7vvq
ACCOUNT_ID=$(jq -r .account.id agent.json)    # gxlsgdnuivtwy2257u7kytj5oi

# 2. An app password that reads its own Account and nothing else. The secret is in this answer only.
curl -s -H "$H" -H "$J" "$CUBBY_URL/admin/app-passwords" \
  -d '{"userId": "'$USER_ID'", "label": "triage-mcp", "readOnly": true, "accountIds": ["'$ACCOUNT_ID'"]}' > password.json
AGENT_TOKEN=$(jq -r .secret password.json)

# 3. Read it back: the scope, never the secret.
curl -s -H "$H" "$CUBBY_URL/admin/app-passwords?userId=$USER_ID"
# [{"id":"idjioy4ewrt5mdl5henvc2vnhy","userId":"kh6adw663taujx3obnzxle7vvq","label":"triage-mcp",
#   "createdAt":1796541314873,"lastUsedAt":null,"accountIds":["gxlsgdnuivtwy2257u7kytj5oi"],"readOnly":true}]

# 4. The Agent's JMAP Session lists only that Account, read-only; the admin API refuses the password.
curl -s -H "Authorization: Bearer $AGENT_TOKEN" "$CUBBY_URL/.well-known/jmap" |
  jq -c '{username, accounts: (.accounts | map_values({name, isReadOnly}))}'
# {"username":"triage@example.com","accounts":{"gxlsgdnuivtwy2257u7kytj5oi":{"name":"Triage agent","isReadOnly":true}}}
curl -s -H "Authorization: Bearer $AGENT_TOKEN" "$CUBBY_URL/admin/users"
# {"code":"forbidden","message":"A scoped app password cannot use the admin API"}
```

To let it file or send, give it a Grant instead of `readOnly` (`POST /admin/grants` with `role: "member"`). To take
it away, `DELETE /admin/app-passwords/<id>`. Such a password is handed to `cubby mcp` in
[building.md section 5](building.md#5-agents-through-mcp).

## How this page is checked

`packages/worker/test/admin/admin-api-doc.test.ts` reads the [Routes](#routes) table and the body and query tables
and fails when:

- a route the CLI calls (`packages/cli/test/admin-routes.json`), or a route the Worker's HTTP layer declares under
  `/admin`, `/account` or `/auth`, is missing from the table;
- a route in the table no longer reaches a handler of the admin dispatch (it answers as a route of a made-up name
  does);
- a body or query field the table marks required is no longer refused when it is left out, or the required fields
  alone are refused (400). Setup, the dev seed and the Grant list's query (one of two fields) are left out of this
  check;
- the Account admin keys or the `import/start` fields stop matching `ACCOUNT_ADMIN_PATCHES` and `IMPORT_START_KEYS`.

It cannot find a route the dispatch answers that no table or HTTP route names, since the dispatch in
`packages/worker/src/admin/service.ts` is code, not a route table. It does not check optional fields, response shapes
or error codes either. Those were checked by hand against the local deployment on the date above.

Source:

- `packages/worker/src/http/app.ts`, the HTTP layer: authentication, the cross-origin check, the scoped password
  check, `/account/*`, the trace download;
- `packages/worker/src/admin/service.ts` (`authorize`, `handleAdmin` and the dispatch), `restore.ts`, `placement.ts`,
  `object-shares.ts`, `metrics.ts`, `domains.ts`, `http.ts` (the error shape);
- `packages/directory/src/directory.ts` (the records, erasure, idempotency);
- `packages/cli/src/commands.ts`.
