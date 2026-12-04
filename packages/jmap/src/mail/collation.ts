// The collations string sorts use (RFC 8620 §5.5, RFC 4790): i;unicode-casemap (RFC 5051), the
// default, and i;ascii-casemap. Both compare their keys as UTF-8 octets (i;octet).
import { unicodeCasemap } from "@cubby/store";
import { z } from "zod";

const ASCII_CASEMAP = "i;ascii-casemap";

/** The collations the server implements and advertises (docs/jmap-conformance.md item Q2). */
export const COLLATIONS: ReadonlySet<string> = new Set([
  ASCII_CASEMAP,
  "i;unicode-casemap",
]);

/**
 * A Comparator's `collation` argument. RFC 8620 §5.5 types it as an optional String, so a null is
 * strictly outside its type signature (§3.5); it is read as omitted, the server default, because
 * deployed clients send it (meli 0.8.13 sends `"collation": null` in every sort).
 */
export const CollationArg = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined)
  .optional();

/** A /query Comparator (RFC 8620 §5.5) for types sorted by property alone (not Email's keyword). */
export const Comparator = z.strictObject({
  collation: CollationArg,
  isAscending: z.boolean().optional(),
  property: z.string(),
});

/** True when a comparator names i;ascii-casemap; any other supported value is i;unicode-casemap. */
export const isAsciiCasemap = (collation: string | undefined): boolean =>
  collation === ASCII_CASEMAP;

/** i;ascii-casemap (RFC 4790 §9.2): a to z become A to Z; every other character is kept. */
const asciiCasemap = (text: string): string =>
  text.replaceAll(/[a-z]+/gu, (run) => run.toUpperCase());

/** UTF-8 octet order, which is code point order (not UTF-16 code unit order). */
const compareOctets = (a: string, b: string): number => {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const x = left.next();
    const y = right.next();
    if (x.done || y.done) {
      return Number(!x.done) - Number(!y.done);
    }
    const difference =
      (x.value.codePointAt(0) ?? 0) - (y.value.codePointAt(0) ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
};

/** Compares two strings under a supported collation; i;unicode-casemap when none is given. */
export const compareCollated = (
  collation: string | undefined,
  a: string,
  b: string
): number => {
  const key = isAsciiCasemap(collation) ? asciiCasemap : unicodeCasemap;
  return compareOctets(key(a), key(b));
};
