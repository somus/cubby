// The XML writer and the multistatus responses built on it (RFC 4918 §13, RFC 6578 §3.6). Every
// namespace is declared once on the root with a fixed prefix where it has one, and text and
// attribute values are escaped so the parser reads back exactly what was written; a character XML
// does not allow becomes U+FFFD.
import { NS } from "./names";
import type { Name } from "./names";
import type { XmlAttribute, XmlElement, XmlNode } from "./xml";

const PREFIXES: ReadonlyMap<string, string> = new Map([
  [NS.apple, "I"],
  [NS.caldav, "C"],
  [NS.carddav, "CR"],
  [NS.cs, "CS"],
  [NS.dav, "D"],
]);

export const element = (
  name: Name,
  children: readonly XmlNode[] = [],
  attributes: readonly XmlAttribute[] = []
): XmlElement => ({ attributes, children, name: name.name, ns: name.ns });

const REPLACEMENT = "�";

const TEXT_ESCAPES: ReadonlyMap<number, string> = new Map([
  [0x26, "&amp;"],
  [0x3c, "&lt;"],
  [0x3e, "&gt;"],
  [0x0d, "&#13;"],
]);

/** In an attribute, whitespace other than a space is a reference too, or the parser would make it a space. */
const ATTRIBUTE_ESCAPES: ReadonlyMap<number, string> = new Map([
  ...TEXT_ESCAPES,
  [0x22, "&quot;"],
  [0x0a, "&#10;"],
  [0x09, "&#9;"],
]);

/** A UTF-16 code unit that is no XML character: a control, U+FFFE, U+FFFF or a lone surrogate. */
const isForbidden = (c: number): boolean =>
  (c < 0x20 && c !== 0x09 && c !== 0x0a) ||
  c === 0xff_fe ||
  c === 0xff_ff ||
  (c >= 0xd8_00 && c <= 0xdf_ff);

/** Text or an attribute value escaped, with every character XML does not allow made U+FFFD. */
const escape = (text: string, attribute: boolean): string => {
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.codePointAt(i) ?? 0;
    if (c > 0xff_ff) {
      // A surrogate pair, read whole.
      i += 1;
      continue;
    }
    const replacement =
      (attribute ? ATTRIBUTE_ESCAPES : TEXT_ESCAPES).get(c) ??
      (isForbidden(c) ? REPLACEMENT : null);
    if (replacement !== null) {
      out += text.slice(from, i) + replacement;
      from = i + 1;
    }
  }
  return from === 0 ? text : out + text.slice(from);
};

/**
 * Each namespace the tree uses, in document order, with its prefix: a fixed one, `xml`, or `x0`,
 * `x1` and on for the others.
 */
const prefixesOf = (root: XmlElement): Map<string, string> => {
  const prefixes = new Map<string, string>([[NS.xml, "xml"]]);
  let generated = 0;
  const add = (ns: string): void => {
    if (ns !== "" && !prefixes.has(ns)) {
      const fixed = PREFIXES.get(ns);
      prefixes.set(ns, fixed ?? `x${generated}`);
      generated += fixed === undefined ? 1 : 0;
    }
  };
  const pending: XmlElement[] = [root];
  for (let el = pending.pop(); el; el = pending.pop()) {
    add(el.ns);
    for (const a of el.attributes) {
      add(a.ns);
    }
    for (let i = el.children.length - 1; i >= 0; i -= 1) {
      const child = el.children[i];
      if (child !== undefined && typeof child !== "string") {
        pending.push(child);
      }
    }
  }
  return prefixes;
};

/**
 * The document of one root element, with the XML declaration. Names in no namespace are written
 * unprefixed, which is right because no default namespace is ever declared.
 */
export const writeXml = (root: XmlElement): string => {
  const prefixes = prefixesOf(root);
  const qname = (n: Name): string =>
    n.ns === "" ? n.name : `${prefixes.get(n.ns)}:${n.name}`;
  const out: string[] = ['<?xml version="1.0" encoding="utf-8"?>\n'];
  const write = (el: XmlElement, isRoot: boolean): void => {
    const tag = qname(el);
    out.push("<", tag);
    if (isRoot) {
      for (const [ns, prefix] of prefixes) {
        if (prefix !== "xml") {
          out.push(` xmlns:${prefix}="`, escape(ns, true), '"');
        }
      }
    }
    for (const a of el.attributes) {
      out.push(" ", qname(a), '="', escape(a.value, true), '"');
    }
    if (el.children.length === 0) {
      out.push("/>");
      return;
    }
    out.push(">");
    for (const child of el.children) {
      if (typeof child === "string") {
        out.push(escape(child, false));
      } else {
        write(child, false);
      }
    }
    out.push("</", tag, ">");
  };
  write(root, true);
  return out.join("");
};

/** The bytes an href keeps as they are: RFC 3986's unreserved characters and the path's `/`. */
const KEPT = new Set(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~/"
);
const encoder = new TextEncoder();

/**
 * A decoded path as an href: every byte of its UTF-8 but the unreserved characters and `/` is
 * percent-encoded (RFC 3986 §2), so a name a client chose cannot break the path.
 */
export const encodeHref = (path: string): string => {
  let out = "";
  for (const b of encoder.encode(path)) {
    const c = String.fromCodePoint(b);
    out += KEPT.has(c)
      ? c
      : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
};

const REASONS = {
  200: "OK",
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  412: "Precondition Failed",
  424: "Failed Dependency",
  500: "Internal Server Error",
  507: "Insufficient Storage",
} as const;

export type DavStatus = keyof typeof REASONS;

/** One property of a resource: its element (empty for a name or a 404), its status, and the condition it failed. */
export interface PropResult {
  readonly prop: XmlElement;
  readonly status: DavStatus;
  readonly error?: Name;
}

/**
 * One `DAV:response`. `href` is the decoded path; the writer encodes it. A resource's properties
 * go in `props`, grouped by status into propstats; a resource answered as a whole (a removed
 * member in sync-collection, a missing multiget href) has a `status` instead.
 */
export type DavResponse =
  | { readonly href: string; readonly props: readonly PropResult[] }
  | {
      readonly href: string;
      readonly status: DavStatus;
      readonly error?: Name;
    };

const dav = (name: string, children: readonly XmlNode[] = []): XmlElement =>
  element({ name, ns: NS.dav }, children);

const statusOf = (status: DavStatus): XmlElement =>
  dav("status", [`HTTP/1.1 ${status} ${REASONS[status]}`]);

const errorOf = (conditions: readonly Name[]): XmlElement =>
  dav(
    "error",
    conditions.map((c) => element(c))
  );

interface Group {
  readonly status: DavStatus;
  readonly props: XmlElement[];
  readonly errors: Map<string, Name>;
}

const propstats = (props: readonly PropResult[]): XmlElement[] => {
  const groups = new Map<DavStatus, Group>();
  for (const p of props) {
    let group = groups.get(p.status);
    if (!group) {
      group = { errors: new Map(), props: [], status: p.status };
      groups.set(p.status, group);
    }
    group.props.push(p.prop);
    if (p.error) {
      group.errors.set(`{${p.error.ns}}${p.error.name}`, p.error);
    }
  }
  if (groups.size === 0) {
    return [dav("propstat", [dav("prop"), statusOf(200)])];
  }
  return [...groups.values()].map((g) =>
    dav("propstat", [
      dav("prop", g.props),
      statusOf(g.status),
      ...(g.errors.size > 0 ? [errorOf([...g.errors.values()])] : []),
    ])
  );
};

/** One `DAV:response` element, as a multistatus holds it or an expand-property value nests it. */
export const responseElement = (r: DavResponse): XmlElement => {
  const href = dav("href", [encodeHref(r.href)]);
  if ("props" in r) {
    return dav("response", [href, ...propstats(r.props)]);
  }
  return dav("response", [
    href,
    statusOf(r.status),
    ...(r.error ? [errorOf([r.error])] : []),
  ]);
};

/** A `DAV:multistatus` body; `syncToken` is sync-collection's new token (RFC 6578 §6.4). */
export const writeMultistatus = (
  responses: readonly DavResponse[],
  syncToken?: string
): string =>
  writeXml(
    dav("multistatus", [
      ...responses.map(responseElement),
      ...(syncToken === undefined ? [] : [dav("sync-token", [syncToken])]),
    ])
  );

/**
 * The collection's own response when sync-collection stops at its limit (RFC 6578 §3.6): 507 with
 * `DAV:number-of-matches-within-limits`. The token sent with it continues from the last change sent.
 */
export const truncatedResponse = (collectionHref: string): DavResponse => ({
  error: { name: "number-of-matches-within-limits", ns: NS.dav },
  href: collectionHref,
  status: 507,
});

/** The body of a 403 or 409 naming the precondition or postcondition that failed (RFC 4918 §16). */
export const writeDavError = (condition: Name): string =>
  writeXml(errorOf([condition]));
