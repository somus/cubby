// The cubby-mcp suite: the real `cubby` CLI as a process against `wrangler dev` or the deployed
// staging Worker. `cubby mcp` is driven over stdio by the MCP SDK's own client, as an agent's host
// would start it, with an app password scoped to the primary User's Account (ADR 0056); a few plain
// commands run beside it. The CLI under test is the host binary, built from this checkout by
// `bun run --filter @cubby/cli build`, unless CUBBY_CLI_BIN names another binary or `source`
// (`bun packages/cli/src/index.ts`). Mail goes only to the run's secondary User.
/* oxlint-disable no-await-in-loop -- checks run one after another against one server */
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { runEnv } from "../env";
import { checkSent, findEmail, poll, waitForMailboxes } from "../mail";
import { REPO_ROOT } from "../paths";
import type { SeededUser } from "../seed";
import type { DevServer } from "../server";
import { filtered, log, must, SuiteUnavailableError } from "../suite";
import type { RunContext, Suite } from "../suite";
import type { ActualResult } from "../table";

const CLI_SOURCE = path.join(REPO_ROOT, "packages/cli/src/index.ts");
const CLI_BUILT = path.join(REPO_ROOT, "packages/cli/dist/cubby");

/**
 * The MCP server's tool names, sorted: a public contract agents' hosts are configured against, so a
 * rename or removal is a difference here.
 */
const TOOLS = [
  "create_contact",
  "create_event",
  "delete_contact",
  "delete_event",
  "download_blob",
  "jmap_request",
  "list_address_books",
  "list_calendars",
  "list_grants",
  "list_mailboxes",
  "read_contact",
  "read_email",
  "read_event",
  "search_contacts",
  "search_emails",
  "search_events",
  "send_email",
  "session",
  "set_grant",
  "update_contact",
  "update_emails",
  "update_event",
  "upload_blob",
];

/** The most bytes `upload_blob` takes and `download_blob` returns of a binary blob (packages/cli/README.md). */
const MAX_BLOB_BYTES = 144_000;
/** How long a send to the secondary User may take to come back through Email Routing on staging. */
const STAGING_RECEIVE_MS = 120_000;

/** The command that starts the CLI under test, set by `prepare`. */
let cli: string[] = [];

const prepare: Suite["prepare"] = async () => {
  const chosen = process.env.CUBBY_CLI_BIN;
  if (chosen === "source") {
    cli = [process.execPath, CLI_SOURCE];
  } else if (chosen) {
    cli = [path.resolve(chosen)];
    if (!(await Bun.file(cli[0] as string).exists())) {
      throw new SuiteUnavailableError(`CUBBY_CLI_BIN names no file: ${chosen}`);
    }
  } else {
    // Built each run, so a binary left from an older checkout is never the one tested.
    try {
      await must(
        [process.execPath, "run", "--filter", "@cubby/cli", "build"],
        REPO_ROOT
      );
      cli = [CLI_BUILT];
    } catch (error) {
      log(
        `cubby-mcp: building the host binary failed (${error instanceof Error ? error.message : String(error)}); running the source with bun instead`
      );
      cli = [process.execPath, CLI_SOURCE];
    }
  }
  log(`cubby-mcp: the CLI under test is ${cli.join(" ")}`);
  return REPO_ROOT;
};

/** A check's outcome: a pass, or a failure naming each thing that went wrong. */
const outcome = (failures: string[]): ActualResult =>
  failures.length === 0
    ? { required: true, status: "pass" }
    : { error: failures.join("; "), failures, required: true, status: "fail" };

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Throws `message` unless `condition` holds. */
const expect = (condition: boolean, message: string): void => {
  if (!condition) {
    throw new Error(message);
  }
};

interface Content {
  type: string;
  text?: string;
  resource?: { blob?: string };
}

/** What one suite run shares between its checks. */
interface McpRun {
  context: RunContext;
  client: Client;
  /** The scoped app password the MCP server and the JMAP commands run as. */
  scoped: string;
  version: string;
  tag: string;
}

/** Calls a tool; returns its content, or throws its error text when it is marked an error. */
const callTool = async (
  run: McpRun,
  name: string,
  args: Record<string, unknown> = {}
): Promise<Content[]> => {
  const result = await run.client.callTool({ arguments: args, name });
  const content = result.content as Content[];
  expect(result.isError !== true, `${name}: ${content[0]?.text ?? "error"}`);
  return content;
};

/** A tool's first content, parsed as the JSON every typed tool returns. */
const callJson = async <T>(
  run: McpRun,
  name: string,
  args: Record<string, unknown> = {}
): Promise<T> => {
  const [first] = await callTool(run, name, args);
  return JSON.parse(first?.text ?? "");
};

/**
 * Runs `check`, recording its outcome under `id`: the failures it returns, or the error it threw as
 * its one failure.
 */
const record = async (
  results: Map<string, ActualResult>,
  id: string,
  check: () => Promise<unknown>
): Promise<void> => {
  try {
    const failures = await check();
    results.set(id, outcome(Array.isArray(failures) ? failures : []));
  } catch (error) {
    results.set(id, outcome([messageOf(error)]));
  }
};

/** Mints an app password for `user` through the admin API, limited to `accountIds`. */
const scopedPassword = async (
  server: DevServer,
  operator: string,
  user: SeededUser
): Promise<string> => {
  const response = await server.request("/admin/app-passwords", {
    body: JSON.stringify({
      accountIds: [user.accountId],
      label: "cubby-mcp",
      userId: user.userId,
    }),
    headers: {
      authorization: `Bearer ${operator}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`create a scoped app password: HTTP ${response.status}`);
  }
  return (JSON.parse(text) as { secret: string }).secret;
};

/**
 * The CLI's environment: the target and a credential, the run's CA, and a home of its own, so the
 * Operator's `profiles.json` (and any tokenCommand in it) is never read.
 */
const cliEnv = (context: RunContext, token: string): Record<string, string> =>
  runEnv({
    CUBBY_TOKEN: token,
    CUBBY_URL: context.server.origin,
    HOME: path.join(context.dir, "home"),
    NODE_EXTRA_CA_CERTS: context.tls.caPath,
  });

/** One plain CLI command as a process: its exit code and output; stderr goes to `cli.log`. */
const runCommand = async (
  context: RunContext,
  token: string,
  args: string[]
): Promise<{ code: number; stdout: string }> => {
  const child = Bun.spawn([...cli, ...args], {
    cwd: context.dir,
    env: cliEnv(context, token),
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  await appendFile(
    path.join(context.dir, "cli.log"),
    `$ cubby ${args.join(" ")}\nexit ${code}\n${stderr}\n`
  );
  return { code, stdout };
};

/** The plain commands: the version, an admin listing as the Operator, and the scope's limits. */
const runCommands = async (
  run: McpRun,
  results: Map<string, ActualResult>
): Promise<void> => {
  const { context } = run;
  const { fixtures } = context;
  await record(results, "cli/version", async () => {
    const { code, stdout } = await runCommand(context, "", ["--version"]);
    expect(code === 0, `exit ${code}`);
    expect(
      stdout.trim() === run.version,
      `printed ${stdout.trim()}, not the package version`
    );
  });
  await record(results, "cli/user-list", async () => {
    const { code, stdout } = await runCommand(
      context,
      fixtures.operator.appPassword,
      ["user", "list", "--json"]
    );
    expect(code === 0, `exit ${code}`);
    const users = JSON.parse(stdout) as { primaryAddress?: string }[];
    expect(Array.isArray(users), "the output is not a JSON array");
    expect(
      users.some((user) => user.primaryAddress === fixtures.primary.address),
      "the primary User is not listed"
    );
  });
  // ADR 0056: a scoped app password cannot use the admin API; the CLI exits 4 (forbidden).
  await record(results, "cli/scoped-admin-refused", async () => {
    const { code } = await runCommand(context, run.scoped, [
      "user",
      "list",
      "--json",
    ]);
    expect(code === 4, `exit ${code}, not 4`);
  });
  await record(results, "cli/identity-list", async () => {
    const { code, stdout } = await runCommand(context, run.scoped, [
      "identity",
      "list",
      "--json",
    ]);
    expect(code === 0, `exit ${code}`);
    const listed = JSON.stringify(JSON.parse(stdout));
    expect(
      listed.includes(`"${fixtures.primary.address}"`),
      "the primary User's Identity is not listed"
    );
  });
};

/** Random bytes uploaded and downloaded back; failures name what differed. */
const roundTrip = async (run: McpRun, size: number): Promise<string[]> => {
  const bytes = randomBytes(size);
  const uploaded = await callJson<{ blobId: string; size: number }>(
    run,
    "upload_blob",
    { content: bytes.toString("base64"), type: "application/octet-stream" }
  );
  expect(uploaded.size === size, `uploaded ${uploaded.size} bytes`);
  const content = await callTool(run, "download_blob", {
    blobId: uploaded.blobId,
    type: "application/octet-stream",
  });
  const blob = content.find((part) => part.type === "resource")?.resource?.blob;
  expect(blob !== undefined, "download_blob returned no resource");
  return Buffer.from(blob ?? "", "base64").equals(bytes)
    ? []
    : ["the downloaded bytes differ from the uploaded ones"];
};

/** A known message made through jmap_request, found, read, flagged and read again. */
const runMessageChecks = async (
  run: McpRun,
  results: Map<string, ActualResult>,
  inboxId: string | undefined
): Promise<void> => {
  const { primary } = run.context.fixtures;
  const subject = `cubby-mcp message ${run.tag}`;
  const body = `The body of ${run.tag}, made through jmap_request.`;
  let emailId: string | undefined;
  await record(results, "mcp/jmap-request", async () => {
    expect(inboxId !== undefined, "no Inbox was listed");
    const { methodResponses } = await callJson<{
      methodResponses: [string, Record<string, unknown>, string][];
    }>(run, "jmap_request", {
      methodCalls: [
        [
          "Email/set",
          {
            accountId: primary.accountId,
            create: {
              m: {
                bodyValues: { b: { value: body } },
                from: [{ email: "alice@example.net", name: "Alice" }],
                mailboxIds: { [inboxId ?? ""]: true },
                subject,
                textBody: [{ partId: "b", type: "text/plain" }],
                to: [{ email: primary.address }],
              },
            },
          },
          "0",
        ],
      ],
    });
    const created = methodResponses[0]?.[1].created as
      | Record<string, { id: string }>
      | undefined;
    emailId = created?.m?.id;
    expect(
      emailId !== undefined,
      `Email/set created nothing: ${JSON.stringify(methodResponses[0]?.[1].notCreated ?? null)}`
    );
  });
  await record(results, "mcp/search-emails", async () => {
    const found = await poll(async () => {
      const page = await callJson<{ emails: { id: string }[] }>(
        run,
        "search_emails",
        { filter: { subject: run.tag } }
      );
      return page.emails.length > 0 ? page.emails : undefined;
    }, "search_emails found nothing");
    expect(
      found.length === 1 && found[0]?.id === emailId,
      `search_emails found ${found.length} Emails, not the one made`
    );
  });
  const read = () =>
    callJson<{
      subject: string;
      body: string;
      keywords: Record<string, boolean>;
    }>(run, "read_email", { id: emailId ?? "" });
  await record(results, "mcp/read-email", async () => {
    const email = await read();
    expect(email.subject === subject, "the subject differs");
    expect(email.body.includes(body), "the body differs");
  });
  await record(results, "mcp/update-emails", async () => {
    const updated = await callJson<{ updated: string[] }>(
      run,
      "update_emails",
      { ids: [emailId ?? ""], keywords: { $flagged: true } }
    );
    expect(
      updated.updated.includes(emailId ?? ""),
      "the Email is not in updated"
    );
    const email = await read();
    expect(email.keywords.$flagged === true, "a second read lacks $flagged");
  });
};

/**
 * A weekly event of three made in the default Calendar, found expanded in its window, read, one
 * occurrence moved, and deleted.
 */
const runEventChecks = async (
  run: McpRun,
  results: Map<string, ActualResult>
): Promise<void> => {
  await record(results, "mcp/calendar-events", async () => {
    const { calendars } = await callJson<{
      calendars: { id: string; isDefault: boolean }[];
    }>(run, "list_calendars");
    const calendarId = calendars.find((calendar) => calendar.isDefault)?.id;
    expect(calendarId !== undefined, "list_calendars listed no default");
    const title = `cubby-mcp event ${run.tag}`;
    const { eventId } = await callJson<{ eventId: string }>(
      run,
      "create_event",
      {
        calendarId,
        event: {
          duration: "PT30M",
          recurrenceRule: { count: 3, frequency: "weekly" },
          start: "2027-01-04T10:00:00",
          timeZone: "Europe/Berlin",
          title,
        },
      }
    );
    const window = {
      after: "2027-01-01T00:00:00",
      before: "2027-02-01T00:00:00",
      text: run.tag,
    };
    const search = () =>
      callJson<{ events: { id: string; title: string; utcStart: string }[] }>(
        run,
        "search_events",
        { expandRecurrences: true, filter: window }
      );
    const { events } = await search();
    expect(
      events.length === 3 && events.every((event) => event.title === title),
      `search_events found ${events.length} occurrences, not 3`
    );
    expect(
      events[0]?.utcStart === "2027-01-04T09:00:00Z",
      `the first occurrence starts ${events[0]?.utcStart}`
    );
    const { event } = await callJson<{ event: { title: string } }>(
      run,
      "read_event",
      { id: eventId }
    );
    expect(event.title === title, "read_event read another title");
    const second = events[1]?.id ?? "";
    await callJson(run, "update_event", {
      id: second,
      patch: { title: `${title} moved` },
    });
    const moved = await search();
    expect(
      moved.events.find((entry) => entry.id === second)?.title ===
        `${title} moved` && moved.events[0]?.title === title,
      "update_event through a synthetic id did not change that occurrence alone"
    );
    await callJson(run, "delete_event", { id: eventId });
    const after = await search();
    expect(after.events.length === 0, "the event is still found once deleted");
  });
};

/** A contact made in the default Address book, found, read, changed and deleted. */
const runContactChecks = async (
  run: McpRun,
  results: Map<string, ActualResult>
): Promise<void> => {
  await record(results, "mcp/contacts", async () => {
    const { addressBooks } = await callJson<{
      addressBooks: { id: string; isDefault: boolean }[];
    }>(run, "list_address_books");
    const addressBookId = addressBooks.find((book) => book.isDefault)?.id;
    expect(addressBookId !== undefined, "list_address_books listed no default");
    const email = `${run.tag}@example.net`;
    const { contactId } = await callJson<{ contactId: string }>(
      run,
      "create_contact",
      {
        addressBookId,
        contact: {
          emails: { e1: { address: email } },
          name: { full: `Ada ${run.tag}` },
        },
      }
    );
    const search = () =>
      callJson<{ contacts: { id: string }[] }>(run, "search_contacts", {
        filter: { text: run.tag },
      });
    const { contacts } = await search();
    expect(
      contacts.length === 1 && contacts[0]?.id === contactId,
      `search_contacts found ${contacts.length} contacts, not the one made`
    );
    await callJson(run, "update_contact", {
      id: contactId,
      patch: { "name/full": `Ada Lovelace ${run.tag}` },
    });
    const { contact } = await callJson<{
      contact: {
        name: { full: string };
        emails: Record<string, { address: string }>;
      };
    }>(run, "read_contact", { id: contactId });
    expect(
      contact.name.full === `Ada Lovelace ${run.tag}` &&
        contact.emails.e1?.address === email,
      "read_contact read another name or email"
    );
    await callJson(run, "delete_contact", { id: contactId });
    const after = await search();
    expect(
      after.contacts.length === 0,
      "the contact is still found once deleted"
    );
  });
};

/** send_email to the secondary User, then the copy filed in Sent and the one received. */
const runSend = async (
  run: McpRun,
  results: Map<string, ActualResult>
): Promise<void> => {
  const { fixtures, server, target } = run.context;
  const subject = `cubby-mcp send ${run.tag}`;
  await record(results, "mcp/send-email", async () => {
    // On staging the User is shared with the mode's other suites, which may add Identities.
    const sent = await callJson<{ submissionId?: string }>(run, "send_email", {
      from: fixtures.primary.address,
      subject,
      text: `Sent through cubby mcp, ${run.tag}.`,
      to: [{ email: fixtures.secondary.address }],
    });
    expect(sent.submissionId !== undefined, "no submissionId");
    if (target === "local") {
      // Locally the SEND stub holds the message; it is delivered back as Email Routing would.
      await checkSent(server, fixtures.primary, fixtures.secondary, subject);
      return;
    }
    await waitForMailboxes(server, fixtures.primary, subject, ["Sent"]);
    await poll(
      () => findEmail(server, fixtures.secondary, subject),
      `${fixtures.secondary.address} did not receive the message`,
      STAGING_RECEIVE_MS
    );
  });
};

/** The MCP checks, one client session against `cubby mcp`. */
const runMcp = async (
  run: McpRun,
  results: Map<string, ActualResult>
): Promise<void> => {
  const { primary } = run.context.fixtures;
  await record(results, "mcp/initialize", () => {
    const server = run.client.getServerVersion();
    expect(server?.name === "cubby", `server name ${server?.name}`);
    expect(
      server?.version === run.version,
      `server version ${server?.version}, not the package version`
    );
    return Promise.resolve();
  });
  await record(results, "mcp/tools", async () => {
    const { tools } = await run.client.listTools();
    const names = new Set(tools.map((tool) => tool.name));
    return [
      ...TOOLS.filter((name) => !names.has(name)).map(
        (name) => `missing ${name}`
      ),
      ...[...names]
        .filter((name) => !TOOLS.includes(name))
        .toSorted()
        .map((name) => `unexpected ${name}`),
    ];
  });
  await record(results, "mcp/session", async () => {
    const session = await callJson<{
      username: string;
      accounts: Record<string, unknown>;
      primaryAccounts: Record<string, string>;
    }>(run, "session");
    expect(session.username === primary.address, "another username");
    // The password is scoped to the Personal Account, so the Shared Account is not in the Session.
    expect(
      Object.keys(session.accounts).join(",") === primary.accountId,
      `the Session lists ${Object.keys(session.accounts).length} Accounts, not only the scoped one`
    );
    expect(
      session.primaryAccounts["urn:ietf:params:jmap:mail"] ===
        primary.accountId,
      "another primary mail Account"
    );
  });
  let inboxId: string | undefined;
  await record(results, "mcp/list-mailboxes", async () => {
    const listed = await callJson<{
      total: number;
      mailboxes: { id: string; role: string | null }[];
    }>(run, "list_mailboxes");
    inboxId = listed.mailboxes.find((box) => box.role === "inbox")?.id;
    const roles = new Set(listed.mailboxes.map((box) => box.role));
    return [
      ...["inbox", "drafts", "sent"]
        .filter((role) => !roles.has(role))
        .map((role) => `no ${role} Mailbox`),
      ...(listed.total === listed.mailboxes.length
        ? []
        : ["total differs from the Mailboxes listed"]),
    ];
  });
  await runMessageChecks(run, results, inboxId);
  await runEventChecks(run, results);
  await runContactChecks(run, results);
  await record(results, "mcp/blob-round-trip", () => roundTrip(run, 4096));
  await record(results, "mcp/blob-round-trip-at-limit", () =>
    roundTrip(run, MAX_BLOB_BYTES)
  );
  await record(results, "mcp/blob-over-limit-refused", async () => {
    const result = await run.client.callTool({
      arguments: {
        content: randomBytes(MAX_BLOB_BYTES + 1).toString("base64"),
        type: "application/octet-stream",
      },
      name: "upload_blob",
    });
    const text = (result.content as Content[])[0]?.text ?? "";
    expect(
      result.isError === true && text.startsWith("tooLarge:"),
      "upload_blob took a blob past its limit"
    );
  });
  await runSend(run, results);
};

const run = async (context: RunContext): Promise<Map<string, ActualResult>> => {
  const { dir, filter, fixtures, server } = context;
  await mkdir(path.join(dir, "home"), { recursive: true });
  const { version } = JSON.parse(
    await readFile(path.join(REPO_ROOT, "package.json"), "utf-8")
  ) as { version: string };
  const scoped = await scopedPassword(
    server,
    fixtures.operator.appPassword,
    fixtures.primary
  );
  const [command = "", ...args] = cli;
  const transport = new StdioClientTransport({
    args: [...args, "mcp"],
    command,
    cwd: dir,
    env: cliEnv(context, scoped),
    stderr: "pipe",
  });
  const stderr: Buffer[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  const client = new Client({ name: "cubby-conformance", version });
  context.track(() => client.close());
  const results = new Map<string, ActualResult>();
  const mcpRun: McpRun = {
    client,
    context,
    scoped,
    tag: `t${Date.now().toString(36)}${randomBytes(3).toString("hex")}`,
    version,
  };
  try {
    await client.connect(transport);
    log(
      `[cubby-mcp] ${cli.join(" ")} mcp: ${JSON.stringify(client.getServerVersion())}`
    );
    await runMcp(mcpRun, results);
  } finally {
    await client.close();
    await writeFile(path.join(dir, "mcp-stderr.log"), Buffer.concat(stderr));
  }
  await runCommands(mcpRun, results);
  return filtered(results, filter);
};

export const cubbyMcp: Suite = {
  // The outbound sandbox on, as on staging: a recipient outside the run's Domain is refused.
  devVars: () => ({ OUTBOUND_RECIPIENT_SCOPE: "own-domains" }),
  // The CLI sends its app password as a Bearer token.
  modes: ["bearer"],
  name: "cubby-mcp",
  needsEdge: false,
  needsRelay: false,
  prepare,
  run,
  tablePath: path.join(
    import.meta.dirname,
    "..",
    "..",
    "expected",
    "cubby-mcp.json"
  ),
};
