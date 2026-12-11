// docs/mcp.md is the MCP tools' contract: its tool sections, inputs tables and annotations table
// must say what `mcpServer` registers, and its Returns tables and problem codes what the tools
// return. Each input row's type, required and limits cells are rendered here from the JSON Schema
// the server publishes, so a changed schema fails until the doc says the same.
import { readFile } from "node:fs/promises";
import path from "node:path";

import { PERMISSIONS } from "@cubby/model";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, test, vi } from "vitest";

import { mcpServer, TOOL_NEEDS } from "../src/mcp";

interface Schema {
  type?: string;
  format?: string;
  pattern?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema | Schema[];
  additionalProperties?: Schema | boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
}

const DOC = path.resolve(import.meta.dirname, "../../../docs/mcp.md");
const PRINTABLE = "^[\\u0020-\\u007E]+$";
const HINTS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

const typeOf = (schema: Schema): string => {
  if (schema.type === "array") {
    return Array.isArray(schema.items)
      ? `[${schema.items.map(typeOf).join(", ")}]`
      : `array of ${typeOf(schema.items ?? {})}`;
  }
  if (schema.type === "string" && schema.format === "email") {
    return "email";
  }
  if (
    schema.type === "object" &&
    typeof schema.additionalProperties === "object" &&
    schema.additionalProperties.type !== undefined
  ) {
    return `object of ${schema.additionalProperties.type}`;
  }
  return schema.type ?? "any";
};

const n = (value: number) => value.toLocaleString("en-US");

const range = (
  min: number | undefined,
  max: number | undefined,
  unit: string
): string[] => {
  const upper = max === Number.MAX_SAFE_INTEGER ? undefined : max;
  if (min !== undefined && upper !== undefined) {
    return [`${n(min)} to ${n(upper)}${unit}`];
  }
  if (min === 1 && unit) {
    return ["not empty"];
  }
  if (min !== undefined) {
    return [`at least ${n(min)}${unit}`];
  }
  return upper === undefined ? [] : [`at most ${n(upper)}${unit}`];
};

const limitsOf = (schema: Schema): string =>
  [
    ...range(schema.minimum, schema.maximum, ""),
    ...range(schema.minLength, schema.maxLength, " characters"),
    ...range(schema.minItems, schema.maxItems, " items"),
    ...(schema.pattern === PRINTABLE ? ["printable ASCII"] : []),
  ].join("; ");

/** `field | type | required | limits` for each property, an array's entry fields as `name[].field`. */
const rows = (schema: Schema, prefix = ""): string[] =>
  Object.entries(schema.properties ?? {}).flatMap(([name, property]) => {
    const required = schema.required?.includes(name) ? "yes" : "no";
    const own = `${prefix}${name} | ${typeOf(property)} | ${required} | ${limitsOf(property)}`;
    const items = Array.isArray(property.items) ? undefined : property.items;
    return [own, ...(items ? rows(items, `${prefix}${name}[].`) : [])];
  });

/** The text under `### \`tool\`` up to the next heading. */
const toolSection = (doc: string, tool: string): string => {
  const start = doc.indexOf(`\n### \`${tool}\`\n`);
  const end = doc.slice(start + 1).search(/\n#{2,3} /u);
  return doc.slice(start, end === -1 ? undefined : start + 1 + end);
};

/** The cells of each row of the table whose first header cell is `header`, backticks removed. */
const tableRows = (section: string, header: string): string[][] => {
  const lines = section.split("\n").map((line) => line.trim());
  const start = lines.findIndex((line) => line.startsWith(`| ${header} |`));
  if (start === -1) {
    return [];
  }
  const end = lines.findIndex(
    (line, index) => index > start && !line.startsWith("|")
  );
  return lines.slice(start + 2, end === -1 ? undefined : end).map((line) =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim().replaceAll("`", ""))
  );
};

/** The inputs table of `tool`, each row as `field | type | required | limits`. */
const documentedRows = (doc: string, tool: string): string[] =>
  tableRows(toolSection(doc, tool), "Field").map((cells) =>
    cells.slice(0, 4).join(" | ")
  );

test("docs/mcp.md documents every tool, input and annotation the server registers", async () => {
  // With no Session to read, every tool is offered.
  const started = await mcpServer(
    { token: "unused", url: "http://localhost:8787/" },
    {
      fetch: vi
        .fn<typeof fetch>()
        .mockRejectedValue(new TypeError("fetch failed")),
    }
  );
  const server = started.unwrap();
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "doc", version: "1" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  const doc = await readFile(DOC, "utf-8");

  const headings = [...doc.matchAll(/^### `(?<name>[a-z_]+)`$/gmu)].map(
    (match) => match.groups?.name
  );
  expect(headings.toSorted()).toEqual(
    tools.map((tool) => tool.name).toSorted()
  );

  for (const tool of tools) {
    expect(
      documentedRows(doc, tool.name).toSorted(),
      `the inputs table of ${tool.name}`
    ).toEqual(rows(tool.inputSchema as Schema).toSorted());
    const hints = HINTS.map((hint) => {
      const value = tool.annotations?.[hint];
      return value === undefined ? "-" : String(value);
    });
    expect(doc, `the annotations of ${tool.name}`).toContain(
      `| \`${tool.name}\` | ${hints.join(" | ")} |`
    );
  }
  await client.close();
});

// The Returns tables and the error codes, checked against what the tools return from a fake
// deployment. The fake answers a /get with the properties the tool asked for, so a property the
// tool stops or starts asking for changes the result.

const MAIL = "urn:ietf:params:jmap:mail";
const SESSION = {
  accounts: {
    A1: {
      accountCapabilities: { [MAIL]: {} },
      isPersonal: true,
      isReadOnly: false,
      name: "agent@example.com",
    },
  },
  capabilities: {
    "urn:ietf:params:jmap:core": { maxCallsInRequest: 16 },
    [MAIL]: {},
  },
  downloadUrl:
    "http://localhost:8787/jmap/download/{accountId}/{blobId}/{name}?type={type}",
  primaryAccounts: { [MAIL]: "A1" },
  state: "s1",
  uploadUrl: "http://localhost:8787/jmap/upload/{accountId}",
  username: "agent@example.com",
};
const ADDRESS = [{ email: "ada@example.net", name: "Ada" }];
/** Every property an Email has here, those no tool asks for included. */
const EMAIL: Record<string, unknown> = {
  attachments: [
    {
      blobId: "b2",
      charset: null,
      disposition: "attachment",
      name: "a.pdf",
      partId: "2",
      size: 10,
      type: "application/pdf",
    },
  ],
  bcc: null,
  blobId: "b1",
  bodyValues: { "1": { isTruncated: false, value: "Hello" } },
  cc: null,
  from: ADDRESS,
  hasAttachment: true,
  headers: [],
  inReplyTo: null,
  keywords: { $seen: true },
  mailboxIds: { "mb-in": true },
  messageId: ["m1@example.net"],
  preview: "p".repeat(1000),
  receivedAt: "2026-12-05T10:00:00Z",
  references: null,
  replyTo: null,
  sentAt: "2026-12-05T09:59:00Z",
  size: 1234,
  subject: "Hello",
  textBody: [{ partId: "1" }],
  threadId: "t1",
  to: ADDRESS,
};
/** Three Mailboxes with roles, then enough with long names to pass a result's 40,000 bytes. */
const MAILBOXES = [
  ...["inbox", "drafts", "sent"].map((role) => ({ id: `mb-${role}`, role })),
  ...Array.from({ length: 300 }, (_, index) => ({
    id: `mb${index}`,
    role: null,
  })),
].map((mailbox) => ({
  ...mailbox,
  myRights: {},
  name: `Folder ${"n".repeat(150)}`,
  parentId: null,
  sortOrder: 0,
  totalEmails: 3,
  unreadEmails: 1,
}));

/** An occurrence of a recurring event, with properties no tool asks for. */
const EVENT: Record<string, unknown> = {
  "@type": "Event",
  baseEventId: "ev1",
  calendarIds: { c1: true },
  description: "Weekly",
  duration: "PT30M",
  isDraft: false,
  recurrenceId: "2026-12-14T10:00:00",
  recurrenceRule: null,
  showWithoutTime: false,
  start: "2026-12-14T10:00:00",
  status: "confirmed",
  timeZone: "Europe/Berlin",
  title: `Standup ${"t".repeat(500)}`,
  uid: "u1",
  utcEnd: "2026-12-14T09:30:00Z",
  utcStart: "2026-12-14T09:00:00Z",
};
const CARD: Record<string, unknown> = {
  "@type": "Card",
  addressBookIds: { b1: true },
  emails: { e1: { address: "ada@example.net" } },
  kind: "individual",
  name: { full: `Ada ${"l".repeat(500)}` },
  notes: { n1: { note: "Met at the conference" } },
  organizations: { o1: { name: "Analytical Engines" } },
  phones: { p1: { number: "+1-555-0100" } },
  uid: "u2",
  version: "1.0",
};
const RIGHTS = { mayRead: true, mayWrite: true };
/** Enough Calendars and Address books with long names to pass a result's 40,000 bytes. */
const LONG_NAME = `Shared ${"n".repeat(150)}`;
const CALENDARS = Array.from({ length: 300 }, (_, index) => ({
  color: "#3366ff",
  description: null,
  id: `c${index}`,
  includeInAvailability: "all",
  isDefault: index === 0,
  isSubscribed: true,
  isVisible: true,
  myRights: RIGHTS,
  name: LONG_NAME,
  sortOrder: 0,
  timeZone: "Europe/Berlin",
}));
const ADDRESS_BOOKS = Array.from({ length: 300 }, (_, index) => ({
  description: null,
  id: `b${index}`,
  isDefault: index === 0,
  isSubscribed: true,
  myRights: RIGHTS,
  name: LONG_NAME,
  sortOrder: 0,
}));

const pick = (
  entry: Record<string, unknown>,
  properties: unknown
): Record<string, unknown> =>
  Array.isArray(properties)
    ? Object.fromEntries(
        properties.flatMap((key: string) =>
          key in entry ? [[key, entry[key]]] : []
        )
      )
    : entry;

/** The ids a /get names, else a page's worth when it reads them by back-reference. */
const idsOf = (args: Record<string, unknown>): string[] =>
  Array.isArray(args.ids)
    ? (args.ids as string[])
    : Array.from({ length: 100 }, (_, index) => `x${index}`);

const emailGet = (args: Record<string, unknown>) => {
  const ids = Array.isArray(args.ids)
    ? (args.ids as string[])
    : Array.from({ length: 100 }, (_, index) => `e${index}`);
  return {
    list: ids
      .filter((id) => id !== "missing")
      .map((id) => {
        const email = pick({ ...EMAIL, id }, args.properties);
        return Array.isArray(email.attachments)
          ? {
              ...email,
              attachments: email.attachments.map((part) =>
                pick(part as Record<string, unknown>, args.bodyProperties)
              ),
            }
          : email;
      }),
  };
};

const answer = (
  name: string,
  args: Record<string, unknown>
): Record<string, unknown> => {
  switch (name) {
    case "Mailbox/get": {
      return { list: MAILBOXES.map((box) => pick(box, args.properties)) };
    }
    case "Email/query": {
      return {
        ids: Array.from({ length: Number(args.limit) }, (_, i) => `e${i}`),
        position: args.position,
        total: 250,
      };
    }
    case "Email/get": {
      return emailGet(args);
    }
    case "Identity/get": {
      return {
        list: [{ email: "agent@example.com", id: "i1", name: "Agent" }],
      };
    }
    case "Email/set": {
      return args.create
        ? { created: { draft: { id: "e9" } } }
        : { notUpdated: { e2: { type: "notFound" } }, updated: { e1: null } };
    }
    case "EmailSubmission/set": {
      return { created: { send: { id: "s1", undoStatus: "final" } } };
    }
    case "Grant/get": {
      return {
        list: [
          {
            email: "ada@example.net",
            id: "g1",
            isOwner: false,
            name: "Ada",
            principalId: "P1",
            role: "member",
          },
        ],
      };
    }
    case "Grant/set": {
      return { updated: { g1: null } };
    }
    case "Calendar/get": {
      return { list: CALENDARS.map((entry) => pick(entry, args.properties)) };
    }
    case "AddressBook/get": {
      return {
        list: ADDRESS_BOOKS.map((entry) => pick(entry, args.properties)),
      };
    }
    case "CalendarEvent/query":
    case "ContactCard/query": {
      return {
        ids: Array.from({ length: Number(args.limit) }, (_, i) => `x${i}`),
        position: args.position,
        total: 250,
      };
    }
    case "CalendarEvent/get": {
      return {
        list: idsOf(args).map((id) => pick({ ...EVENT, id }, args.properties)),
      };
    }
    case "ContactCard/get": {
      return {
        list: idsOf(args).map((id) => pick({ ...CARD, id }, args.properties)),
      };
    }
    case "CalendarEvent/set":
    case "ContactCard/set": {
      if (args.create) {
        return { created: { new: { id: "x9" } } };
      }
      return args.update ? { updated: { x1: null } } : { destroyed: ["x1"] };
    }
    default: {
      return { list: [] };
    }
  }
};

/** A fake deployment: the Session, /jmap/api through `answers`, a text blob and uploads. */
const deployment = (session: unknown = SESSION, answers = answer) =>
  vi.fn<typeof fetch>().mockImplementation((input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/jmap") {
      return Promise.resolve(Response.json(session));
    }
    if (url.pathname.startsWith("/jmap/download/")) {
      return Promise.resolve(
        new Response("Hello", {
          headers: { "content-length": "5", "content-type": "text/plain" },
        })
      );
    }
    if (url.pathname.startsWith("/jmap/upload/")) {
      return Promise.resolve(
        Response.json({
          accountId: "A1",
          blobId: "b9",
          size: 5,
          type: "text/plain",
        })
      );
    }
    const body = JSON.parse(String(init?.body)) as {
      methodCalls: [string, Record<string, unknown>, string][];
    };
    return Promise.resolve(
      Response.json({
        methodResponses: body.methodCalls.map(([name, args, id]) => [
          name,
          answers(name, args),
          id,
        ]),
        sessionState: "s1",
      })
    );
  });

const connect = async (fetcher: typeof fetch) => {
  const started = await mcpServer(
    { token: "unused", url: "http://localhost:8787/" },
    { fetch: fetcher, sleep: () => Promise.resolve() }
  );
  const server = started.unwrap();
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "doc", version: "1" });
  await client.connect(clientSide);
  return client;
};

/** A Permissions cell of "What each tool needs" as needs: `none`, the names, or `one of` them. */
const needsOf = (cell: string): { all: string[]; any?: string[] } => {
  if (cell === "none") {
    return { all: [] };
  }
  return cell.startsWith("one of ")
    ? { all: [], any: cell.slice("one of ".length).split(", ") }
    : { all: cell.split(", ") };
};

test("docs/mcp.md's Permissions column is the code's, and a restricted password is offered the tools it covers", async () => {
  const doc = await readFile(DOC, "utf-8");
  const section = doc.slice(
    doc.indexOf("\n## What each tool needs\n"),
    doc.indexOf("\n## Tools\n")
  );
  const documented = Object.fromEntries(
    tableRows(section, "Tool").flatMap(([tools = "", cell = ""]) =>
      tools.split(", ").map((tool) => [tool, needsOf(cell)])
    )
  );
  expect(documented).toEqual(TOOL_NEEDS);

  const allows = [
    ["read"],
    ["read", "mail:organise"],
    ["read", "contacts:write"],
    ["read", "calendars:write"],
    [...PERMISSIONS],
  ];
  const listed = await Promise.all(
    allows.map(async (allow) => {
      const restricted = {
        ...SESSION,
        accounts: {
          A1: {
            ...SESSION.accounts.A1,
            accountCapabilities: {
              ...SESSION.accounts.A1.accountCapabilities,
              "urn:cubby:ext": { appPassword: { allow } },
            },
          },
        },
      };
      const client = await connect(deployment(restricted));
      const { tools } = await client.listTools();
      await client.close();
      return tools.map((tool) => tool.name).toSorted();
    })
  );
  for (const [index, allow] of allows.entries()) {
    const covered = Object.entries(documented).flatMap(([tool, { all, any }]) =>
      all.every((permission) => allow.includes(permission)) &&
      (any === undefined ||
        any.some((permission) => allow.includes(permission)))
        ? [tool]
        : []
    );
    expect(listed[index], allow.join(",")).toEqual(covered.toSorted());
  }
});

const textOf = (result: unknown): string => {
  const [first] = (result as CallToolResult).content;
  return first?.type === "text" ? first.text : "";
};

/** A call for each tool whose result holds every field its Returns table lists. */
const CALLS: Record<string, Record<string, unknown>> = {
  create_contact: { addressBookId: "b1", contact: { name: { full: "Ada" } } },
  create_event: { calendarId: "c1", event: { title: "Review" } },
  delete_contact: { id: "x1" },
  delete_event: { id: "x1" },
  download_blob: { blobId: "b1", type: "text/plain" },
  jmap_request: {
    methodCalls: [["Identity/get", { accountId: "A1" }, "0"]],
    using: [MAIL],
  },
  list_address_books: {},
  list_calendars: {},
  list_grants: {},
  list_mailboxes: {},
  read_contact: { id: "x1" },
  read_email: { id: "e1" },
  read_event: { id: "x1" },
  search_contacts: { filter: { text: "ada" }, limit: 100 },
  search_emails: { limit: 100 },
  search_events: {
    expandRecurrences: true,
    limit: 100,
    filter: { after: "2026-12-14T00:00:00", before: "2026-12-21T00:00:00" },
  },
  send_email: {
    replyToEmailId: "e1",
    subject: "s",
    text: "t",
    to: [{ email: "grace@example.net" }],
  },
  session: {},
  set_grant: { principalId: "P1", role: "admin" },
  update_contact: { id: "x1", patch: { "name/full": "Ada L" } },
  update_emails: { ids: ["e1", "e2"], keywords: { $seen: true } },
  update_event: { id: "x1", patch: { title: "Moved" } },
  upload_blob: { content: "SGVsbG8=", type: "text/plain" },
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasType = (value: unknown, type: string): boolean => {
  const [word] = type.split(" ", 1);
  switch (word) {
    case "null": {
      return value === null;
    }
    case "string":
    case "boolean": {
      return typeof value === word;
    }
    case "integer": {
      return Number.isInteger(value);
    }
    case "array": {
      return Array.isArray(value);
    }
    case "object": {
      return isObject(value);
    }
    default: {
      throw new Error(`docs/mcp.md names an unknown type ${type}`);
    }
  }
};

/**
 * The fields of `value` the documented `types` (path to its type alternatives) do not list or
 * type differently, descending where the table has rows under a field; `seen` gathers the paths.
 */
const mismatches = (
  value: Record<string, unknown>,
  types: Map<string, string[]>,
  seen: Set<string>,
  prefix = ""
): string[] =>
  Object.entries(value).flatMap(([key, child]) => {
    const field = `${prefix}${key}`;
    const documented = types.get(field);
    if (!documented) {
      return [`${field} is not documented`];
    }
    seen.add(field);
    const own = documented.some((type) => hasType(child, type))
      ? []
      : [
          `${field} is ${JSON.stringify(child)}, documented ${documented.join(" or ")}`,
        ];
    const under = (step: string) =>
      [...types.keys()].some((name) => name.startsWith(`${field}${step}`));
    let entries: unknown[] = [];
    let step = "";
    if (Array.isArray(child) && under("[].")) {
      [entries, step] = [child, "[]."];
    } else if (isObject(child) && under("{}.")) {
      [entries, step] = [Object.values(child), "{}."];
    }
    return [
      ...own,
      ...entries.flatMap((entry) =>
        isObject(entry) ? mismatches(entry, types, seen, `${field}${step}`) : []
      ),
    ];
  });

test("each tool's result has exactly the fields and types of its Returns table", async () => {
  const doc = await readFile(DOC, "utf-8");
  const client = await connect(deployment());
  const { tools } = await client.listTools();
  expect(Object.keys(CALLS).toSorted()).toEqual(
    tools.map((tool) => tool.name).toSorted()
  );
  const results = await Promise.all(
    Object.entries(CALLS).map(
      async ([name, args]) =>
        [name, await client.callTool({ arguments: args, name })] as const
    )
  );
  for (const [name, result] of results) {
    const types = new Map(
      tableRows(toolSection(doc, name), "Returns").map(
        ([field = "", type = ""]) => [field, type.split(" or ")]
      )
    );
    const seen = new Set<string>();
    expect(
      [...new Set(mismatches(JSON.parse(textOf(result)), types, seen))],
      `the result of ${name}`
    ).toEqual([]);
    expect([...seen].toSorted(), `the Returns table of ${name}`).toEqual(
      [...types.keys()].toSorted()
    );
  }

  const cut = await client.callTool({
    arguments: {
      maxBytes: 1000,
      methodCalls: [["Mailbox/get", {}, "0"]],
      using: [MAIL],
    },
    name: "jmap_request",
  });
  const marker =
    /`(?<marker>\[truncated: [^`]+\])`/u.exec(doc)?.groups?.marker ?? "";
  const pattern = marker
    .replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`)
    .replaceAll(/<[a-z]+>/gu, String.raw`\d+`)
    .replace(String.raw`\.\.\.`, ".*");
  expect(textOf(cut).split("\n").at(-1)).toMatch(
    new RegExp(`^${pattern}$`, "u")
  );
  await client.close();
});

const unanswered = (error: Error) =>
  vi.fn<typeof fetch>().mockRejectedValue(error);

/** A tool call that ends in each problem code docs/mcp.md lists as the tools' own. */
const PROBLEMS: Record<
  string,
  [() => typeof fetch, string, Record<string, unknown>]
> = {
  accountNotFound: [
    deployment,
    "download_blob",
    { accountId: "X9", blobId: "b1" },
  ],
  httpError: [
    () =>
      vi
        .fn<typeof fetch>()
        .mockImplementation(() =>
          Promise.resolve(
            Response.json(
              { detail: "Missing or invalid credential" },
              { status: 401 }
            )
          )
        ),
    "session",
    {},
  ],
  forbidden: [
    () =>
      deployment(SESSION, (name, args) =>
        name === "Email/set"
          ? {
              notCreated: {
                draft: {
                  description: "this app password lacks mail:compose",
                  type: "forbidden",
                },
              },
            }
          : answer(name, args)
      ),
    "send_email",
    CALLS.send_email ?? {},
  ],
  invalidArguments: [deployment, "update_emails", { ids: ["e1"] }],
  invalidResponse: [() => deployment({}), "session", {}],
  networkError: [
    () => unanswered(new TypeError("fetch failed")),
    "session",
    {},
  ],
  notFound: [deployment, "read_email", { id: "missing" }],
  timeout: [
    () =>
      unanswered(Object.assign(new Error("late"), { name: "TimeoutError" })),
    "session",
    {},
  ],
  tooLarge: [
    deployment,
    "upload_blob",
    { content: "A".repeat(192_004), type: "text/plain" },
  ],
};

test("docs/mcp.md lists exactly the problem codes the tools make", async () => {
  const doc = await readFile(DOC, "utf-8");
  const errors = doc.slice(
    doc.indexOf("\n## Errors\n"),
    doc.indexOf("\n## Annotations\n")
  );
  const documented = tableRows(errors, "Code").flatMap(([codes = ""]) =>
    codes === "any other" ? [] : codes.split(", ")
  );
  expect(documented.toSorted()).toEqual(Object.keys(PROBLEMS).toSorted());

  const results = await Promise.all(
    Object.entries(PROBLEMS).map(async ([code, [fetcher, name, args]]) => {
      const client = await connect(fetcher());
      const result = await client.callTool({ arguments: args, name });
      await client.close();
      return [code, result] as const;
    })
  );
  for (const [code, result] of results) {
    expect(result.isError, code).toBe(true);
    expect(textOf(result)).toMatch(new RegExp(`^${code}: `, "u"));
  }

  // Every code the tools write themselves is one of those.
  const source = await readFile(
    path.resolve(import.meta.dirname, "../src/mcp.ts"),
    "utf-8"
  );
  for (const match of source.matchAll(/code: "(?<code>\w+)"/gu)) {
    expect(documented).toContain(match.groups?.code);
  }
});
