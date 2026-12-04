// The validated, typed form of a script. It is plain JSON: this is what the store keeps in
// sieve_scripts.astJson so that delivery never re-parses the source.

export const COMPILED_VERSION = 1;

export type ComparatorName = "i;octet" | "i;ascii-casemap" | "i;ascii-numeric";
export type Relation = "gt" | "ge" | "lt" | "le" | "eq" | "ne";
/** "user" and "detail" (RFC 5233) split the local part at its first "+". */
export type AddressPart = "all" | "localpart" | "domain" | "user" | "detail";

/** RFC 5260 §6 `:index`: the field to test, counted from 1, from the bottom when `last`. */
export interface FieldIndex {
  fieldno: number;
  last: boolean;
}

/**
 * RFC 5703 §4: `:mime` reads MIME header fields; with `anychild` the test holds when it holds for
 * any entity of the message, the message itself included.
 */
export interface MimeScope {
  anychild: boolean;
}

/** RFC 5703 §4.1 MIMEOPTS: what a header :mime test compares of a structured field. */
export type MimeOption =
  | { type: "type" | "subtype" | "contenttype" }
  | { type: "param"; params: string[] };

export type MatchType =
  | { type: "is" }
  | { type: "contains" }
  | { type: "matches" }
  | { type: "value"; relation: Relation }
  | { type: "count"; relation: Relation };

export interface Match {
  comparator: ComparatorName;
  matchType: MatchType;
}

export type DateZone =
  | { type: "local" }
  | { type: "original" }
  | { type: "fixed"; zone: string };

export type BodyTransform =
  | { type: "text" }
  | { type: "raw" }
  | { type: "content"; contentTypes: string[] };

export type SetModifier =
  | "lower"
  | "upper"
  | "lowerfirst"
  | "upperfirst"
  | "quotewildcard"
  /** RFC 5435 §6, precedence 15. */
  | "encodeurl"
  | "length";

interface At {
  line: number;
  column: number;
}

// Strings below are stored after encoded-character decoding and before variable expansion. A field
// an extension added is optional and absent when unused, so a form compiled before it still loads
// and COMPILED_VERSION stays 1.

export type Test = At &
  (
    | { type: "true" }
    | { type: "false" }
    | { type: "not"; operand: Test }
    | { type: "allof" | "anyof"; operands: Test[] }
    | {
        type: "header";
        match: Match;
        headers: string[];
        keys: string[];
        index?: FieldIndex;
        mime?: MimeScope & { option: MimeOption | null };
      }
    | {
        type: "address";
        match: Match;
        part: AddressPart;
        headers: string[];
        keys: string[];
        index?: FieldIndex;
        mime?: MimeScope;
      }
    | {
        type: "envelope";
        match: Match;
        part: AddressPart;
        envelopeParts: string[];
        keys: string[];
      }
    | { type: "exists"; headers: string[]; mime?: MimeScope }
    | { type: "size"; over: boolean; limit: number }
    | { type: "body"; match: Match; transform: BodyTransform; keys: string[] }
    | {
        type: "date";
        match: Match;
        zone: DateZone;
        header: string;
        datePart: string;
        keys: string[];
        index?: FieldIndex;
      }
    | {
        type: "currentdate";
        match: Match;
        zone: DateZone;
        datePart: string;
        keys: string[];
      }
    | { type: "spamtest"; match: Match; percent: boolean; value: string }
    | { type: "mailboxexists"; mailboxes: string[] }
    | { type: "mailboxidexists"; mailboxIds: string[] }
    | {
        type: "specialuse_exists";
        mailbox: string | null;
        attributes: string[];
      }
    | {
        type: "hasflag";
        match: Match;
        variables: string[] | null;
        flags: string[];
      }
    | { type: "string"; match: Match; sources: string[]; keys: string[] }
    | { type: "valid_notify_method"; uris: string[] }
    | {
        /** RFC 5435 §5. */
        type: "notify_method_capability";
        match: Match;
        uri: string;
        capability: string;
        keys: string[];
      }
    | {
        /** RFC 7352: the id is the first Message-ID, else the `header` field's value or `uniqueId`. */
        type: "duplicate";
        handle: string | null;
        header: string | null;
        uniqueId: string | null;
        seconds: number | null;
        last: boolean;
      }
  );

export interface Branch {
  test: Test;
  block: Command[];
}

export type Command = At &
  (
    | { type: "if"; branches: Branch[]; otherwise: Command[] | null }
    | { type: "stop" }
    | { type: "keep"; flags: string[] | null }
    | { type: "discard" }
    | {
        type: "fileinto";
        mailbox: string;
        copy: boolean;
        create: boolean;
        flags: string[] | null;
        /** RFC 9042: the Mailbox to file into when one has this id, else `mailbox`. */
        mailboxId?: string;
        /** RFC 8579: the Mailbox to file into when one has this attribute, else `mailbox`. */
        specialUse?: string;
      }
    | { type: "redirect"; address: string; copy: boolean }
    | { type: "reject" | "ereject"; reason: string }
    | {
        type: "vacation";
        days: number | null;
        /** RFC 6131: the window in seconds, which replaces `days`. */
        seconds?: number;
        subject: string | null;
        from: string | null;
        addresses: string[];
        mime: boolean;
        handle: string | null;
        reason: string;
      }
    | {
        type: "setflag" | "addflag" | "removeflag";
        variable: string | null;
        flags: string[];
      }
    | { type: "set"; name: string; value: string; modifiers: SetModifier[] }
    | {
        /** RFC 5435 §3; `method` is a constant, never expanded. */
        type: "notify";
        method: string;
        from: string | null;
        importance: string | null;
        options: string[];
        message: string | null;
      }
  );

export interface CompiledScript {
  version: typeof COMPILED_VERSION;
  /** Capabilities named in `require`, lower-cased, in order. */
  extensions: string[];
  commands: Command[];
}

const testExaminesParts = (test: Test): boolean => {
  switch (test.type) {
    case "not": {
      return testExaminesParts(test.operand);
    }
    case "allof":
    case "anyof": {
      return test.operands.some(testExaminesParts);
    }
    case "header":
    case "address":
    case "exists": {
      return test.mime?.anychild === true;
    }
    default: {
      return false;
    }
  }
};

const blockExaminesParts = (commands: readonly Command[]): boolean =>
  commands.some(
    (command) =>
      command.type === "if" &&
      (command.branches.some(
        (branch) =>
          testExaminesParts(branch.test) || blockExaminesParts(branch.block)
      ) ||
        (command.otherwise !== null && blockExaminesParts(command.otherwise)))
  );

/** Whether a run can read `ExecutionInput.partHeaders`: some test uses `:mime :anychild`. */
export const examinesParts = (script: CompiledScript): boolean =>
  blockExaminesParts(script.commands);
