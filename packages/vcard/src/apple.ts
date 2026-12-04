// Apple's vCard 3.0 dialect, as Contacts on macOS and iOS writes it: a property's custom label is an
// `X-ABLabel` in the same group (`item1.EMAIL` and `item1.X-ABLabel`), its own labels are written
// `_$!<Name>!$_`, and a group card is `X-ADDRESSBOOKSERVER-KIND:group` with a member line per card.
// SabreDAV's VCardConverter (sabre/vobject) maps the same properties between 3.0 and 4.0.

export const AB_LABEL = "X-ABLABEL";
/** X-ABLabel as Apple spells it when it writes one; names are read in upper case. */
export const AB_LABEL_SPELLED = "X-ABLabel";
export const AB_ADR = "X-ABADR";
export const AB_DATE = "X-ABDATE";
export const AB_RELATED = "X-ABRELATEDNAMES";
export const AB_KIND = "X-ADDRESSBOOKSERVER-KIND";
export const AB_MEMBER = "X-ADDRESSBOOKSERVER-MEMBER";
/** `X-ABShowAs:COMPANY` marks an organization's card, JSContact's `kind: "org"`. */
export const AB_SHOW_AS = "X-ABSHOWAS";

/** Apple's own labels (the Contacts framework's CNLabel constants), read as their plain names. */
const OWN_LABELS = new Set([
  "Anniversary",
  "Assistant",
  "Brother",
  "Child",
  "Father",
  "Friend",
  "Home",
  "HomeFAX",
  "HomePage",
  "Main",
  "Manager",
  "Mobile",
  "Mother",
  "Other",
  "OtherFAX",
  "Pager",
  "Parent",
  "Partner",
  "School",
  "Sister",
  "Spouse",
  "Work",
  "WorkFAX",
]);

const OWN = /^_\$!<(?<name>[^>]*)>!\$_$/u;

/** An X-ABLabel value as a JSContact label: one of Apple's own by its plain name, any other as it is. */
export const labelOf = (value: string): string => {
  const name = OWN.exec(value)?.groups?.name;
  return name !== undefined && OWN_LABELS.has(name) ? name : value;
};

/** A JSContact label as an X-ABLabel value. */
export const abLabel = (label: string): string =>
  OWN_LABELS.has(label) ? `_$!<${label}>!$_` : label;

/** The X-ABDATE label that is a wedding anniversary; any other date keeps its label in vCardProps. */
export const ANNIVERSARY_LABEL = "_$!<Anniversary>!$_";

/** X-ABRELATEDNAMES labels that are a JSContact relation (RFC 9553 §2.1.8), one to one. */
export const RELATIONS = new Map([
  ["_$!<Child>!$_", "child"],
  ["_$!<Friend>!$_", "friend"],
  ["_$!<Parent>!$_", "parent"],
  ["_$!<Spouse>!$_", "spouse"],
]);
