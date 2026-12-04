// Address lists (RFC 5322 §3.4) as JMAP reads them (RFC 8621 §4.1.2.3).

import type { MailAddress } from "@cubby/model";
import { addressParser } from "postal-mime";

import { mergeEncodedWords } from "./rfc2047";

/** RFC 8621 GroupedAddresses: a named group, or a run of ungrouped addresses (name null). */
export interface AddressGroup {
  addresses: MailAddress[];
  name: string | null;
}

const toMail = (name: string, email: string): MailAddress => ({
  email,
  name: name.trim() || null,
});

/**
 * The most characters of an address list given to postal-mime's address parser, which
 * allocates many times its input (about 36 MiB for a 256 KiB list of quoted strings). 64 Ki
 * characters hold some 3,000 plain or 1,500 named addresses.
 */
export const ADDRESS_LIST_CAP = 64 * 1024;

/** `value` cut to ADDRESS_LIST_CAP, after the last comma within it when there is one. */
const capList = (value: string): string => {
  if (value.length <= ADDRESS_LIST_CAP) {
    return value;
  }
  const comma = value.lastIndexOf(",", ADDRESS_LIST_CAP - 1);
  return value.slice(0, comma > 0 ? comma : ADDRESS_LIST_CAP);
};

const grouped = (value: string): AddressGroup[] => {
  const out: AddressGroup[] = [];
  for (const a of addressParser(mergeEncodedWords(capList(value)))) {
    if (a.group === undefined) {
      const last = out.at(-1);
      const mail = toMail(a.name, a.address);
      if (last && last.name === null) {
        last.addresses.push(mail);
      } else {
        out.push({ addresses: [mail], name: null });
      }
    } else {
      out.push({
        addresses: a.group.map((m) => toMail(m.name, m.address)),
        name: a.name.trim() || null,
      });
    }
  }
  return out;
};

/**
 * Parses an address-list header value (From, To, Cc, Bcc, Reply-To, ...). Display names
 * are RFC 2047-decoded. Flat by default (groups unwrapped); with `grouped` it returns
 * RFC 8621 GroupedAddresses, consecutive ungrouped addresses forming one group named null.
 * A value longer than ADDRESS_LIST_CAP is read up to the last comma within the cap.
 */
export function parseAddressList(value: string): MailAddress[];
export function parseAddressList(
  value: string,
  opts: { grouped: true }
): AddressGroup[];
export function parseAddressList(
  value: string,
  opts?: { grouped?: boolean }
): MailAddress[] | AddressGroup[];
export function parseAddressList(
  value: string,
  opts: { grouped?: boolean } = {}
): MailAddress[] | AddressGroup[] {
  if (opts.grouped) {
    return grouped(value);
  }
  return addressParser(mergeEncodedWords(capList(value)), { flatten: true })
    .filter((a) => a.address !== undefined)
    .map((a) => toMail(a.name, a.address ?? ""));
}
