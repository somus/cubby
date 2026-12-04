// The XML namespaces DAV bodies use, and the expanded name every element and property goes by.

export const NS = {
  /** Apple's calendar extensions: calendar-color and calendar-order. */
  apple: "http://apple.com/ns/ical/",
  /** RFC 4791. */
  caldav: "urn:ietf:params:xml:ns:caldav",
  /** RFC 6352. */
  carddav: "urn:ietf:params:xml:ns:carddav",
  /** Calendar Server's extensions: getctag, me-card and the proxy sets. */
  cs: "http://calendarserver.org/ns/",
  /** RFC 4918, 3744, 5397 and 6578. */
  dav: "DAV:",
  /** Bound to the `xml` prefix by the Namespaces in XML recommendation, never declared. */
  xml: "http://www.w3.org/XML/1998/namespace",
} as const;

/** An expanded name: the namespace URI ("" for none) and the local name. */
export interface Name {
  readonly ns: string;
  readonly name: string;
}

/** The Clark notation of a name, `{ns}name`: one string key per expanded name. */
export const clark = (n: Name): string => `{${n.ns}}${n.name}`;
