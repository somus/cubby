// The server side of the checklist runs: delivers mail through wrangler's local email route and
// reads or changes what a User's Account holds over JMAP, with the conformance harness's own
// helpers. The endpoints and credentials come from the environment `.boat/up` writes.
//
//   bun cubby.ts fixtures                      the harness's four inbound messages, to each User
//   bun cubby.ts deliver <user> <subject> [word] one message, with `word` in its body
//   bun cubby.ts import <user> <count> <prefix> <count> small messages into the Inbox, by Email/import
//   bun cubby.ts email <user> <subject>        each Email whose subject contains <subject>, as JSON
//   bun cubby.ts mailboxes <user>              the Mailboxes, as JSON
//   bun cubby.ts keyword <user> <subject> <keyword> <true|false>
//   bun cubby.ts sent <subject>                the files the send stub wrote with that subject
//   bun cubby.ts check-sent <subject>          the harness's Sent copy, stub and delivery check
//   bun cubby.ts read-only-password <user>     a new read-only app password for the User (ADR 0056)
//   bun cubby.ts shared-label                  gives the seed's Shared Account its label Address, once
//   bun cubby.ts shared-email <subject>        as `email`, in the Shared Account, read by primary's Grant
//
// <user> is `primary` or `secondary`.
/* oxlint-disable no-await-in-loop -- local delivery and the bulk import run one request at a time: wrangler dev drops parallel ones */
import { readFile } from "node:fs/promises";

import {
  checkSent,
  deliver,
  jmap,
  sentMessageFiles,
} from "../../packages/conformance/src/mail";
import type { EmailSummary } from "../../packages/conformance/src/mail";
import {
  inboundFixtures,
  SENDER,
} from "../../packages/conformance/src/messages";
import { USING } from "../../packages/conformance/src/seed";
import type { SeededUser } from "../../packages/conformance/src/seed";
import type { DevServer } from "../../packages/conformance/src/server";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set: source the env file .boat/up writes`);
  }
  return value;
};

const origin = env("CUBBY_ORIGIN");
const ca = await readFile(env("CUBBY_CA"), "utf-8");
const request = (pathname: string, init: RequestInit = {}) =>
  fetch(new URL(pathname, origin), { ...init, tls: { ca } });
const server = {
  logPath: env("CUBBY_WRANGLER_LOG"),
  origin,
  request,
} as DevServer;

const user = async (who: string): Promise<SeededUser> => {
  const key = who.toUpperCase();
  const appPassword = env(`CUBBY_${key}_PASSWORD`);
  const response = await request("/.well-known/jmap", {
    headers: { authorization: `Bearer ${appPassword}` },
  });
  const session = (await response.json()) as {
    primaryAccounts: Record<string, string>;
  };
  const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
  if (!accountId) {
    throw new Error(`no mail Account in ${who}'s Session`);
  }
  return { accountId, address: env(`CUBBY_${key}`), appPassword, userId: "" };
};

const message = (to: string, subject: string, id: string, body: string) =>
  [
    `From: Alice Sender <${SENDER}>`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: <${id}@example.net>`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
    "",
  ].join("\r\n");

const mailboxes = async (who: SeededUser) => {
  const [get] = await jmap(server, who, [
    ["Mailbox/get", { accountId: who.accountId }, "m"],
  ]);
  return (get?.[1].list ?? []) as {
    id: string;
    name: string;
    role: string | null;
    parentId: string | null;
    totalEmails: number;
  }[];
};

const emails = async (who: SeededUser, subject: string) => {
  const responses = await jmap(server, who, [
    ["Email/query", { accountId: who.accountId, filter: { subject } }, "q"],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId: who.accountId,
        properties: ["id", "subject", "mailboxIds", "keywords", "from"],
      },
      "g",
    ],
  ]);
  const boxes = await mailboxes(who);
  return ((responses[1]?.[1].list ?? []) as EmailSummary[]).map((email) => ({
    from: email.from?.[0]?.email,
    id: email.id,
    keywords: Object.keys(email.keywords).toSorted(),
    mailboxes: Object.keys(email.mailboxIds)
      .map((id) => boxes.find((box) => box.id === id)?.name ?? id)
      .toSorted(),
    subject: email.subject,
  }));
};

/**
 * Imports `count` small messages into the Inbox, `BATCH` a request: Blob/upload (RFC 9404), then
 * Email/import of the blobs it created. Local delivery takes about a second a message, so the
 * sync steps fill the Inbox this way instead: about 0.08 s a message in a request of 25, while one
 * of 50 dropped its connection in wrangler dev (measured 2026-12-04).
 */
const BATCH = 25;
const bulkImport = async (who: SeededUser, count: number, prefix: string) => {
  const boxes = await mailboxes(who);
  const inbox = boxes.find((box) => box.role === "inbox");
  for (let start = 0; start < count; start += BATCH) {
    const batch = Array.from(
      { length: Math.min(BATCH, count - start) },
      (_, index) => start + index + 1
    );
    const create = Object.fromEntries(
      batch.map((n) => [
        `b${n}`,
        {
          data: [
            {
              "data:asText": message(
                who.address,
                `${prefix} ${n}`,
                `${prefix}-${n}`,
                `Message ${n}.`
              ),
            },
          ],
          type: "message/rfc822",
        },
      ])
    );
    const emailsToImport = Object.fromEntries(
      batch.map((n) => [
        `m${n}`,
        { blobId: `#b${n}`, mailboxIds: { [inbox?.id ?? ""]: true } },
      ])
    );
    const call = () =>
      jmap(
        server,
        who,
        [
          ["Blob/upload", { accountId: who.accountId, create }, "u"],
          [
            "Email/import",
            { accountId: who.accountId, emails: emailsToImport },
            "i",
          ],
        ],
        [...USING, "urn:ietf:params:jmap:blob"]
      );
    // wrangler dev now and then drops one with "Network connection lost"; a retry imports the
    // same messages, which the Account deduplicates by Message-ID in the Inbox.
    const responses = await call().catch(async (error: unknown) => {
      console.error(
        `retrying the batch from ${start + 1}: ${String(error).slice(0, 120)}`
      );
      await Bun.sleep(3000);
      return call();
    });
    const failed = responses.find(
      ([, result]) =>
        Object.keys((result.notCreated as object | undefined) ?? {}).length > 0
    );
    if (failed) {
      throw new Error(`${failed[0]}: ${JSON.stringify(failed[1].notCreated)}`);
    }
  }
};

/** The admin API with the Operator's app password, as the `cubby` CLI calls it. */
const admin = (pathname: string, body?: unknown) =>
  request(pathname, {
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), method: "POST" }),
    headers: {
      authorization: `Bearer ${env("CUBBY_OPERATOR_PASSWORD")}`,
      "content-type": "application/json",
    },
  }).then(async (response) => {
    if (!response.ok) {
      throw new Error(
        `${pathname}: HTTP ${response.status} ${await response.text()}`
      );
    }
    return response.json();
  });

/** The seed's Shared Account (`name: "shared"`), on which primary holds a member Grant. */
const sharedAccount = async () => {
  const accounts = (await admin("/admin/accounts")) as {
    id: string;
    name: string;
  }[];
  const shared = accounts.find((account) => account.name === "shared");
  if (!shared) {
    throw new Error("no Shared Account named shared");
  }
  return shared.id;
};

const SHARED_LABEL = `shared@${env("CUBBY_PRIMARY").split("@")[1]}`;

const [command, ...args] = Bun.argv.slice(2);
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

switch (command) {
  case "fixtures": {
    for (const who of ["primary", "secondary"]) {
      const to = await user(who);
      for (const fixture of inboundFixtures(to.address)) {
        await deliver(server, { from: SENDER, to: to.address }, fixture.raw);
      }
    }
    break;
  }
  case "deliver": {
    const [who = "", subject = "", word = "tangerine"] = args;
    const to = await user(who);
    const id = `${subject.replaceAll(/\W+/gu, "-")}-${Date.now()}`;
    await deliver(
      server,
      { from: SENDER, to: to.address },
      message(
        to.address,
        subject,
        id,
        `Delivered during the checklist run. A ${word}.`
      )
    );
    break;
  }
  case "import": {
    const [who = "", count = "0", prefix = "Bulk"] = args;
    await bulkImport(await user(who), Number(count), prefix);
    break;
  }
  case "email": {
    const [who = "", subject = ""] = args;
    print(await emails(await user(who), subject));
    break;
  }
  case "mailboxes": {
    const boxes = await mailboxes(await user(args[0] ?? ""));
    print(
      boxes.map(({ id, name, parentId, role, totalEmails }) => ({
        id,
        name,
        parentId,
        role,
        totalEmails,
      }))
    );
    break;
  }
  case "keyword": {
    const [who = "", subject = "", keyword = "", value = "true"] = args;
    const owner = await user(who);
    const [first] = await emails(owner, subject);
    if (!first) {
      throw new Error(`no Email with subject ${subject}`);
    }
    await jmap(server, owner, [
      [
        "Email/set",
        {
          accountId: owner.accountId,
          update: {
            [first.id]: {
              [`keywords/${keyword}`]: value === "true" ? true : null,
            },
          },
        },
        "s",
      ],
    ]);
    break;
  }
  case "sent": {
    const log = await readFile(server.logPath, "utf-8");
    const files = sentMessageFiles(log);
    const matching = [];
    for (const file of files) {
      const raw = await readFile(file, "utf-8");
      if (raw.includes(`Subject: ${args[0] ?? ""}`)) {
        matching.push(file);
      }
    }
    print(matching);
    break;
  }
  case "check-sent": {
    print(
      await checkSent(
        server,
        await user("primary"),
        await user("secondary"),
        args[0] ?? ""
      )
    );
    break;
  }
  case "read-only-password": {
    // Through the admin API with the Operator's app password, as `cubby app-password create
    // <label> --read-only` does.
    const address = env(`CUBBY_${(args[0] ?? "").toUpperCase()}`);
    const users = (await admin("/admin/users")) as {
      id: string;
      primaryAddress: string;
    }[];
    const owner = users.find((row) => row.primaryAddress === address);
    if (!owner) {
      throw new Error(`no User ${address}`);
    }
    const created = (await admin("/admin/app-passwords", {
      label: "checklist read-only",
      readOnly: true,
      userId: owner.id,
    })) as { secret: string };
    console.log(created.secret);
    break;
  }
  case "shared-label": {
    // The seed makes the Shared Account with no Address; its first, `shared@`, becomes its label,
    // the authzid a login acting as it sends (ADR 0071).
    const addresses = (await admin("/admin/addresses")) as {
      address: string;
    }[];
    if (!addresses.some((row) => row.address === SHARED_LABEL)) {
      await admin("/admin/addresses", {
        accountId: await sharedAccount(),
        address: SHARED_LABEL,
      });
    }
    console.log(SHARED_LABEL);
    break;
  }
  case "shared-email": {
    const primary = await user("primary");
    print(
      await emails(
        { ...primary, accountId: await sharedAccount() },
        args[0] ?? ""
      )
    );
    break;
  }
  default: {
    console.error(`unknown command ${command}; see the head of this file`);
    process.exit(2);
  }
}
