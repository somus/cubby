import { decodeWords, parseStructured } from "@cubby/mime";
import { isValidKeyword } from "@cubby/model";
import type { DeliveryRecord } from "@cubby/model";

import { Abort } from "./abort";
import type { Diagnostic, Located } from "./abort";
import type {
  BodyTransform,
  Command,
  CompiledScript,
  AddressPart,
  DateZone,
  FieldIndex,
  Match,
  MimeOption,
  MimeScope,
  SetModifier,
  Test,
} from "./compiled";
import { datePart, parseDateTime, parseZone } from "./date";
import {
  ADDRESS_HEADERS,
  parseAddressList,
  parseHeaderBlock,
  splitAddress,
} from "./headers";
import type { AddressParts, HeaderField } from "./headers";
import { LIMITS } from "./limits";
import { evaluateMatch, scanCost } from "./match";
import type { Meter } from "./match";
import { encodeUrl, parseMailto, uriScheme } from "./notify";
import type { MailtoTarget } from "./notify";
import {
  ADDRESS,
  bareAddress,
  FIELD_NAME,
  interpolate,
  isSpecialUseAttribute,
} from "./strings";
import { asciiLower, asciiUpper, decodeUtf8, fnv1a, truncate } from "./text";

/** The message and its envelope, as delivery sees them. */
export interface ExecutionInput {
  record: DeliveryRecord;
  /** The raw message, for `body :raw`. Without it :raw falls back to the decoded text. */
  raw?: Uint8Array;
  /** Envelope MAIL FROM; "" for the null reverse-path, null when there is no envelope. */
  envelopeFrom: string | null;
  /** The original envelope RCPT TO, including any +tag; null when there is none. */
  envelopeTo: string | null;
  /** The clamped 0 to 10 spam score; null when the message was not scored. */
  spamScore: number | null;
  /**
   * Every MIME entity's header fields, the message's own first, in the order they appear: what
   * `:mime :anychild` examines. Absent or null when the host could not read them; `:anychild`
   * then examines the message header only, with a warning.
   */
  partHeaders?: readonly (readonly PartField[])[] | null;
}

/** A part's header field as the MIME scanner reads it: name lowercased (null for a non-field line). */
export interface PartField {
  name: string | null;
  value: string;
}

/** What a vacation action asks the caller to check before replying (RFC 5230 §4.2). */
export interface VacationLookup {
  /** The address the reply would go to, lower-cased. */
  sender: string;
  handle: string;
  /** The response window in seconds, already clamped. */
  seconds: number;
}

/** A duplicate test's id under its handle (RFC 7352): what the host hashes and looks up. */
export interface DuplicateKey {
  handle: string;
  id: string;
}

/** An id the host records when the run finishes, until `seconds` from now. */
export interface DuplicateRecord extends DuplicateKey {
  seconds: number;
}

/** Everything the interpreter may ask of its host. It never reads a clock or does I/O itself. */
export interface ExecutionEnv {
  /** The current instant; every currentdate test in a run sees this one value. */
  now: Date;
  /** Whether a Mailbox exists, by name path. */
  mailboxExists: (name: string) => boolean;
  /** Whether a Mailbox has this id (RFC 9042); the host decides which id forms it reads. */
  mailboxIdExists: (id: string) => boolean;
  /**
   * Whether a Mailbox carries the special-use attribute (RFC 8579): the one at path `mailbox`, or
   * any when `mailbox` is null. `attribute` has use-attr syntax.
   */
  specialUseExists: (attribute: string, mailbox: string | null) => boolean;
  /** True when this sender already got a reply for `handle` within `seconds`; the action is then dropped. */
  vacationSeen: (lookup: VacationLookup) => boolean;
  /**
   * Whether an earlier run's duplicate test recorded this id under this handle, unexpired. It only
   * reads: what to record is `ExecutionResult.duplicates`.
   */
  duplicateSeen: (key: DuplicateKey) => boolean;
  /** The "local" zone for date tests, minutes east of UTC. Default 0 (UTC). */
  timeZoneOffsetMinutes?: number;
}

export type Action = Located &
  (
    | { type: "keep"; keywords: string[] }
    | {
        type: "fileinto";
        mailbox: string;
        create: boolean;
        copy: boolean;
        /** False when no target exists and :create was not given; the caller files to Inbox. */
        exists: boolean;
        keywords: string[];
        /** The :mailboxid, present only when a Mailbox has it; it wins over `mailbox`. */
        mailboxId?: string;
        /** The :specialuse, present only when a Mailbox has it; it wins over `mailbox`. */
        specialUse?: string;
      }
    | { type: "redirect"; address: string; copy: boolean }
    | { type: "discard" }
    | { type: "reject" | "ereject"; reason: string }
    | {
        type: "vacation";
        sender: string;
        reason: string;
        subject: string | null;
        from: string | null;
        addresses: string[];
        handle: string;
        /** The response window in seconds, already clamped. */
        seconds: number;
        mime: boolean;
      }
    | {
        /** RFC 5435/5436: a mailto notification; it never cancels the implicit keep. */
        type: "notify";
        /** The URI's addresses, at most `LIMITS.maxNotifyRecipients`, each a plain address. */
        recipients: string[];
        /** A `:from` that is an address; the host still sends only from its own. */
        from: string | null;
        importance: "1" | "2" | "3";
        /** `:message`, which wins over the URI's subject. */
        message: string | null;
        subject: string | null;
        body: string | null;
      }
  );

export interface ExecutionResult {
  /** Explicit actions in execution order, after duplicate suppression. Empty when aborted. */
  actions: Action[];
  /** True when no action cancelled the implicit keep; the caller applies the spam-aware placement. */
  implicitKeep: boolean;
  /** The final imap4flags internal variable as JMAP keywords, for the implicit keep. */
  keywords: string[];
  /**
   * The ids the duplicate tests saw, one per handle and id, for the host to record with the
   * delivery (RFC 7352 §3: only for a run that finished). Empty when aborted.
   */
  duplicates: DuplicateRecord[];
  /** True when the script ran `stop`. */
  stopped: boolean;
  /** True when a runtime error or a resource bound ended the run; only the implicit keep applies. */
  aborted: boolean;
  errors: Diagnostic[];
  warnings: Diagnostic[];
  /** Evaluation steps used. */
  steps: number;
}

const SYSTEM_FLAGS: Record<string, string> = {
  "\\answered": "$answered",
  "\\draft": "$draft",
  "\\flagged": "$flagged",
  "\\seen": "$seen",
};
const REJECT_CONFLICTS: ReadonlySet<string> = new Set([
  "keep",
  "fileinto",
  "redirect",
  "vacation",
  "reject",
  "ereject",
]);
const INTERNAL_FLAGS = "\u0000flags";

/** Splits flag strings on spaces and removes case-insensitive duplicates (RFC 5232 §3). */
const flagList = (values: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    for (const flag of value.split(" ")) {
      const key = asciiLower(flag);
      if (flag !== "" && !seen.has(key)) {
        seen.add(key);
        out.push(flag);
      }
    }
  }
  return out;
};

const applyModifiers = (
  value: string,
  modifiers: readonly SetModifier[]
): string => {
  let out = value;
  for (const modifier of modifiers) {
    switch (modifier) {
      case "lower": {
        out = asciiLower(out);
        break;
      }
      case "upper": {
        out = asciiUpper(out);
        break;
      }
      case "lowerfirst": {
        out = asciiLower(out.slice(0, 1)) + out.slice(1);
        break;
      }
      case "upperfirst": {
        out = asciiUpper(out.slice(0, 1)) + out.slice(1);
        break;
      }
      case "quotewildcard": {
        out = out.replaceAll(/[*?\\]/gu, "\\$&");
        break;
      }
      case "encodeurl": {
        out = encodeUrl(out);
        break;
      }
      default: {
        out = String([...out].length);
      }
    }
  }
  return out;
};

/** Where the body starts: after the first empty line, or at once when the message starts with one. */
const bodyStart = (raw: Uint8Array): number => {
  if (raw[0] === 0x0a) {
    return 1;
  }
  if (raw[0] === 0x0d && raw[1] === 0x0a) {
    return 2;
  }
  for (let i = 0; i + 1 < raw.length; i += 1) {
    if (raw[i] === 0x0a) {
      if (raw[i + 1] === 0x0a) {
        return i + 2;
      }
      if (raw[i + 1] === 0x0d && raw[i + 2] === 0x0a) {
        return i + 3;
      }
    }
  }
  return raw.length;
};

/** The undecoded body, of which at most `LIMITS.maxBodyScanBytes` are scanned. */
const rawBody = (raw: Uint8Array): string => {
  const start = bodyStart(raw);
  return decodeUtf8(raw.subarray(start, start + LIMITS.maxBodyScanBytes));
};

/**
 * RFC 5435 §3: where a notify sends. A method other than mailto is a run-time error; a mailto URI
 * Cubby does not send to (`parseMailto`) fails to compile, and aborts too in a form stored unchecked.
 */
const notifyTarget = (method: string, at: Located): MailtoTarget => {
  const scheme = uriScheme(method);
  if (scheme !== "mailto") {
    throw new Abort(
      at,
      `unsupported notification method ${JSON.stringify(scheme ?? method)}`
    );
  }
  const target = parseMailto(method);
  if (target === null) {
    throw new Abort(
      at,
      `the mailto URI needs 1 to ${LIMITS.maxNotifyRecipients} plain addresses and valid escapes`
    );
  }
  return target;
};

const DAY_SECONDS = 86_400;

/**
 * A vacation's response window in seconds: `:seconds` (RFC 6131) clamped to at least an hour and
 * at most 30 days, else `:days` clamped to 1 to 30 days.
 */
const vacationSeconds = (command: Command & { type: "vacation" }): number =>
  command.seconds === undefined
    ? Math.min(
        LIMITS.vacationDaysMax,
        Math.max(
          LIMITS.vacationDaysMin,
          command.days ?? LIMITS.vacationDaysDefault
        )
      ) * DAY_SECONDS
    : Math.min(
        LIMITS.vacationSecondsMax,
        Math.max(LIMITS.vacationSecondsMin, command.seconds)
      );

/** A fileinto's :mailboxid or :specialuse, kept only when a Mailbox has it. */
interface FileintoTarget {
  mailboxId?: string;
  specialUse?: string;
}

/** Whether the target names an existing Mailbox, which the name then only stands in for. */
const hasTarget = (target: FileintoTarget): boolean =>
  target.mailboxId !== undefined || target.specialUse !== undefined;

/** Whether `action` is a fileinto of this name and the same :mailboxid or :specialuse target. */
const sameTarget = (
  action: Action,
  mailbox: string,
  target: FileintoTarget
): boolean =>
  action.type === "fileinto" &&
  action.mailbox === mailbox &&
  action.mailboxId === target.mailboxId &&
  action.specialUse === target.specialUse;

/** The values of one address part; an address without a detail has no :detail value. */
const partValues = (
  addresses: readonly AddressParts[],
  part: AddressPart
): string[] =>
  addresses.flatMap((address) => {
    const value = address[part];
    return value === null ? [] : [value];
  });

/**
 * The named fields, all fields of the first name before those of the next. With `:index` only the
 * one field it counts to, or none past the end (RFC 5260 §6).
 */
const namedFields = (
  fields: readonly HeaderField[],
  names: readonly string[],
  index?: FieldIndex
): HeaderField[] => {
  const out: HeaderField[] = [];
  for (const name of names) {
    const lower = name.toLowerCase();
    for (const field of fields) {
      if (field.name === lower) {
        out.push(field);
      }
    }
  }
  if (index === undefined) {
    return out;
  }
  if (index.fieldno > out.length) {
    return [];
  }
  const field =
    out[index.last ? out.length - index.fieldno : index.fieldno - 1];
  return field === undefined ? [] : [field];
};

const MEDIA_TYPE = /^(?<type>[^/\s]+)\/(?<subtype>[^/\s]+)$/u;

type MimePart = "type" | "subtype" | "contenttype";

/** What :type, :subtype and :contenttype read of a field's lowercased value; null when it does not parse. */
const MIME_PARTS: Record<
  string,
  (value: string) => Record<MimePart, string> | null
> = {
  "content-disposition": (value) =>
    value === "" ? null : { contenttype: value, subtype: "", type: value },
  "content-type": (value) => {
    const media = MEDIA_TYPE.exec(value)?.groups;
    return media?.type && media.subtype
      ? { contenttype: value, subtype: media.subtype, type: media.type }
      : null;
  },
};

/**
 * What a header :mime option compares of one field (RFC 5703 §4.1): the type, subtype or both of
 * a Content-Type, the disposition of a Content-Disposition, or the named parameters, RFC 2231
 * and RFC 2047 decoded. A field that does not parse gives nothing; another field gives "" except
 * to `:count`, which counts the fields that parsed.
 */
const mimeValues = (
  field: HeaderField,
  option: MimeOption,
  params: readonly string[],
  counting: boolean
): string[] => {
  const parsed = parseStructured(field.value);
  if (option.type === "param") {
    return params.flatMap((name) => {
      const value = parsed.params.get(name.toLowerCase());
      return value === undefined ? [] : [value];
    });
  }
  const read = Object.hasOwn(MIME_PARTS, field.name)
    ? MIME_PARTS[field.name]
    : undefined;
  if (read === undefined) {
    return counting ? [] : [""];
  }
  const parts = read(parsed.value);
  return parts === null ? [] : [parts[option.type]];
};

/**
 * The values a header or address test compares in one entity's fields. Address counts fields
 * for `:index`, not the addresses in one; with `:mime` it reads any named field as addresses.
 */
const fieldValues = (
  test: Test & { type: "header" | "address" },
  names: readonly string[],
  params: readonly string[],
  fields: readonly HeaderField[]
): string[] => {
  if (test.type === "address") {
    const usable = test.mime
      ? names
      : names.filter((name) => ADDRESS_HEADERS.has(name.toLowerCase()));
    return partValues(
      namedFields(fields, usable, test.index).flatMap((field) =>
        parseAddressList(field.value).map(splitAddress)
      ),
      test.part
    );
  }
  const named = namedFields(fields, names, test.index);
  const option = test.mime?.option ?? null;
  if (option === null) {
    return named.map((field) => decodeWords(field.value));
  }
  const counting = test.match.matchType.type === "count";
  return named.flatMap((field) => mimeValues(field, option, params, counting));
};

const contentTypeMatchesText = (contentType: string): boolean => {
  const type = contentType.toLowerCase();
  if (type === "" || type === "text") {
    return true;
  }
  if (
    type.startsWith("/") ||
    type.endsWith("/") ||
    type.split("/").length > 2
  ) {
    return false;
  }
  return type.startsWith("text/");
};

class Run implements Meter {
  private readonly script: CompiledScript;
  private readonly input: ExecutionInput;
  private readonly env: ExecutionEnv;
  private readonly variablesEnabled: boolean;
  private readonly variables = new Map<string, string>();
  private matches: string[] = [];
  private headers: HeaderField[] | null = null;
  /** Every entity's fields for :anychild, read at its first use. */
  private parts: HeaderField[][] | null = null;
  readonly actions: Action[] = [];
  readonly warnings: Diagnostic[] = [];
  implicitKeep = true;
  steps = 0;
  private redirects = 0;
  private vacationRan = false;
  /** Duplicate tests looked up so far, against `LIMITS.maxDuplicateTests`. */
  private duplicateLookups = 0;
  private notifications = 0;
  /** What the duplicate tests saw, by handle and id. */
  private readonly seenIds = new Map<string, DuplicateRecord>();
  /** The node being evaluated, for diagnostics. */
  private at: Located = { column: 1, line: 1 };

  constructor(
    script: CompiledScript,
    input: ExecutionInput,
    env: ExecutionEnv
  ) {
    this.script = script;
    this.input = input;
    this.env = env;
    this.variablesEnabled = script.extensions.includes("variables");
    this.variables.set(INTERNAL_FLAGS, "");
  }

  charge(steps: number): void {
    this.steps += steps;
    if (this.steps > LIMITS.maxSteps) {
      throw new Abort(this.at, `step budget of ${LIMITS.maxSteps} exceeded`);
    }
  }

  run(): boolean {
    return this.block(this.script.commands);
  }

  keywords(): string[] {
    return this.toKeywords(
      flagList([this.variables.get(INTERNAL_FLAGS) ?? ""]),
      this.at
    );
  }

  duplicates(): DuplicateRecord[] {
    return [...this.seenIds.values()];
  }

  // ------------------------------------------------------------------ strings

  private expand(text: string): string {
    if (!this.variablesEnabled) {
      return text;
    }
    return interpolate(
      text,
      this.variables,
      this.matches,
      LIMITS.maxVariableLength
    );
  }

  private expandAll(list: readonly string[]): string[] {
    return list.map((text) => this.expand(text));
  }

  private warn(at: Located, message: string): void {
    this.warnings.push({ column: at.column, line: at.line, message });
  }

  /** Warns at the current node, once per run for each message. */
  private warnOnce(message: string): void {
    if (!this.warnings.some((warning) => warning.message === message)) {
      this.warn(this.at, message);
    }
  }

  // ------------------------------------------------------------------ commands

  /** Runs commands; returns false when `stop` ran. */
  private block(commands: readonly Command[]): boolean {
    for (const command of commands) {
      this.at = command;
      if (!this.command(command)) {
        return false;
      }
    }
    return true;
  }

  private command(command: Command): boolean {
    switch (command.type) {
      case "if": {
        for (const branch of command.branches) {
          if (this.test(branch.test)) {
            return this.block(branch.block);
          }
        }
        return command.otherwise ? this.block(command.otherwise) : true;
      }
      case "stop": {
        return false;
      }
      case "set": {
        const value = applyModifiers(
          this.expand(command.value),
          command.modifiers
        );
        this.variables.set(
          command.name,
          truncate(value, LIMITS.maxVariableLength)
        );
        return true;
      }
      case "setflag":
      case "addflag":
      case "removeflag": {
        this.flags(command);
        return true;
      }
      default: {
        this.action(command);
        return true;
      }
    }
  }

  private flags(
    command: Command & { type: "setflag" | "addflag" | "removeflag" }
  ): void {
    const name = command.variable ?? INTERNAL_FLAGS;
    const given = flagList(this.expandAll(command.flags));
    const current = flagList([this.variables.get(name) ?? ""]);
    let next: string[];
    if (command.type === "setflag") {
      next = given;
    } else if (command.type === "addflag") {
      next = flagList([...current, ...given]);
    } else {
      const remove = new Set(given.map(asciiLower));
      next = current.filter((flag) => !remove.has(asciiLower(flag)));
    }
    this.variables.set(
      name,
      truncate(next.join(" "), LIMITS.maxVariableLength)
    );
  }

  private toKeywords(flags: readonly string[], at: Located): string[] {
    const out = new Set<string>();
    for (const flag of flags) {
      const lower = asciiLower(flag);
      const system = SYSTEM_FLAGS[lower];
      if (system) {
        out.add(system);
      } else if (isValidKeyword(lower)) {
        out.add(lower);
      } else {
        this.warn(
          at,
          `flag ${JSON.stringify(flag)} has no keyword equivalent and was dropped`
        );
      }
    }
    return [...out];
  }

  private currentKeywords(flags: string[] | null, at: Located): string[] {
    const list = flags
      ? flagList(this.expandAll(flags))
      : flagList([this.variables.get(INTERNAL_FLAGS) ?? ""]);
    return this.toKeywords(list, at);
  }

  private has(type: Action["type"]): Action | undefined {
    return this.actions.find((a) => a.type === type);
  }

  private push(action: Action): void {
    if (this.actions.length >= LIMITS.maxActions) {
      throw new Abort(action, `more than ${LIMITS.maxActions} actions`);
    }
    this.actions.push(action);
  }

  private rejectConflict(at: Located, type: Action["type"]): void {
    const rejected = this.has("reject") ?? this.has("ereject");
    if (rejected) {
      throw new Abort(at, `${type} cannot be combined with ${rejected.type}`);
    }
  }

  private action(command: Command): void {
    const at = { column: command.column, line: command.line };
    switch (command.type) {
      case "keep": {
        this.keep(command.flags, at);
        return;
      }
      case "discard": {
        this.implicitKeep = false;
        if (!this.has("discard")) {
          this.push({ ...at, type: "discard" });
        }
        return;
      }
      case "fileinto": {
        this.fileinto(command, at);
        return;
      }
      case "redirect": {
        this.redirect(command, at);
        return;
      }
      case "reject":
      case "ereject": {
        // A vacation that ran counts even when dedup or a missing sender dropped its action.
        const conflict = this.vacationRan
          ? "vacation"
          : this.actions.find((a) => REJECT_CONFLICTS.has(a.type))?.type;
        if (conflict) {
          throw new Abort(
            at,
            `${command.type} cannot be combined with ${conflict}`
          );
        }
        this.implicitKeep = false;
        this.push({
          ...at,
          reason: this.expand(command.reason),
          type: command.type,
        });
        return;
      }
      default: {
        this.message(command, at);
      }
    }
  }

  /** The actions that send the Account's own message: a vacation reply or a notification. */
  private message(command: Command, at: Located): void {
    if (command.type === "vacation") {
      this.vacation(command, at);
    } else if (command.type === "notify") {
      this.notify(command, at);
    } else {
      throw new Error(
        `sieve interpreter reached an unexpected command ${command.type}`
      );
    }
  }

  private keep(flags: string[] | null, at: Located): void {
    this.rejectConflict(at, "keep");
    this.implicitKeep = false;
    const keywords = this.currentKeywords(flags, at);
    const existing = this.has("keep");
    if (existing?.type === "keep") {
      existing.keywords = [...new Set([...existing.keywords, ...keywords])];
      return;
    }
    this.push({ ...at, keywords, type: "keep" });
  }

  private fileinto(command: Command & { type: "fileinto" }, at: Located): void {
    this.rejectConflict(at, "fileinto");
    if (!command.copy) {
      this.implicitKeep = false;
    }
    const mailbox = this.expand(command.mailbox);
    if (mailbox === "") {
      throw new Abort(at, "fileinto mailbox name is empty");
    }
    const keywords = this.currentKeywords(command.flags, at);
    const target = this.fileintoTarget(command, at);
    const existing = this.actions.find((a) => sameTarget(a, mailbox, target));
    if (existing?.type === "fileinto") {
      existing.keywords = [...new Set([...existing.keywords, ...keywords])];
      existing.create ||= command.create;
      return;
    }
    const exists = hasTarget(target) || this.env.mailboxExists(mailbox);
    if (!(exists || command.create)) {
      this.warn(
        at,
        `mailbox ${JSON.stringify(mailbox)} does not exist; filing to Inbox`
      );
    }
    this.push({
      ...at,
      copy: command.copy,
      create: command.create,
      exists,
      keywords,
      mailbox,
      type: "fileinto",
      ...target,
    });
  }

  /**
   * The :mailboxid or :specialuse Mailbox that exists, which the name only stands in for
   * (RFC 9042 §4, RFC 8579 §4). An unknown or missing one leaves the name; an invalid attribute
   * from a variable is warned about and left too, as an invalid name would be.
   */
  private fileintoTarget(
    command: Command & { type: "fileinto" },
    at: Located
  ): FileintoTarget {
    if (command.mailboxId !== undefined) {
      this.charge(1);
      const id = this.expand(command.mailboxId);
      return this.env.mailboxIdExists(id) ? { mailboxId: id } : {};
    }
    if (command.specialUse === undefined) {
      return {};
    }
    this.charge(1);
    const attribute = this.expand(command.specialUse);
    if (!isSpecialUseAttribute(attribute)) {
      this.warn(
        at,
        `invalid special-use attribute ${JSON.stringify(attribute)}; filing by name`
      );
      return {};
    }
    return this.env.specialUseExists(attribute, null)
      ? { specialUse: attribute }
      : {};
  }

  private redirect(command: Command & { type: "redirect" }, at: Located): void {
    this.rejectConflict(at, "redirect");
    const address = bareAddress(this.expand(command.address));
    if (!ADDRESS.test(address)) {
      throw new Abort(
        at,
        `invalid redirect address ${JSON.stringify(address)}`
      );
    }
    if (!command.copy) {
      this.implicitKeep = false;
    }
    const lower = address.toLowerCase();
    if (
      this.actions.some(
        (a) => a.type === "redirect" && a.address.toLowerCase() === lower
      )
    ) {
      return;
    }
    if (this.redirects >= LIMITS.maxRedirects) {
      throw new Abort(at, `more than ${LIMITS.maxRedirects} redirects`);
    }
    this.redirects += 1;
    this.push({ ...at, address, copy: command.copy, type: "redirect" });
  }

  private vacation(command: Command & { type: "vacation" }, at: Located): void {
    this.rejectConflict(at, "vacation");
    if (this.vacationRan) {
      throw new Abort(at, "vacation can run only once per script");
    }
    this.vacationRan = true;
    const sender = bareAddress(this.input.envelopeFrom ?? "").toLowerCase();
    if (sender === "") {
      this.warn(at, "vacation skipped: no envelope sender");
      return;
    }
    const seconds = vacationSeconds(command);
    const reason = this.expand(command.reason);
    const subject =
      command.subject === null ? null : this.expand(command.subject);
    let from = command.from === null ? null : this.expand(command.from);
    const fromAddress =
      from === null
        ? ""
        : bareAddress(
            from.includes("<") ? from.slice(from.lastIndexOf("<")) : from
          );
    if (from !== null && !ADDRESS.test(fromAddress)) {
      this.warn(
        at,
        `vacation :from ${JSON.stringify(from)} is not an address and was ignored`
      );
      from = null;
    }
    const handle =
      command.handle === null
        ? `auto-${fnv1a(JSON.stringify([reason, subject, from, command.mime]))}`
        : this.expand(command.handle);
    if (this.env.vacationSeen({ handle, seconds, sender })) {
      const window =
        seconds % DAY_SECONDS === 0
          ? `${seconds / DAY_SECONDS} days`
          : `${seconds} seconds`;
      this.warn(
        at,
        `vacation skipped: ${sender} already received a reply within ${window}`
      );
      return;
    }
    this.push({
      ...at,
      addresses: this.expandAll(command.addresses),
      from,
      handle,
      mime: command.mime,
      reason,
      seconds,
      sender,
      subject,
      type: "vacation",
    });
  }

  /**
   * RFC 5435 §3: a method Cubby does not support, or a mailto URI it does not send to
   * (`parseMailto`), is a run-time error. Runs past `LIMITS.maxNotifications` are dropped with a
   * warning, and an invalid `:from` or `:importance` from a variable is ignored with one.
   */
  private notify(command: Command & { type: "notify" }, at: Located): void {
    const target = notifyTarget(command.method, at);
    if (this.notifications >= LIMITS.maxNotifications) {
      this.warn(
        at,
        `a run sends at most ${LIMITS.maxNotifications} notification; this one was dropped`
      );
      return;
    }
    this.notifications += 1;
    this.push({
      ...at,
      body: target.body,
      from: this.notifyFrom(command.from, at),
      importance: this.importance(command.importance, at),
      message: command.message === null ? null : this.expand(command.message),
      recipients: target.recipients,
      subject: target.subject,
      type: "notify",
    });
  }

  /** notify's `:from` as a bare address; one that is not an address is ignored with a warning. */
  private notifyFrom(value: string | null, at: Located): string | null {
    if (value === null) {
      return null;
    }
    const given = this.expand(value);
    const from = bareAddress(
      given.includes("<") ? given.slice(given.lastIndexOf("<")) : given
    );
    if (ADDRESS.test(from)) {
      return from;
    }
    this.warn(
      at,
      `notify :from ${JSON.stringify(given)} is not an address and was ignored`
    );
    return null;
  }

  /** notify's `:importance`, "2" by default; another value from a variable is "2" with a warning. */
  private importance(value: string | null, at: Located): "1" | "2" | "3" {
    const given = value === null ? "2" : this.expand(value);
    if (given === "1" || given === "2" || given === "3") {
      return given;
    }
    this.warn(at, "notify :importance is not 1, 2 or 3; 2 is used");
    return "2";
  }

  // ------------------------------------------------------------------ tests

  private test(test: Test): boolean {
    this.at = test;
    this.charge(1);
    switch (test.type) {
      case "true": {
        return true;
      }
      case "false": {
        return false;
      }
      case "not": {
        return !this.test(test.operand);
      }
      case "allof": {
        return test.operands.every((operand) => this.test(operand));
      }
      case "anyof": {
        return test.operands.some((operand) => this.test(operand));
      }
      case "exists": {
        const names = this.expandAll(test.headers).map((name) =>
          name.toLowerCase()
        );
        return this.anyEntity(test.mime, (fields) =>
          names.every((name) => fields.some((field) => field.name === name))
        );
      }
      case "size": {
        return test.over
          ? this.input.record.size > test.limit
          : this.input.record.size < test.limit;
      }
      default: {
        return this.extensionTest(test);
      }
    }
  }

  /** The tests of the later extensions, then the match and Mailbox tests. */
  private extensionTest(
    test: Exclude<
      Test,
      { type: "true" | "false" | "not" | "allof" | "anyof" | "exists" | "size" }
    >
  ): boolean {
    switch (test.type) {
      case "duplicate": {
        return this.duplicate(test);
      }
      case "valid_notify_method": {
        // RFC 5435 §4: true only when every URI is one notify would send to.
        return this.expandAll(test.uris).every((uri) => {
          this.charge(1 + scanCost(uri.length));
          return parseMailto(uri) !== null;
        });
      }
      case "notify_method_capability": {
        return this.notifyCapability(test);
      }
      default: {
        return "match" in test ? this.matchTest(test) : this.mailboxTest(test);
      }
    }
  }

  /**
   * RFC 5436 §2.2: whether a mail recipient is online is unknown, so "maybe". An invalid URI or
   * another capability has no value, which fails without an error (RFC 5435 §5).
   */
  private notifyCapability(
    test: Test & { type: "notify_method_capability" }
  ): boolean {
    const uri = this.expand(test.uri);
    this.charge(scanCost(uri.length));
    const known =
      asciiLower(this.expand(test.capability)) === "online" &&
      parseMailto(uri) !== null;
    return this.decide(
      test.match,
      known ? ["maybe"] : [],
      this.expandAll(test.keys)
    );
  }

  /**
   * RFC 7352 §3: true when an earlier run recorded the id under the handle. An id seen first, or
   * again with `:last`, is recorded for `:seconds` (clamped) once the run finishes; ids from
   * earlier in this run do not count, so the same test answers the same way twice. `:seconds 0`,
   * a missing field and an invalid field name are false and record nothing, and so is every test
   * past `LIMITS.maxDuplicateTests`, with a warning.
   */
  private duplicate(test: Test & { type: "duplicate" }): boolean {
    const seconds = Math.min(
      LIMITS.duplicateSecondsMax,
      test.seconds ?? LIMITS.duplicateSecondsDefault
    );
    const id = seconds === 0 ? null : this.duplicateId(test);
    if (id === null) {
      return false;
    }
    if (this.duplicateLookups >= LIMITS.maxDuplicateTests) {
      this.warnOnce(
        `a run evaluates at most ${LIMITS.maxDuplicateTests} duplicate tests; later ones are false`
      );
      return false;
    }
    this.duplicateLookups += 1;
    const handle = test.handle === null ? "" : this.expand(test.handle);
    const seen = this.env.duplicateSeen({ handle, id });
    if (!seen || test.last) {
      this.recordSeen({ handle, id, seconds });
    }
    return seen;
  }

  /** RFC 7352 leaves differing :seconds for one id in a run undefined; the longest is kept. */
  private recordSeen(entry: DuplicateRecord): void {
    const key = `${entry.handle}\u0000${entry.id}`;
    const earlier = this.seenIds.get(key)?.seconds ?? 0;
    this.seenIds.set(key, {
      ...entry,
      seconds: Math.max(earlier, entry.seconds),
    });
  }

  /** The tracked id: `:uniqueid`, else the first `:header` or Message-ID field; null when absent. */
  private duplicateId(test: Test & { type: "duplicate" }): string | null {
    if (test.uniqueId !== null) {
      return this.expand(test.uniqueId);
    }
    const name = test.header === null ? "message-id" : this.expand(test.header);
    if (!FIELD_NAME.test(name)) {
      return null;
    }
    const [field] = namedFields(this.fields(), [name]);
    return field === undefined ? null : field.value;
  }

  /** mailboxexists, mailboxidexists and specialuse_exists: every name, id or attribute, a step each. */
  private mailboxTest(
    test: Test & {
      type: "mailboxexists" | "mailboxidexists" | "specialuse_exists";
    }
  ): boolean {
    if (test.type === "mailboxexists") {
      return this.expandAll(test.mailboxes).every((name) => {
        this.charge(1);
        return this.env.mailboxExists(name);
      });
    }
    if (test.type === "mailboxidexists") {
      return this.expandAll(test.mailboxIds).every((id) => {
        this.charge(1);
        return this.env.mailboxIdExists(id);
      });
    }
    const mailbox = test.mailbox === null ? null : this.expand(test.mailbox);
    return this.expandAll(test.attributes).every((attribute) => {
      this.charge(1);
      return (
        isSpecialUseAttribute(attribute) &&
        this.env.specialUseExists(attribute, mailbox)
      );
    });
  }

  private matchTest(test: Test & { match: Match }): boolean {
    const keys = this.expandAll("keys" in test ? test.keys : []);
    let values: string[];
    switch (test.type) {
      case "header":
      case "address": {
        const names = this.expandAll(test.headers);
        const params = this.mimeParams(test);
        return this.anyEntity(test.mime, (fields) =>
          this.decide(
            test.match,
            fieldValues(test, names, params, fields),
            keys
          )
        );
      }
      case "envelope": {
        values = partValues(
          this.envelope(this.expandAll(test.envelopeParts)),
          test.part
        );
        break;
      }
      case "body": {
        values = this.body(test.transform);
        break;
      }
      case "date":
      case "currentdate": {
        // A missing or invalid date gives no value: false, and a :count of 0 (RFC 5260 §4).
        const value = this.date(test);
        values = value === null ? [] : [value];
        break;
      }
      case "spamtest": {
        return this.spamtest(test);
      }
      case "hasflag": {
        const names = test.variables ?? [INTERNAL_FLAGS];
        values = flagList(names.map((name) => this.variables.get(name) ?? ""));
        return this.decide(
          test.match,
          values,
          flagList(this.expandAll(test.flags))
        );
      }
      case "string": {
        values = this.expandAll(test.sources);
        if (test.match.matchType.type === "count") {
          values = values.filter((v) => v !== "");
        }
        break;
      }
      default: {
        throw new Error(
          `sieve interpreter reached an unexpected test ${test.type}`
        );
      }
    }
    return this.decide(test.match, values, keys);
  }

  private decide(
    match: Match,
    values: readonly string[],
    keys: readonly string[]
  ): boolean {
    const outcome = evaluateMatch(match, values, keys, this);
    if (outcome.matched && outcome.captures && this.variablesEnabled) {
      this.matches = outcome.captures.map((c) =>
        truncate(c, LIMITS.maxVariableLength)
      );
    }
    return outcome.matched;
  }

  private fields(): HeaderField[] {
    this.headers ??= parseHeaderBlock(this.input.record.headerBlock);
    return this.headers;
  }

  /**
   * Whether `check` holds for the message header or, with `:mime :anychild`, for any entity's
   * header (RFC 5703 §4.1), each entity examined costing a step.
   */
  private anyEntity(
    mime: MimeScope | undefined,
    check: (fields: readonly HeaderField[]) => boolean
  ): boolean {
    if (!mime?.anychild) {
      return check(this.fields());
    }
    let examined = 0;
    let fieldCount = 0;
    for (const fields of this.entities()) {
      fieldCount += fields.length;
      if (examined > 0 && fieldCount > LIMITS.maxMimeFieldsPerTest) {
        this.warnOnce(
          `:anychild examines at most ${LIMITS.maxMimeFieldsPerTest} header fields per test; the rest of the message was not examined`
        );
        return false;
      }
      examined += 1;
      this.charge(1);
      if (check(fields)) {
        return true;
      }
    }
    return false;
  }

  /** A header test's `:param` names, expanded once for every entity it examines. */
  private mimeParams(test: Test & { type: "header" | "address" }): string[] {
    const option = test.type === "header" ? test.mime?.option : undefined;
    return option?.type === "param" ? this.expandAll(option.params) : [];
  }

  /** The entities :anychild examines: at most `LIMITS.maxMimeEntities`, the message's own first. */
  private entities(): HeaderField[][] {
    if (this.parts !== null) {
      return this.parts;
    }
    const given = this.input.partHeaders;
    if (!given) {
      this.warnOnce(
        "MIME part headers are unavailable; :anychild examines the message header only"
      );
      this.parts = [this.fields()];
      return this.parts;
    }
    if (given.length > LIMITS.maxMimeEntities) {
      this.warnOnce(
        `the message has ${given.length} MIME entities; :anychild examines the first ${LIMITS.maxMimeEntities}`
      );
    }
    this.parts = given
      .slice(0, LIMITS.maxMimeEntities)
      .map((fields) =>
        fields.flatMap(({ name, value }) =>
          name === null ? [] : [{ name, value }]
        )
      );
    return this.parts;
  }

  private envelope(parts: readonly string[]): AddressParts[] {
    const out: AddressParts[] = [];
    for (const part of parts) {
      const lower = part.toLowerCase();
      let value: string | null = null;
      if (lower === "from") {
        value = this.input.envelopeFrom;
      } else if (lower === "to") {
        value = this.input.envelopeTo;
      }
      if (value !== null) {
        out.push(splitAddress(bareAddress(value)));
      }
    }
    return out;
  }

  private body(transform: BodyTransform): string[] {
    const { record, raw } = this.input;
    switch (transform.type) {
      case "raw": {
        return [raw ? rawBody(raw) : record.ftsText];
      }
      case "content": {
        return this.expandAll(transform.contentTypes).some(
          contentTypeMatchesText
        )
          ? [record.ftsText]
          : [];
      }
      default: {
        return [record.ftsText];
      }
    }
  }

  private zoneOffset(zone: DateZone, original: number): number | null {
    switch (zone.type) {
      case "fixed": {
        return parseZone(this.expand(zone.zone));
      }
      case "original": {
        return original;
      }
      default: {
        return this.env.timeZoneOffsetMinutes ?? 0;
      }
    }
  }

  private date(test: Test & { type: "date" | "currentdate" }): string | null {
    let ms: number;
    let original: number;
    if (test.type === "date") {
      const [first] = namedFields(
        this.fields(),
        [this.expand(test.header)],
        test.index
      ).map((field) => field.value);
      const parsed = first === undefined ? null : parseDateTime(first);
      if (!parsed) {
        return null;
      }
      ({ ms } = parsed);
      original = parsed.offset;
    } else {
      ms = this.env.now.getTime();
      original = this.env.timeZoneOffsetMinutes ?? 0;
    }
    const offset = this.zoneOffset(test.zone, original);
    if (offset === null) {
      this.warn(test, "invalid :zone; the test is false");
      return null;
    }
    const part = datePart(ms, offset, this.expand(test.datePart));
    if (part === null) {
      this.warn(test, "unknown date part; the test is false");
    }
    return part;
  }

  /** RFC 5235 values from the 0 to 10 score: 1 to 10 without :percent, 0 to 100 with it, "0" untested. */
  private spamtest(test: Test & { type: "spamtest" }): boolean {
    const score = this.input.spamScore;
    let value = "0";
    if (score !== null) {
      const clamped = Math.min(10, Math.max(0, score));
      value = test.percent
        ? String(Math.round(clamped * 10))
        : String(Math.max(1, Math.floor(clamped)));
    }
    const values =
      test.match.matchType.type === "count" && score === null ? [] : [value];
    return this.decide(test.match, values, [this.expand(test.value)]);
  }
}

/**
 * Runs a compiled script against one message. Pure apart from the injected `env` callbacks.
 * Runtime errors and exceeded bounds abort the run: the result is flagged `aborted`, carries the
 * error, no explicit actions, and the implicit keep.
 */
export const execute = (
  script: CompiledScript,
  input: ExecutionInput,
  env: ExecutionEnv
): ExecutionResult => {
  const run = new Run(script, input, env);
  try {
    const finished = run.run();
    return {
      aborted: false,
      actions: run.actions,
      duplicates: run.duplicates(),
      errors: [],
      implicitKeep: run.implicitKeep,
      keywords: run.keywords(),
      steps: run.steps,
      stopped: !finished,
      warnings: run.warnings,
    };
  } catch (error) {
    if (error instanceof Abort) {
      return {
        aborted: true,
        actions: [],
        duplicates: [],
        errors: [error.diagnostic],
        implicitKeep: true,
        keywords: [],
        steps: run.steps,
        stopped: false,
        warnings: run.warnings,
      };
    }
    throw error;
  }
};
