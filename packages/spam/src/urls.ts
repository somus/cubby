// Links of a message: the ones the mime parser extracted from its HTML, plus bare URLs in its
// text. The scorer runs synchronously in the Account DO; no regular expression here may
// backtrack over the whole input.
import type { MailLink } from "@cubby/model";
import { parse } from "tldts";

import { asciiDomain, registrableDomain } from "./domains";

/** One link found in a body. */
export interface Link {
  /** The URL as written. */
  href: string;
  /** Lowercase ASCII host; an IP literal without brackets. */
  host: string;
  /** Registrable domain of the host; null for IPs and unregistrable names. */
  domain: string | null;
  /** True when the host is an IP address, including numeric forms such as 0x7f000001. */
  isIp: boolean;
  /** Visible anchor text for an HTML link; null for bare URLs in text. */
  text: string | null;
}

/** Text beyond this many characters is not scanned. */
const MAX_SCAN_CHARS = 256 * 1024;
/** Only this much of a link's text is read for the domain it claims. */
const MAX_ANCHOR_TEXT_CHARS = 2048;
/** At most this many links are returned per message. */
const MAX_LINKS = 1000;

// One match is at most 2 KB, so resuming after a cut stays linear.
const TEXT_URL =
  /(?<![@a-z0-9.])(?:https?:\/\/(?:\[[0-9a-f:.]+\])?|www\.)[^\s<>"'`()[\]{}]{0,2048}/giu;
const DOMAIN_SHAPE = /^(?:[\p{L}\p{N}\p{M}-]+\.)+[\p{L}\p{N}\p{M}-]{2,}$/u;
const CLAIM_HOST_END = /[/?#:]/u;
const TRAILING_PUNCTUATION = /[.,;:!?*_。…、）」]+$/u;
const URL_PREFIX = /^(?:https?:\/\/)?/iu;
const HOST_END = /[/?#]/u;
// CJK sentence punctuation ends a URL anywhere, path included.
const CJK_STOP = /[。、，；：！？（）「」『』【】…]/u;
const PUNCTUATION = /\p{P}/u;
const LETTER = /\p{L}/u;
const SCRIPTS: readonly (readonly [string, RegExp])[] = [
  ["latin", /\p{Script=Latin}/u],
  ["cyrillic", /\p{Script=Cyrillic}/u],
  ["greek", /\p{Script=Greek}/u],
  ["han", /\p{Script=Han}/u],
  ["kana", /[\p{Script=Hiragana}\p{Script=Katakana}]/u],
  ["hangul", /\p{Script=Hangul}/u],
  ["thai", /\p{Script=Thai}/u],
  ["arabic", /\p{Script=Arabic}/u],
  ["hebrew", /\p{Script=Hebrew}/u],
  ["devanagari", /\p{Script=Devanagari}/u],
];

/** A letter's script among the common ones; "other" for the rest; null for non-letters. */
const scriptOf = (char: string): string | null => {
  if (!LETTER.test(char)) {
    return null;
  }
  return SCRIPTS.find(([, pattern]) => pattern.test(char))?.[0] ?? "other";
};

/**
 * Where a host written in running text ends: at non-ASCII punctuation, or where the
 * script changes right after a complete registrable domain, as in "example.com点击".
 * A script change inside a name (a mixed-script look-alike) does not end it.
 */
const hostLength = (host: string): number => {
  let previous: string | null = null;
  let index = 0;
  for (const char of host) {
    if ((char.codePointAt(0) ?? 0) > 0x7f && PUNCTUATION.test(char)) {
      return index;
    }
    const script = scriptOf(char);
    if (script !== null) {
      if (
        previous !== null &&
        script !== previous &&
        registrableDomain(host.slice(0, index)) !== null
      ) {
        return index;
      }
      previous = script;
    }
    index += char.length;
  }
  return index;
};

/**
 * A URL found in running text, cut at CJK punctuation and where its host ends, with
 * trailing punctuation dropped. Returns the URL and how much of `found` it used.
 */
const trimTextUrl = (found: string): { url: string; used: number } => {
  const stop = found.search(CJK_STOP);
  const raw = stop === -1 ? found : found.slice(0, stop);
  const prefix = URL_PREFIX.exec(raw)?.[0] ?? "";
  const rest = raw.slice(prefix.length);
  const hostEnd = rest.search(HOST_END);
  const host = hostEnd === -1 ? rest : rest.slice(0, hostEnd);
  const kept = hostLength(host);
  const cut = kept < host.length ? `${prefix}${host.slice(0, kept)}` : raw;
  return {
    url: cut.replace(TRAILING_PUNCTUATION, ""),
    used: Math.max(cut.length, 1),
  };
};
const NUMERIC_HOST = /^(?:0x[0-9a-f]+|[0-9]+|[0-9.]+)$/iu;
const SCHEME = /^(?:https?:)?\/\//iu;
/** Host and registrable domain of an absolute http(s) or protocol-relative URL. */
const linkOf = (raw: string, text: string | null): Link | null => {
  const href = raw.trim().replace(TRAILING_PUNCTUATION, "");
  const withScheme = /^www\./iu.test(href) ? `http://${href}` : href;
  if (!SCHEME.test(withScheme)) {
    return null;
  }
  const parsed = parse(withScheme.replace(/^\/\//u, "http://"));
  if (parsed.hostname === null || parsed.hostname === "") {
    return null;
  }
  const isIp = parsed.isIp === true || NUMERIC_HOST.test(parsed.hostname);
  const host = isIp ? parsed.hostname : asciiDomain(parsed.hostname);
  return {
    domain: isIp ? null : registrableDomain(host),
    host,
    href,
    isIp,
    text,
  };
};

/** Bare URLs (`http(s)://` or `www.`) in plain text. */
export const extractTextLinks = (text: string): Link[] => {
  const input = text.slice(0, MAX_SCAN_CHARS);
  const pattern = new RegExp(TEXT_URL.source, TEXT_URL.flags);
  const links: Link[] = [];
  let match = pattern.exec(input);
  while (match !== null && links.length < MAX_LINKS) {
    const { url, used } = trimTextUrl(match[0]);
    const link = linkOf(url, null);
    if (link !== null) {
      links.push(link);
    }
    // Resume where the URL was cut, so text after a cut is scanned too.
    pattern.lastIndex = match.index + used;
    match = pattern.exec(input);
  }
  return links;
};

/** Links the mime parser extracted into the delivery record, with hosts resolved. */
const fromMailLinks = (links: readonly MailLink[]): Link[] =>
  links
    .slice(0, MAX_LINKS)
    .map((link) => linkOf(link.href, link.text))
    .filter((link): link is Link => link !== null);

/** All links of a message: the record's extracted links, plus bare URLs in the text body. */
export const extractLinks = (body: {
  text: string;
  links: readonly MailLink[];
}): Link[] => {
  const primary = fromMailLinks(body.links);
  const seen = new Set(primary.map((link) => link.href));
  const fromText = extractTextLinks(body.text).filter(
    (link) => !seen.has(link.href)
  );
  return [...primary, ...fromText].slice(0, MAX_LINKS);
};

/** The host a single word of link text names, by the rules of `textDomain`. */
const claimedHost = (word: string, wholeText: boolean): string | null => {
  const scheme = /^https?:\/\//u.exec(word);
  if (scheme !== null) {
    return word.slice(scheme[0].length);
  }
  if (word.startsWith("www.") || word.includes("/") || wholeText) {
    return word;
  }
  return null;
};

/**
 * The registrable domain that visible link text claims, such as `paypal.com` in
 * "https://www.paypal.com/login". A word claims a domain only when it carries a
 * scheme, a `www.` prefix or a slash, or is the whole trimmed text; so "Visit
 * example.com today" claims nothing, while "example.com" alone does.
 */
export const textDomain = (text: string): string | null => {
  const trimmed = text.trim().toLowerCase().slice(0, MAX_ANCHOR_TEXT_CHARS);
  const words = trimmed.split(/\s+/u);
  for (const raw of words) {
    const word = raw.replace(TRAILING_PUNCTUATION, "");
    const claimed = claimedHost(word, words.length === 1);
    if (claimed === null) {
      continue;
    }
    const end = claimed.search(CLAIM_HOST_END);
    const host = end === -1 ? claimed : claimed.slice(0, end);
    const domain = DOMAIN_SHAPE.test(host) ? registrableDomain(host) : null;
    if (domain !== null) {
      return domain;
    }
  }
  return null;
};

/** Distinct registrable domains (or IP hosts, or unregistrable hosts) of a set of links. */
export const distinctLinkDomains = (links: readonly Link[]): string[] => [
  ...new Set(links.map((link) => link.domain ?? link.host)),
];
