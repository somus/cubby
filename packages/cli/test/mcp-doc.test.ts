// docs/mcp.md is the MCP tools' contract: its tool sections, inputs tables and annotations table
// must say what `mcpServer` registers. Each input row's type, required and limits cells are
// rendered here from the JSON Schema the server publishes, so a changed schema fails until the doc
// says the same.
import { readFile } from "node:fs/promises";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test, vi } from "vitest";

import { mcpServer } from "../src/mcp";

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

/** The table rows under `### \`tool\`` up to the next heading, as `field | type | required | limits`. */
const documentedRows = (doc: string, tool: string): string[] => {
  const start = doc.indexOf(`\n### \`${tool}\`\n`);
  const end = doc.slice(start + 1).search(/\n#{2,3} /u);
  const section = doc.slice(start, end === -1 ? undefined : start + 1 + end);
  return section
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map((line) => {
      const [field = "", type, required, limits] = line
        .split("|")
        .slice(1, 5)
        .map((cell) => cell.trim());
      return `${field.replaceAll("`", "")} | ${type} | ${required} | ${limits}`;
    });
};

test("docs/mcp.md documents every tool, input and annotation the server registers", async () => {
  const server = mcpServer(
    { token: "unused", url: "http://localhost:8787/" },
    { fetch: vi.fn<typeof fetch>() }
  );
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
