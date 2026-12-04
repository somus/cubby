import { Result } from "@cubby/result";

import type {
  ArgumentNode,
  CommandNode,
  NumberNode,
  Position,
  ScriptNode,
  StringListNode,
  StringNode,
  TagNode,
  TestNode,
} from "./ast";
import { COMPILED_VERSION } from "./compiled";
import type {
  AddressPart,
  Command,
  ComparatorName,
  CompiledScript,
  DateZone,
  FieldIndex,
  Match,
  MatchType,
  MimeOption,
  MimeScope,
  Relation,
  SetModifier,
  Test,
} from "./compiled";
import { InvalidSieve, invalidSieve } from "./errors";
import { IMPLICIT_EXTENSIONS, LIMITS, SUPPORTED_EXTENSIONS } from "./limits";
import { parseMailto, uriScheme } from "./notify";
import {
  ADDRESS,
  bareAddress,
  decodeEncodedCharacters,
  FIELD_NAME,
  firstNamespacedRef,
  hasVariableRef,
  isIdentifier,
  isSpecialUseAttribute,
} from "./strings";

const fail = (at: Position, message: string): never => {
  throw invalidSieve(at, message);
};

type ArgKind = "string" | "stringList" | "number";

interface TagSpec {
  /** Tags sharing a group are mutually exclusive; a group may be used once. */
  group: string;
  param?: ArgKind;
  /** Capability that must be required to use the tag. */
  extension?: string;
}

interface ReadArgs {
  tags: Map<string, { tag: TagNode; param: ArgumentNode | null }>;
  groups: Map<string, string>;
  positional: ArgumentNode[];
}

const COMPARATOR_TAGS: Record<string, TagSpec> = {
  comparator: { group: "comparator", param: "string" },
};
const MATCH_TAGS: Record<string, TagSpec> = {
  contains: { group: "match" },
  count: { extension: "relational", group: "match", param: "string" },
  is: { group: "match" },
  matches: { group: "match" },
  value: { extension: "relational", group: "match", param: "string" },
};
const ADDRESS_PART_TAGS: Record<string, TagSpec> = {
  all: { group: "addresspart" },
  detail: { extension: "subaddress", group: "addresspart" },
  domain: { group: "addresspart" },
  localpart: { group: "addresspart" },
  user: { extension: "subaddress", group: "addresspart" },
};
const INDEX_TAGS: Record<string, TagSpec> = {
  index: { extension: "index", group: "index", param: "number" },
  last: { extension: "index", group: "last" },
};
const MIME_SCOPE_TAGS: Record<string, TagSpec> = {
  anychild: { extension: "mime", group: "anychild" },
  mime: { extension: "mime", group: "mime" },
};
const MIME_HEADER_TAGS: Record<string, TagSpec> = {
  ...MIME_SCOPE_TAGS,
  contenttype: { extension: "mime", group: "mimeopt" },
  param: { extension: "mime", group: "mimeopt", param: "stringList" },
  subtype: { extension: "mime", group: "mimeopt" },
  type: { extension: "mime", group: "mimeopt" },
};
const MATCHING: Record<string, TagSpec> = {
  ...COMPARATOR_TAGS,
  ...MATCH_TAGS,
};

const RELATIONS = new Set<Relation>(["gt", "ge", "lt", "le", "eq", "ne"]);
const COMPARATORS = new Set<ComparatorName>([
  "i;octet",
  "i;ascii-casemap",
  "i;ascii-numeric",
]);
const DATE_PARTS: ReadonlySet<string> = new Set([
  "year",
  "month",
  "day",
  "date",
  "julian",
  "hour",
  "minute",
  "second",
  "time",
  "iso8601",
  "std11",
  "zone",
  "weekday",
]);
const ZONE = /^[+-]\d{2}[0-5]\d$/u;

const isAddress = (text: string): boolean => ADDRESS.test(bareAddress(text));

const MODIFIER_GROUPS: Record<SetModifier, string> = {
  encodeurl: "modifier15",
  length: "modifier10",
  lower: "modifier40",
  lowerfirst: "modifier30",
  quotewildcard: "modifier20",
  upper: "modifier40",
  upperfirst: "modifier30",
};
const MODIFIER_ORDER: SetModifier[] = [
  "lower",
  "upper",
  "lowerfirst",
  "upperfirst",
  "quotewildcard",
  "encodeurl",
  "length",
];

const describeArg = (arg: ArgumentNode): string => {
  switch (arg.kind) {
    case "number": {
      return "a number";
    }
    case "tag": {
      return `tag ":${arg.name}"`;
    }
    default: {
      return arg.bracketed ? "a string list" : "a string";
    }
  }
};

const stringNode = (
  arg: ArgumentNode | undefined,
  at: Position,
  what: string
): StringNode => {
  if (
    !arg ||
    arg.kind !== "stringList" ||
    arg.bracketed ||
    arg.items.length !== 1
  ) {
    return fail(arg ?? at, `${what} must be a string`);
  }
  const [item] = arg.items;
  return item ?? fail(arg, `${what} must be a string`);
};

const listNode = (
  arg: ArgumentNode | undefined,
  at: Position,
  what: string
): StringListNode => {
  if (!arg || arg.kind !== "stringList") {
    return fail(arg ?? at, `${what} must be a string list`);
  }
  return arg;
};

const number = (
  arg: ArgumentNode | undefined,
  at: Position,
  what: string
): number => {
  if (!arg || arg.kind !== "number") {
    return fail(arg ?? at, `${what} must be a number`);
  }
  return (arg as NumberNode).value;
};

const positional = (
  read: ReadArgs,
  node: CommandNode | TestNode,
  count: number,
  what: string
): ArgumentNode[] => {
  if (read.positional.length !== count) {
    const extra = read.positional[count];
    fail(
      extra ?? node,
      `${what} takes ${count} positional argument${count === 1 ? "" : "s"}, found ${read.positional.length}`
    );
  }
  return read.positional;
};

/** A tag's number parameter, or null when the tag is absent. */
const tagNumber = (read: ReadArgs, name: string): number | null => {
  const entry = read.tags.get(name);
  return entry ? number(entry.param ?? undefined, entry.tag, `:${name}`) : null;
};

const addressPart = (read: ReadArgs): AddressPart =>
  (read.groups.get("addresspart") as AddressPart | undefined) ?? "all";

/** `:index` and `:last` as an optional field, absent when unused (RFC 5260 §6). */
const fieldIndex = (read: ReadArgs): { index?: FieldIndex } => {
  const index = read.tags.get("index");
  const last = read.tags.get("last");
  if (!index) {
    if (last) {
      fail(last.tag, ":last needs :index");
    }
    return {};
  }
  const fieldno = number(index.param ?? undefined, index.tag, ":index");
  if (fieldno < 1) {
    fail(index.param ?? index.tag, ":index counts from 1");
  }
  return { index: { fieldno, last: last !== undefined } };
};

/**
 * `:mime` and `:anychild` as an optional field, absent when unused (RFC 5703 §4). `:anychild` and
 * the MIMEOPTS need `:mime`; RFC 5703 gives `:index` no meaning with it, so that is refused too.
 */
const mimeScope = (read: ReadArgs): { mime?: MimeScope } => {
  const anychild = read.tags.get("anychild");
  if (!read.tags.has("mime")) {
    const without = anychild ?? read.tags.get(read.groups.get("mimeopt") ?? "");
    if (without) {
      fail(without.tag, `:${without.tag.name} needs :mime`);
    }
    return {};
  }
  const index = read.tags.get("index");
  if (index) {
    fail(index.tag, ":index cannot be combined with :mime");
  }
  return { mime: { anychild: anychild !== undefined } };
};

class Validator {
  private readonly enabled: ReadonlySet<string>;
  private readonly required = new Set<string>();
  private readonly extensions: string[] = [];

  constructor(enabled: readonly string[]) {
    this.enabled = new Set([
      ...enabled.map((e) => e.toLowerCase()),
      ...IMPLICIT_EXTENSIONS,
    ]);
  }

  script(node: ScriptNode): CompiledScript {
    return {
      commands: this.block(node.commands, 0, true),
      extensions: this.extensions,
      version: COMPILED_VERSION,
    };
  }

  private has(extension: string): boolean {
    return this.required.has(extension);
  }

  private need(extension: string, at: Position, what: string): void {
    if (!this.required.has(extension)) {
      fail(at, `${what} requires "${extension}" in require`);
    }
  }

  // ------------------------------------------------------------------ strings

  private text(node: StringNode): string {
    let { value } = node;
    if (this.has("encoded-character")) {
      const decoded = decodeEncodedCharacters(value);
      if (!decoded.ok) {
        fail(node, decoded.message);
      }
      if (decoded.ok) {
        ({ value } = decoded);
      }
    }
    if (this.has("variables")) {
      const namespaced = firstNamespacedRef(value);
      if (namespaced !== null) {
        fail(node, `unknown variable namespace in ${namespaced}`);
      }
    }
    return value;
  }

  /** True when the string will be expanded at run time, so constant checks do not apply. */
  private dynamic(value: string): boolean {
    return this.has("variables") && hasVariableRef(value);
  }

  private string(
    arg: ArgumentNode | undefined,
    at: Position,
    what: string
  ): string {
    if (
      !arg ||
      arg.kind !== "stringList" ||
      arg.bracketed ||
      arg.items.length !== 1
    ) {
      return fail(
        arg ?? at,
        `${what} must be a string${arg ? `, found ${describeArg(arg)}` : ""}`
      );
    }
    const [item] = arg.items;
    return item ? this.text(item) : fail(arg, `${what} must be a string`);
  }

  private list(
    arg: ArgumentNode | undefined,
    at: Position,
    what: string
  ): string[] {
    if (!arg || arg.kind !== "stringList") {
      return fail(
        arg ?? at,
        `${what} must be a string list${arg ? `, found ${describeArg(arg)}` : ""}`
      );
    }
    return arg.items.map((item) => this.text(item));
  }

  private headerNames(arg: ArgumentNode | undefined, at: Position): string[] {
    const node = listNode(arg, at, "header names");
    return node.items.map((item) => {
      const name = this.text(item);
      if (!(this.dynamic(name) || FIELD_NAME.test(name))) {
        fail(item, `invalid header name ${JSON.stringify(name)}`);
      }
      return name;
    });
  }

  // ------------------------------------------------------------------ arguments

  private read(
    node: CommandNode | TestNode,
    specs: Record<string, TagSpec>,
    what: string
  ): ReadArgs {
    const out: ReadArgs = {
      groups: new Map(),
      positional: [],
      tags: new Map(),
    };
    const args = node.arguments;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (!arg) {
        break;
      }
      if (arg.kind !== "tag") {
        out.positional.push(arg);
        continue;
      }
      if (out.positional.length > 0) {
        fail(
          arg,
          `tagged argument :${arg.name} must come before positional arguments of ${what}`
        );
      }
      const spec = Object.hasOwn(specs, arg.name) ? specs[arg.name] : undefined;
      if (!spec) {
        return fail(arg, `unknown tagged argument :${arg.name} for ${what}`);
      }
      if (spec.extension) {
        this.need(spec.extension, arg, `:${arg.name}`);
      }
      const used = out.groups.get(spec.group);
      if (used !== undefined) {
        fail(
          arg,
          used === arg.name
            ? `:${arg.name} given more than once`
            : `:${arg.name} conflicts with :${used}`
        );
      }
      out.groups.set(spec.group, arg.name);
      let param: ArgumentNode | null = null;
      if (spec.param) {
        const next = args[i + 1];
        if (!next || next.kind === "tag") {
          fail(
            arg,
            `:${arg.name} needs ${spec.param === "number" ? "a number" : "a string"}`
          );
        }
        param = next ?? null;
        i += 1;
      }
      out.tags.set(arg.name, { param, tag: arg });
    }
    return out;
  }

  private match(read: ReadArgs, at: Position): Match {
    let comparator: ComparatorName = "i;ascii-casemap";
    const comparatorTag = read.tags.get("comparator");
    if (comparatorTag) {
      const name = this.string(
        comparatorTag.param ?? undefined,
        comparatorTag.tag,
        ":comparator"
      ).toLowerCase();
      if (!COMPARATORS.has(name as ComparatorName)) {
        fail(comparatorTag.tag, `unknown comparator ${JSON.stringify(name)}`);
      }
      comparator = name as ComparatorName;
      if (!IMPLICIT_EXTENSIONS.includes(`comparator-${comparator}`)) {
        this.need(
          `comparator-${comparator}`,
          comparatorTag.tag,
          `comparator ${comparator}`
        );
      }
    }
    let matchType: MatchType = { type: "is" };
    const kind = read.groups.get("match");
    if (kind === "value" || kind === "count") {
      const entry = read.tags.get(kind);
      const relation = this.string(
        entry?.param ?? undefined,
        entry?.tag ?? at,
        `:${kind}`
      ).toLowerCase();
      if (!RELATIONS.has(relation as Relation)) {
        fail(
          entry?.tag ?? at,
          `invalid relational operator ${JSON.stringify(relation)}`
        );
      }
      matchType = { relation: relation as Relation, type: kind };
    } else if (kind === "contains" || kind === "matches") {
      matchType = { type: kind };
      if (comparator === "i;ascii-numeric") {
        fail(
          read.tags.get(kind)?.tag ?? at,
          `comparator i;ascii-numeric does not support :${kind}`
        );
      }
    }
    return { comparator, matchType };
  }

  // ------------------------------------------------------------------ commands

  private block(nodes: CommandNode[], depth: number, top: boolean): Command[] {
    if (depth > LIMITS.maxNestingDepth) {
      const [first] = nodes;
      if (first) {
        fail(
          first,
          `blocks nested deeper than ${LIMITS.maxNestingDepth} levels`
        );
      }
    }
    const out: Command[] = [];
    let requireAllowed = top;
    let openIf: (Command & { type: "if" }) | null = null;
    for (const node of nodes) {
      if (node.name === "require") {
        if (!requireAllowed) {
          fail(node, "require must come before any other command");
        }
        this.require(node);
        continue;
      }
      requireAllowed = false;
      if (node.name === "elsif" || node.name === "else") {
        if (!openIf) {
          fail(node, `${node.name} without a preceding if`);
        }
        const current = openIf as Command & { type: "if" };
        if (node.name === "elsif") {
          const test = this.controlTest(node);
          current.branches.push({
            block: this.controlBlock(node, depth),
            test,
          });
        } else {
          if (node.tests.length > 0 || node.arguments.length > 0) {
            fail(node, "else takes no arguments");
          }
          current.otherwise = this.controlBlock(node, depth);
          openIf = null;
        }
        continue;
      }
      if (node.name === "if") {
        const test = this.controlTest(node);
        const command: Command & { type: "if" } = {
          branches: [{ block: this.controlBlock(node, depth), test }],
          column: node.column,
          line: node.line,
          otherwise: null,
          type: "if",
        };
        out.push(command);
        openIf = command;
        continue;
      }
      openIf = null;
      if (node.block !== null) {
        fail(node, `${node.name} does not take a block`);
      }
      if (node.tests.length > 0) {
        fail(node.tests[0] ?? node, `${node.name} does not take a test`);
      }
      out.push(this.action(node));
    }
    return out;
  }

  private require(node: CommandNode): void {
    if (node.block !== null || node.tests.length > 0) {
      fail(node, "require takes only a string list");
    }
    const read = this.read(node, {}, "require");
    const [list] = positional(read, node, 1, "require");
    for (const item of listNode(list, node, "require").items) {
      const name = item.value.toLowerCase();
      if (!this.enabled.has(name)) {
        fail(item, `unsupported extension ${JSON.stringify(item.value)}`);
      }
      if (!this.required.has(name)) {
        this.required.add(name);
        this.extensions.push(name);
      }
    }
  }

  private controlBlock(node: CommandNode, depth: number): Command[] {
    if (node.block === null) {
      return fail(node, `${node.name} needs a block`);
    }
    return this.block(node.block, depth + 1, false);
  }

  private controlTest(node: CommandNode): Test {
    if (node.arguments.length > 0) {
      fail(node.arguments[0] ?? node, `${node.name} takes only a test`);
    }
    const [test] = node.tests;
    if (!test || node.testList || node.tests.length !== 1) {
      return fail(node, `${node.name} needs exactly one test`);
    }
    return this.test(test, 1);
  }

  private action(node: CommandNode): Command {
    const at = { column: node.column, line: node.line };
    switch (node.name) {
      case "stop":
      case "discard": {
        positional(this.read(node, {}, node.name), node, 0, node.name);
        return { ...at, type: node.name };
      }
      case "keep": {
        const read = this.read(
          node,
          {
            flags: {
              extension: "imap4flags",
              group: "flags",
              param: "stringList",
            },
          },
          "keep"
        );
        positional(read, node, 0, "keep");
        return { ...at, flags: this.flagsTag(read), type: "keep" };
      }
      case "fileinto": {
        this.need("fileinto", node, "fileinto");
        const read = this.read(
          node,
          {
            copy: { extension: "copy", group: "copy" },
            create: { extension: "mailbox", group: "create" },
            flags: {
              extension: "imap4flags",
              group: "flags",
              param: "stringList",
            },
            // RFC 9042 §4.2: :mailboxid and :specialuse exclude each other.
            mailboxid: {
              extension: "mailboxid",
              group: "target",
              param: "string",
            },
            specialuse: {
              extension: "special-use",
              group: "target",
              param: "string",
            },
          },
          "fileinto"
        );
        const [mailbox] = positional(read, node, 1, "fileinto");
        const name = this.string(mailbox, node, "mailbox");
        if (name === "") {
          fail(mailbox ?? node, "mailbox name is empty");
        }
        return {
          ...at,
          copy: read.tags.has("copy"),
          create: read.tags.has("create"),
          flags: this.flagsTag(read),
          mailbox: name,
          type: "fileinto",
          ...this.fileintoTarget(read),
        };
      }
      case "redirect": {
        const read = this.read(
          node,
          { copy: { extension: "copy", group: "copy" } },
          "redirect"
        );
        const [target] = positional(read, node, 1, "redirect");
        const address = this.string(target, node, "redirect address");
        if (!(this.dynamic(address) || isAddress(address))) {
          fail(
            target ?? node,
            `invalid redirect address ${JSON.stringify(address)}`
          );
        }
        return {
          ...at,
          address,
          copy: read.tags.has("copy"),
          type: "redirect",
        };
      }
      case "reject":
      case "ereject": {
        this.need(node.name, node, node.name);
        const read = this.read(node, {}, node.name);
        const [reason] = positional(read, node, 1, node.name);
        return {
          ...at,
          reason: this.string(reason, node, "reason"),
          type: node.name,
        };
      }
      case "vacation": {
        return this.vacation(node);
      }
      case "setflag":
      case "addflag":
      case "removeflag": {
        this.need("imap4flags", node, node.name);
        const read = this.read(node, {}, node.name);
        if (read.positional.length === 2) {
          this.need("variables", node, `${node.name} with a variable name`);
          const [variable, flags] = read.positional;
          return {
            ...at,
            flags: this.list(flags, node, "flags"),
            type: node.name,
            variable: this.variableName(
              stringNode(variable, node, "variable name")
            ),
          };
        }
        const [flags] = positional(read, node, 1, node.name);
        return {
          ...at,
          flags: this.list(flags, node, "flags"),
          type: node.name,
          variable: null,
        };
      }
      case "set": {
        return this.set(node);
      }
      default: {
        return this.extensionAction(node);
      }
    }
  }

  /** The actions of the later extensions, else an unknown command. */
  private extensionAction(node: CommandNode): Command {
    switch (node.name) {
      case "notify": {
        return this.notify(node);
      }
      default: {
        return fail(node, `unknown command ${JSON.stringify(node.name)}`);
      }
    }
  }

  /** The optional :mailboxid or :specialuse of a fileinto, absent when unused. */
  private fileintoTarget(read: ReadArgs): {
    mailboxId?: string;
    specialUse?: string;
  } {
    const id = read.tags.get("mailboxid");
    if (id) {
      return {
        mailboxId: this.string(id.param ?? undefined, id.tag, ":mailboxid"),
      };
    }
    const use = read.tags.get("specialuse");
    if (!use) {
      return {};
    }
    const value = this.string(use.param ?? undefined, use.tag, ":specialuse");
    return { specialUse: this.specialUse(value, use.param ?? use.tag) };
  }

  /** A special-use attribute; one with variables is checked at run time. */
  private specialUse(value: string, at: Position): string {
    if (!(this.dynamic(value) || isSpecialUseAttribute(value))) {
      fail(at, `invalid special-use attribute ${JSON.stringify(value)}`);
    }
    return value;
  }

  /** The MIMEOPTS option of a header :mime test, or null to compare the whole value. */
  private mimeOption(read: ReadArgs): MimeOption | null {
    const kind = read.groups.get("mimeopt");
    if (kind === "type" || kind === "subtype" || kind === "contenttype") {
      return { type: kind };
    }
    const param = read.tags.get("param");
    return param
      ? {
          params: this.list(param.param ?? undefined, param.tag, ":param"),
          type: "param",
        }
      : null;
  }

  private flagsTag(read: ReadArgs): string[] | null {
    const entry = read.tags.get("flags");
    return entry
      ? this.list(entry.param ?? undefined, entry.tag, ":flags")
      : null;
  }

  private variableName(node: StringNode): string {
    const name = this.text(node);
    if (!isIdentifier(name)) {
      fail(node, `invalid variable name ${JSON.stringify(name)}`);
    }
    return name.toLowerCase();
  }

  private vacation(node: CommandNode): Command {
    // RFC 6131 §2: "vacation-seconds" implies "vacation".
    if (!this.has("vacation-seconds")) {
      this.need("vacation", node, "vacation");
    }
    const read = this.read(
      node,
      {
        addresses: { group: "addresses", param: "stringList" },
        days: { group: "days", param: "number" },
        from: { group: "from", param: "string" },
        handle: { group: "handle", param: "string" },
        mime: { group: "mime" },
        // Sharing :days's group makes the two exclude each other (RFC 6131 §2).
        seconds: {
          extension: "vacation-seconds",
          group: "days",
          param: "number",
        },
        subject: { group: "subject", param: "string" },
      },
      "vacation"
    );
    const [reason] = positional(read, node, 1, "vacation");
    const from = this.tagString(read, "from");
    if (
      from !== null &&
      !(this.dynamic(from) || isAddress(from) || from.includes("<"))
    ) {
      fail(
        read.tags.get("from")?.tag ?? node,
        `invalid :from address ${JSON.stringify(from)}`
      );
    }
    const seconds = tagNumber(read, "seconds");
    return {
      ...(seconds === null ? {} : { seconds }),
      addresses: this.tagList(read, "addresses") ?? [],
      column: node.column,
      days: tagNumber(read, "days"),
      from,
      handle: this.tagString(read, "handle"),
      line: node.line,
      mime: read.tags.has("mime"),
      reason: this.string(reason, node, "vacation reason"),
      subject: this.tagString(read, "subject"),
      type: "vacation",
    };
  }

  /** A tag's string parameter, or null when the tag is absent. */
  private tagString(read: ReadArgs, name: string): string | null {
    const entry = read.tags.get(name);
    return entry
      ? this.string(entry.param ?? undefined, entry.tag, `:${name}`)
      : null;
  }

  /** A tag's string-list parameter, or null when the tag is absent. */
  private tagList(read: ReadArgs, name: string): string[] | null {
    const entry = read.tags.get(name);
    return entry
      ? this.list(entry.param ?? undefined, entry.tag, `:${name}`)
      : null;
  }

  /**
   * RFC 5435 §3. The method must be a constant, so no value from the message can choose whom the
   * Account mails; whether Cubby supports it is checked at run time, as RFC 5435 §3.2 asks.
   */
  private notify(node: CommandNode): Command {
    this.need("enotify", node, "notify");
    const read = this.read(
      node,
      {
        from: { group: "from", param: "string" },
        importance: { group: "importance", param: "string" },
        message: { group: "message", param: "string" },
        options: { group: "options", param: "stringList" },
      },
      "notify"
    );
    const [methodArg] = positional(read, node, 1, "notify");
    const method = this.notifyMethod(methodArg, node);
    return {
      column: node.column,
      from: this.tagString(read, "from"),
      importance: this.importance(read, node),
      line: node.line,
      message: this.tagString(read, "message"),
      method,
      options: this.tagList(read, "options") ?? [],
      type: "notify",
    };
  }

  /**
   * notify's method: a constant, and a mailto URI Cubby sends to (`parseMailto`), so a script
   * whose URI it would refuse does not save. Another scheme stays a run-time error, which
   * `valid_notify_method` lets a script test for first (RFC 5435 §3.2).
   */
  private notifyMethod(
    arg: ArgumentNode | undefined,
    node: CommandNode
  ): string {
    const method = this.string(arg, node, "notification method");
    if (this.dynamic(method)) {
      fail(arg ?? node, "the notification method must be a constant");
    }
    if (uriScheme(method) === "mailto" && parseMailto(method) === null) {
      fail(
        arg ?? node,
        `the mailto URI needs 1 to ${LIMITS.maxNotifyRecipients} plain addresses and valid escapes`
      );
    }
    return method;
  }

  /** notify's `:importance`:"1", "2" or "3", or a string with variables checked at run time. */
  private importance(read: ReadArgs, node: CommandNode): string | null {
    const value = this.tagString(read, "importance");
    if (
      value !== null &&
      !(this.dynamic(value) || ["1", "2", "3"].includes(value))
    ) {
      fail(
        read.tags.get("importance")?.tag ?? node,
        ':importance must be "1", "2" or "3"'
      );
    }
    return value;
  }

  private set(node: CommandNode): Command {
    this.need("variables", node, "set");
    const specs: Record<string, TagSpec> = {};
    for (const modifier of MODIFIER_ORDER) {
      specs[modifier] = {
        group: MODIFIER_GROUPS[modifier],
        // RFC 5435 §6: :encodeurl needs both "variables" and "enotify".
        ...(modifier === "encodeurl" ? { extension: "enotify" } : {}),
      };
    }
    const read = this.read(node, specs, "set");
    const [name, value] = positional(read, node, 2, "set");
    const nameNode = stringNode(name, node, "variable name");
    return {
      column: node.column,
      line: node.line,
      modifiers: MODIFIER_ORDER.filter((m) => read.tags.has(m)),
      name: this.variableName(nameNode),
      type: "set",
      value: this.string(value, node, "value"),
    };
  }

  // ------------------------------------------------------------------ tests

  private test(node: TestNode, depth: number): Test {
    if (depth > LIMITS.maxNestingDepth) {
      fail(node, `tests nested deeper than ${LIMITS.maxNestingDepth} levels`);
    }
    const at = { column: node.column, line: node.line };
    if (node.name === "not" || node.name === "allof" || node.name === "anyof") {
      if (node.arguments.length > 0) {
        fail(node.arguments[0] ?? node, `${node.name} takes only tests`);
      }
      if (node.name === "not") {
        const [operand] = node.tests;
        if (!operand || node.testList || node.tests.length !== 1) {
          return fail(node, "not takes exactly one test");
        }
        return { ...at, operand: this.test(operand, depth + 1), type: "not" };
      }
      if (!node.testList || node.tests.length === 0) {
        fail(node, `${node.name} takes a test list`);
      }
      return {
        ...at,
        operands: node.tests.map((t) => this.test(t, depth + 1)),
        type: node.name,
      };
    }
    if (node.tests.length > 0) {
      fail(node.tests[0] ?? node, `${node.name} does not take a test`);
    }
    return this.simpleTest(node, at);
  }

  private simpleTest(node: TestNode, at: Position): Test {
    switch (node.name) {
      case "true":
      case "false": {
        positional(this.read(node, {}, node.name), node, 0, node.name);
        return { ...at, type: node.name };
      }
      case "header": {
        const read = this.read(
          node,
          { ...MATCHING, ...INDEX_TAGS, ...MIME_HEADER_TAGS },
          "header"
        );
        const [headers, keys] = positional(read, node, 2, "header");
        const { mime } = mimeScope(read);
        return {
          ...at,
          headers: this.headerNames(headers, node),
          keys: this.list(keys, node, "keys"),
          match: this.match(read, node),
          type: "header",
          ...fieldIndex(read),
          ...(mime ? { mime: { ...mime, option: this.mimeOption(read) } } : {}),
        };
      }
      case "address":
      case "envelope": {
        return this.addressTest(node, at);
      }
      case "exists": {
        const read = this.read(node, MIME_SCOPE_TAGS, "exists");
        const [headers] = positional(read, node, 1, "exists");
        return {
          ...at,
          headers: this.headerNames(headers, node),
          type: "exists",
          ...mimeScope(read),
        };
      }
      case "size": {
        const read = this.read(
          node,
          { over: { group: "size" }, under: { group: "size" } },
          "size"
        );
        const [limit] = positional(read, node, 1, "size");
        const kind = read.groups.get("size");
        if (kind === undefined) {
          fail(node, "size needs :over or :under");
        }
        return {
          ...at,
          limit: number(limit, node, "size limit"),
          over: kind === "over",
          type: "size",
        };
      }
      case "body": {
        return this.body(node, at);
      }
      case "date":
      case "currentdate": {
        return this.date(node, at);
      }
      case "spamtest": {
        if (!(this.has("spamtest") || this.has("spamtestplus"))) {
          fail(node, 'spamtest requires "spamtest" in require');
        }
        const read = this.read(
          node,
          {
            ...MATCHING,
            percent: { extension: "spamtestplus", group: "percent" },
          },
          "spamtest"
        );
        const [value] = positional(read, node, 1, "spamtest");
        return {
          ...at,
          match: this.match(read, node),
          percent: read.tags.has("percent"),
          type: "spamtest",
          value: this.string(value, node, "spamtest value"),
        };
      }
      case "hasflag": {
        this.need("imap4flags", node, "hasflag");
        const read = this.read(node, MATCHING, "hasflag");
        const match = this.match(read, node);
        if (read.positional.length === 2) {
          this.need("variables", node, "hasflag with variable names");
          const [variables, flags] = read.positional;
          const names = listNode(variables, node, "variable names").items.map(
            (item) => this.variableName(item)
          );
          return {
            ...at,
            flags: this.list(flags, node, "flags"),
            match,
            type: "hasflag",
            variables: names,
          };
        }
        const [flags] = positional(read, node, 1, "hasflag");
        return {
          ...at,
          flags: this.list(flags, node, "flags"),
          match,
          type: "hasflag",
          variables: null,
        };
      }
      case "string": {
        this.need("variables", node, "string");
        const read = this.read(node, MATCHING, "string");
        const [sources, keys] = positional(read, node, 2, "string");
        return {
          ...at,
          keys: this.list(keys, node, "keys"),
          match: this.match(read, node),
          sources: this.list(sources, node, "source"),
          type: "string",
        };
      }
      default: {
        return this.mailboxTest(node, at);
      }
    }
  }

  /** The tests of whether Mailboxes exist, by name, id or special use; else an unknown test. */
  private mailboxTest(node: TestNode, at: Position): Test {
    switch (node.name) {
      case "mailboxexists": {
        this.need("mailbox", node, "mailboxexists");
        const read = this.read(node, {}, "mailboxexists");
        const [names] = positional(read, node, 1, "mailboxexists");
        return {
          ...at,
          mailboxes: this.list(names, node, "mailbox names"),
          type: "mailboxexists",
        };
      }
      case "mailboxidexists": {
        this.need("mailboxid", node, "mailboxidexists");
        const read = this.read(node, {}, "mailboxidexists");
        const [ids] = positional(read, node, 1, "mailboxidexists");
        return {
          ...at,
          mailboxIds: this.list(ids, node, "mailbox ids"),
          type: "mailboxidexists",
        };
      }
      case "specialuse_exists": {
        return this.specialUseExists(node, at);
      }
      case "duplicate": {
        return this.duplicate(node, at);
      }
      case "valid_notify_method": {
        this.need("enotify", node, "valid_notify_method");
        const read = this.read(node, {}, "valid_notify_method");
        const [uris] = positional(read, node, 1, "valid_notify_method");
        return {
          ...at,
          type: "valid_notify_method",
          uris: this.list(uris, node, "notification uris"),
        };
      }
      case "notify_method_capability": {
        this.need("enotify", node, "notify_method_capability");
        const read = this.read(node, MATCHING, "notify_method_capability");
        const [uri, capability, keys] = positional(
          read,
          node,
          3,
          "notify_method_capability"
        );
        return {
          ...at,
          capability: this.string(capability, node, "notification capability"),
          keys: this.list(keys, node, "keys"),
          match: this.match(read, node),
          type: "notify_method_capability",
          uri: this.string(uri, node, "notification uri"),
        };
      }
      default: {
        return fail(node, `unknown test ${JSON.stringify(node.name)}`);
      }
    }
  }

  /**
   * RFC 7352 §3: `:header` and `:uniqueid` exclude each other. An invalid `:header` name is no
   * error; the test is then false at run time.
   */
  private duplicate(node: TestNode, at: Position): Test {
    this.need("duplicate", node, "duplicate");
    const read = this.read(
      node,
      {
        handle: { group: "handle", param: "string" },
        header: { group: "source", param: "string" },
        last: { group: "last" },
        seconds: { group: "seconds", param: "number" },
        uniqueid: { group: "source", param: "string" },
      },
      "duplicate"
    );
    positional(read, node, 0, "duplicate");
    return {
      ...at,
      handle: this.tagString(read, "handle"),
      header: this.tagString(read, "header"),
      last: read.tags.has("last"),
      seconds: tagNumber(read, "seconds"),
      type: "duplicate",
      uniqueId: this.tagString(read, "uniqueid"),
    };
  }

  private specialUseExists(node: TestNode, at: Position): Test {
    this.need("special-use", node, "specialuse_exists");
    const read = this.read(node, {}, "specialuse_exists");
    const args = read.positional;
    if (args.length !== 1 && args.length !== 2) {
      fail(
        args[2] ?? node,
        `specialuse_exists takes 1 or 2 positional arguments, found ${args.length}`
      );
    }
    const [first, second] = args;
    const attributes = listNode(
      second ?? first,
      node,
      "special-use attributes"
    ).items.map((item) => this.specialUse(this.text(item), item));
    return {
      ...at,
      attributes,
      mailbox: second ? this.string(first, node, "mailbox") : null,
      type: "specialuse_exists",
    };
  }

  private addressTest(node: TestNode, at: Position): Test {
    if (node.name === "envelope") {
      this.need("envelope", node, "envelope");
    }
    const onHeaders = node.name === "address";
    const read = this.read(
      node,
      {
        ...MATCHING,
        ...ADDRESS_PART_TAGS,
        ...(onHeaders ? { ...INDEX_TAGS, ...MIME_SCOPE_TAGS } : {}),
      },
      node.name
    );
    const [first, keys] = positional(read, node, 2, node.name);
    const match = this.match(read, node);
    const part = addressPart(read);
    const keyList = this.list(keys, node, "keys");
    if (onHeaders) {
      return {
        ...at,
        headers: this.headerNames(first, node),
        keys: keyList,
        match,
        part,
        type: "address",
        ...fieldIndex(read),
        ...mimeScope(read),
      };
    }
    const partsNode = listNode(first, node, "envelope parts");
    const envelopeParts = partsNode.items.map((item) => {
      const value = this.text(item);
      if (!(
        this.dynamic(value) || ["from", "to"].includes(value.toLowerCase())
      )) {
        fail(item, `unsupported envelope part ${JSON.stringify(value)}`);
      }
      return value;
    });
    return {
      ...at,
      envelopeParts,
      keys: keyList,
      match,
      part,
      type: "envelope",
    };
  }

  private body(node: TestNode, at: Position): Test {
    this.need("body", node, "body");
    const read = this.read(
      node,
      {
        ...MATCHING,
        content: { group: "transform", param: "stringList" },
        raw: { group: "transform" },
        text: { group: "transform" },
      },
      "body"
    );
    const [keys] = positional(read, node, 1, "body");
    const kind = read.groups.get("transform") ?? "text";
    const content = read.tags.get("content");
    return {
      ...at,
      keys: this.list(keys, node, "keys"),
      match: this.match(read, node),
      transform:
        kind === "content" && content
          ? {
              contentTypes: this.list(
                content.param ?? undefined,
                content.tag,
                ":content"
              ),
              type: "content",
            }
          : { type: kind === "raw" ? "raw" : "text" },
      type: "body",
    };
  }

  private date(node: TestNode, at: Position): Test {
    this.need("date", node, node.name);
    const isDate = node.name === "date";
    const read = this.read(
      node,
      {
        ...MATCHING,
        zone: { group: "zone", param: "string" },
        ...(isDate ? { originalzone: { group: "zone" }, ...INDEX_TAGS } : {}),
      },
      node.name
    );
    const args = positional(read, node, isDate ? 3 : 2, node.name);
    let zone: DateZone = { type: "local" };
    const zoneTag = read.tags.get("zone");
    if (zoneTag) {
      const value = this.string(
        zoneTag.param ?? undefined,
        zoneTag.tag,
        ":zone"
      );
      if (!(this.dynamic(value) || ZONE.test(value))) {
        fail(
          zoneTag.tag,
          `invalid time zone ${JSON.stringify(value)}, expected +hhmm or -hhmm`
        );
      }
      zone = { type: "fixed", zone: value };
    } else if (read.tags.has("originalzone")) {
      zone = { type: "original" };
    }
    const partArg = isDate ? args[1] : args[0];
    const datePart = this.string(partArg, node, "date part");
    if (!(this.dynamic(datePart) || DATE_PARTS.has(datePart.toLowerCase()))) {
      fail(partArg ?? node, `unknown date part ${JSON.stringify(datePart)}`);
    }
    const keys = this.list(isDate ? args[2] : args[1], node, "keys");
    const match = this.match(read, node);
    if (isDate) {
      const headerNode = stringNode(args[0], node, "header name");
      const header = this.text(headerNode);
      if (!(this.dynamic(header) || FIELD_NAME.test(header))) {
        fail(headerNode, `invalid header name ${JSON.stringify(header)}`);
      }
      return {
        ...at,
        datePart,
        header,
        keys,
        match,
        type: "date",
        zone,
        ...fieldIndex(read),
      };
    }
    return { ...at, datePart, keys, match, type: "currentdate", zone };
  }
}

/**
 * Checks a parsed script against the enabled extensions (default: the advertised list) and
 * compiles it to the typed form `execute` runs. The first problem is returned as `invalidSieve`
 * with its line and column.
 */
export const validate = (
  script: ScriptNode,
  enabledExtensions: readonly string[] = SUPPORTED_EXTENSIONS
): Result<CompiledScript, InvalidSieve> => {
  try {
    return Result.ok(new Validator(enabledExtensions).script(script));
  } catch (error) {
    if (error instanceof InvalidSieve) {
      return Result.err(error);
    }
    throw error;
  }
};
