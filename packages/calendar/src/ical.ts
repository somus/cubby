// An iCalendar (RFC 5545) reader: content lines unfolded and split into components, properties,
// parameters and values. Bounded: a stream past its line, depth or component limits is refused,
// so a crafted file costs a bounded parse.

export interface ICalProperty {
  /** Upper case. */
  name: string;
  /** By upper-case name; each value unquoted. */
  params: Record<string, string[]>;
  value: string;
}

export interface ICalComponent {
  /** Upper case. */
  name: string;
  properties: ICalProperty[];
  components: ICalComponent[];
}

/** The bounds of one parse: lines, nesting, and components in all. */
const MAX_LINES = 50_000;
const MAX_DEPTH = 8;
const MAX_COMPONENTS = 2000;

const NAME = /^[A-Za-z0-9-]+$/u;

/** RFC 5545 §3.1: a line break followed by a space or tab continues the line. */
const unfold = (text: string): string[] =>
  text
    .replaceAll(/\r?\n[ \t]/gu, "")
    .split(/\r?\n/u)
    .filter((line) => line !== "");

/** Splits `text` at `separator` outside double quotes. */
const splitOutside = (text: string, separator: string): string[] => {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted;
    }
    if (char === separator && !quoted) {
      out.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  out.push(current);
  return out;
};

const unquote = (value: string): string =>
  value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;

/** Where a content line's value starts: its first colon outside quotes, or -1. */
const valueColon = (line: string): number => {
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '"') {
      quoted = !quoted;
    } else if (line[i] === ":" && !quoted) {
      return i;
    }
  }
  return -1;
};

/** A content line's parameters by upper-case name, or null when one is malformed. */
const paramsOf = (
  params: readonly string[]
): Record<string, string[]> | null => {
  const parsed: Record<string, string[]> = {};
  for (const param of params) {
    const equals = param.indexOf("=");
    const key = param.slice(0, equals).toUpperCase();
    if (equals < 1 || !NAME.test(key)) {
      return null;
    }
    parsed[key] = splitOutside(param.slice(equals + 1), ",").map(unquote);
  }
  return parsed;
};

/** One content line (§3.1): name, parameters and value; null when malformed. */
const contentLine = (line: string): ICalProperty | null => {
  const colon = valueColon(line);
  const [name = "", ...params] = splitOutside(
    line.slice(0, Math.max(colon, 0)),
    ";"
  );
  const parsed = colon === -1 || !NAME.test(name) ? null : paramsOf(params);
  return parsed === null
    ? null
    : {
        name: name.toUpperCase(),
        params: parsed,
        value: line.slice(colon + 1),
      };
};

/** Builds the component tree one content line at a time, within the bounds. */
class TreeBuilder {
  readonly top: ICalComponent[] = [];
  private readonly stack: ICalComponent[] = [];
  private count = 0;

  /** Takes one line; false when the stream is not iCalendar. */
  step(property: ICalProperty): boolean {
    const value = property.value.toUpperCase();
    if (property.name === "BEGIN") {
      return this.begin(value);
    }
    if (property.name === "END") {
      return this.stack.pop()?.name === value;
    }
    const current = this.stack.at(-1);
    current?.properties.push(property);
    return current !== undefined;
  }

  private begin(name: string): boolean {
    this.count += 1;
    if (
      this.stack.length >= MAX_DEPTH ||
      this.count > MAX_COMPONENTS ||
      !NAME.test(name)
    ) {
      return false;
    }
    const component: ICalComponent = { components: [], name, properties: [] };
    (this.stack.at(-1)?.components ?? this.top).push(component);
    this.stack.push(component);
    return true;
  }

  get open(): boolean {
    return this.stack.length > 0;
  }
}

/**
 * The top-level components of an iCalendar stream, or null when it is not one: a line that is no
 * content line, a BEGIN without its END, or past the bounds.
 */
export const parseICalendar = (text: string): ICalComponent[] | null => {
  const lines = unfold(text);
  if (lines.length > MAX_LINES) {
    return null;
  }
  const tree = new TreeBuilder();
  for (const line of lines) {
    const property = contentLine(line);
    if (!(property && tree.step(property))) {
      return null;
    }
  }
  return tree.open ? null : tree.top;
};

/** §3.3.11 TEXT: `\\n` a line break, `\\,`, `\\;` and `\\\\` themselves. */
export const unescapeText = (value: string): string =>
  value.replaceAll(/\\(?<char>[nN,;\\])/gu, (_, char: string) =>
    char === "n" || char === "N" ? "\n" : char
  );

/** The first property of a name. */
export const first = (
  component: ICalComponent,
  name: string
): ICalProperty | undefined =>
  component.properties.find((property) => property.name === name);

/** Every property of a name. */
export const all = (component: ICalComponent, name: string): ICalProperty[] =>
  component.properties.filter((property) => property.name === name);
