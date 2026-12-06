# A first JMAP task

`inbox.ts` lists the newest unread Emails in the Inbox with sender and subject over plain JMAP, and with `--archive`
marks the newest one read and files it into Archive. It uses `fetch` and nothing else: no SDK and no dependency. The
comments explain the JMAP ideas a newcomer trips on: the Session, Account ids, capabilities, back-references and
state strings. [docs/building.md](../../docs/building.md) has the same requests in `curl`, and the rest of what a
builder needs.

## Run it

You need Node 23.6 or later (it runs TypeScript as is) or Bun, and an app password
([building.md section 2](../../docs/building.md#2-credentials)). Listing needs only a read-only password; `--archive`
needs one that is not read only, on an Account where the User is a member or admin. The narrowest password that does
both is limited to the User's Personal Account:

```sh
cubby user list                                  # the User's id and personalAccountId
cubby app-password create jmap-example --user-id <user id> --account <personalAccountId>
```

Then, from this directory:

```sh
export CUBBY_URL=https://mail.example.com CUBBY_APP_PASSWORD=<app password>
node inbox.ts               # list
node inbox.ts --archive     # list, then archive the newest unread Email
```

`CUBBY_URL` is the deployment's canonical host. Against a local `wrangler dev`, add `NODE_EXTRA_CA_CERTS` for its
CA ([building.md](../../docs/building.md#a-local-deployment)).

## What it prints

Run on 2026-12-05 with Node 26 against `bun run conformance --serve`, after a few test messages were delivered:

```text
$ node inbox.ts
primary@conformance.test: 3 unread in the Inbox
2026-12-04T19:16:47.405Z  Grace Hopper <grace@example.net>  Quarterly numbers
2026-12-04T19:11:16.092Z  Ada Lovelace <ada@example.net>  Report 2
2026-12-04T19:11:14.952Z  Ada Lovelace <ada@example.net>  Report 1
$ node inbox.ts --archive
primary@conformance.test: 3 unread in the Inbox
2026-12-04T19:16:47.405Z  Grace Hopper <grace@example.net>  Quarterly numbers
2026-12-04T19:11:16.092Z  Ada Lovelace <ada@example.net>  Report 2
2026-12-04T19:11:14.952Z  Ada Lovelace <ada@example.net>  Report 1
Archived 6 and marked it read
Email state 1.20 -> 1.21; changed since the read: ["6"]
$ node inbox.ts
primary@conformance.test: 2 unread in the Inbox
2026-12-04T19:11:16.092Z  Ada Lovelace <ada@example.net>  Report 2
2026-12-04T19:11:14.952Z  Ada Lovelace <ada@example.net>  Report 1
```

Ids and state strings are opaque: compare them, never parse them.

A failed method call stops it with the call id and the JMAP error, for example `Call s failed:
{"type":"accountReadOnly"}` when `--archive` runs with a read-only password.
