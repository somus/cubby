// What the real-client runs (aerc, meli) use to set the stage and check the outcome on the server:
// inbound delivery through wrangler's local email endpoint, JMAP reads as a seeded User, and the
// messages the Worker sent through its SEND binding, which locally only writes them to disk.
/* oxlint-disable no-await-in-loop -- polling one request at a time */
import { readFile } from "node:fs/promises";

import type { SeededUser } from "./seed";
import type { DevServer } from "./server";

const USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:submission",
];

type Invocation = [string, Record<string, unknown>, string];

interface MailboxSummary {
  id: string;
  name: string;
  role: string | null;
  parentId: string | null;
  totalEmails: number;
}

export interface EmailSummary {
  id: string;
  subject: string | null;
  messageId: string[] | null;
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  from: { email: string; name: string | null }[] | null;
  to: { email: string; name: string | null }[] | null;
}

/**
 * Calls the JMAP API as `user` with their app password, with the mail capabilities unless `using`
 * names others, and returns the method responses.
 */
export const jmap = async (
  server: DevServer,
  user: SeededUser,
  methodCalls: Invocation[],
  using = USING
): Promise<Invocation[]> => {
  const response = await server.request("/jmap/api", {
    body: JSON.stringify({ methodCalls, using }),
    headers: {
      authorization: `Bearer ${user.appPassword}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`JMAP request: HTTP ${response.status} ${text}`);
  }
  const responses = (JSON.parse(text) as { methodResponses: Invocation[] })
    .methodResponses;
  const failed = responses.find(([name]) => name === "error");
  if (failed) {
    throw new Error(`JMAP request: ${JSON.stringify(failed[1])}`);
  }
  return responses;
};

const listMailboxes = async (
  server: DevServer,
  user: SeededUser
): Promise<MailboxSummary[]> => {
  const [get] = await jmap(server, user, [
    [
      "Mailbox/get",
      {
        accountId: user.accountId,
        properties: ["id", "name", "role", "parentId", "totalEmails"],
      },
      "m",
    ],
  ]);
  return (get?.[1].list ?? []) as MailboxSummary[];
};

/** Every Email of `user` matching `filter` (all of them when omitted). */
const queryEmails = async (
  server: DevServer,
  user: SeededUser,
  filter: Record<string, unknown> | null = null
): Promise<EmailSummary[]> => {
  const responses = await jmap(server, user, [
    ["Email/query", { accountId: user.accountId, filter }, "q"],
    [
      "Email/get",
      {
        "#ids": { name: "Email/query", path: "/ids", resultOf: "q" },
        accountId: user.accountId,
        properties: [
          "id",
          "subject",
          "messageId",
          "mailboxIds",
          "keywords",
          "from",
          "to",
        ],
      },
      "g",
    ],
  ]);
  return (responses[1]?.[1].list ?? []) as EmailSummary[];
};

/** Delivers a raw message as inbound mail, as Email Routing would, through wrangler's local endpoint. */
export const deliver = async (
  server: DevServer,
  envelope: { from: string; to: string },
  raw: string
): Promise<void> => {
  const query = new URLSearchParams(envelope);
  const response = await server.request(`/cdn-cgi/local/email?${query}`, {
    body: raw,
    method: "POST",
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `local delivery to ${envelope.to}: HTTP ${response.status} ${text}`
    );
  }
};

// oxlint-disable-next-line no-control-regex -- ANSI colour codes in the wrangler log
const ANSI = /\u001B\[[0-9;]*m/gu;
const SENT =
  /send_email binding called with the following message:\s*\n\s*Email: (?<file>\S+)/gu;

/**
 * The files of the messages the Worker sent through its `SEND` binding, in order. Locally that
 * binding is Miniflare's stub: it delivers nothing, writes each message to a file and logs
 * `send_email binding called with the following message:` and then `Email: <path>`.
 */
export const sentMessageFiles = (wranglerLog: string): string[] =>
  [...wranglerLog.replaceAll(ANSI, "").matchAll(SENT)].map(
    (match) => match.groups?.file ?? ""
  );

/** The raw messages the Worker has sent so far. */
export const sentMessages = async (server: DevServer): Promise<string[]> => {
  const log = await readFile(server.logPath, "utf-8").catch(() => "");
  return Promise.all(
    sentMessageFiles(log).map((file) => readFile(file, "utf-8"))
  );
};

/** Polls `probe` until it returns a value; throws `what` once `timeoutMs` passes. */
export const poll = async <T>(
  probe: () => Promise<T | undefined>,
  what: string,
  timeoutMs = 20_000
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`${what} (waited ${timeoutMs / 1000} s)`);
    }
    await Bun.sleep(300);
  }
};

/** The role Mailboxes every Account has, by the names the server gives them. */
export const ROLE_MAILBOXES = [
  "Inbox",
  "Drafts",
  "Sent",
  "Trash",
  "Junk",
  "Archive",
];

/**
 * Throws when `user`'s Account has an All Mail Mailbox: Cubby keeps none (ADR 0011,
 * docs/adr/0011-no-stored-all-mail-mailbox.md).
 */
export const checkNoAllMailbox = async (
  server: DevServer,
  user: SeededUser
): Promise<void> => {
  const boxes = await listMailboxes(server, user);
  const all = boxes.find(
    (box) => box.role === "all" || box.name.toLowerCase() === "all mail"
  );
  if (all) {
    throw new Error(
      `the server lists the Mailbox ${all.name} (role ${all.role})`
    );
  }
};

/** The first Email of `user` whose subject contains `subject`, if any. */
export const findEmail = async (
  server: DevServer,
  user: SeededUser,
  subject: string
): Promise<EmailSummary | undefined> => {
  const [first] = await queryEmails(server, user, { subject });
  return first;
};

/** The names of the Mailboxes in `mailboxIds`, sorted. */
export const mailboxNames = async (
  server: DevServer,
  user: SeededUser,
  mailboxIds: Record<string, boolean>
): Promise<string[]> => {
  const boxes = await listMailboxes(server, user);
  return Object.keys(mailboxIds)
    .map((id) => boxes.find((box) => box.id === id)?.name ?? id)
    .toSorted();
};

/** Waits until the Email with `subject` is in exactly the Mailboxes named `want`. */
export const waitForMailboxes = (
  server: DevServer,
  user: SeededUser,
  subject: string,
  want: string[],
  timeoutMs?: number
): Promise<string[]> =>
  poll(
    async () => {
      const email = await findEmail(server, user, subject);
      if (!email) {
        return;
      }
      const have = await mailboxNames(server, user, email.mailboxIds);
      return have.join(",") === want.toSorted().join(",") ? have : undefined;
    },
    `"${subject}" is not in exactly ${want.join(" + ")}`,
    timeoutMs
  );

/**
 * Checks a message the client sent as `from` to `to`: the Sent copy (in Sent alone, no `$draft`,
 * from the Account's own Address), the message the Worker handed its SEND binding, and,
 * after delivering that message back through the local email endpoint as Email Routing would, the
 * copy `to` received. Returns where each copy is.
 */
export const checkSent = async (
  server: DevServer,
  from: SeededUser,
  to: SeededUser,
  subject: string
): Promise<{ sent: string[]; received: string[] }> => {
  const sent = await waitForMailboxes(server, from, subject, ["Sent"]);
  const email = await findEmail(server, from, subject);
  if (email?.keywords.$draft) {
    throw new Error("the Sent copy still has $draft");
  }
  if (email?.from?.[0]?.email !== from.address) {
    throw new Error(`the Sent copy is from ${email?.from?.[0]?.email}`);
  }
  const raw = await poll(
    async () => {
      const messages = await sentMessages(server);
      return messages.find((message) =>
        message.includes(`Subject: ${subject}`)
      );
    },
    "the Worker did not send the message through its SEND binding",
    30_000
  );
  const address = from.address.replaceAll(
    /[$()*+.?[\\\]^{|}]/gu,
    String.raw`\$&`
  );
  if (!new RegExp(`^From: .*${address}`, "mu").test(raw)) {
    throw new Error("the sent message's From is not the Account's Address");
  }
  await deliver(server, { from: from.address, to: to.address }, raw);
  const received = await poll(
    () => findEmail(server, to, subject),
    `${to.address} did not receive the sent message`
  );
  const theirs = await mailboxNames(server, to, received.mailboxIds);
  if (!theirs.includes("Inbox")) {
    throw new Error(
      `the received copy is in ${theirs.join(" + ")}, not the Inbox`
    );
  }
  return { received: theirs, sent };
};
