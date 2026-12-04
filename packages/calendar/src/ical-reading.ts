/* oxlint-disable max-classes-per-file -- the refusal a reading throws lives beside the reading */
// One iCalendar component as `ical-map.ts` reads it: which of its properties map, the parameters
// of each beyond those the mapping reads (`convertedProperties`), and what is left for the
// `iCalendar` passthrough (draft-ietf-calext-jscalendar-icalendar §5.1).
import { unescapeText } from "./ical";
import type { ICalComponent, ICalProperty } from "./ical";
import { jcalParams, jcalProperty } from "./jcal";
import type { JCalComponent, JCalProperty } from "./jcal";

/**
 * Why a stream is not one Cubby maps: not iCalendar (`syntax`), a time zone it cannot tell, an
 * inline attachment (ADR 0061), a result that is no valid event (`event`); and, for a CalDAV
 * resource (RFC 4791 §4.1), a METHOD, more than one UID, or a component other than VEVENT.
 */
export type CalendarDataProblem =
  | "syntax"
  | "timeZone"
  | "attachment"
  | "event"
  | "method"
  | "uid"
  | "component";

export class NotParsableError extends Error {
  readonly problem: CalendarDataProblem;

  constructor(problem: CalendarDataProblem, reason: string) {
    super(reason);
    this.name = "NotParsableError";
    this.problem = problem;
  }
}

/** How a stream is read. */
export interface ReadOptions {
  /** Keep what does not map in `iCalendar`. */
  passthrough: boolean;
  /** Refuse an inline BINARY ATTACH (`attachment`) rather than drop it. */
  refuseBinary: boolean;
  /** Apply JSPROP lines; the CalDAV writer reads its own lines back without them. */
  jsprops: boolean;
}

/**
 * One component being read: the properties the mapping took, and the parameters of each beyond
 * those it reads, by the JSCalendar path the property maps to (`convertedProperties`).
 */
export class Reading {
  readonly component: ICalComponent;
  readonly converted: Record<string, unknown> = {};
  private readonly options: ReadOptions;
  private readonly used = new Set<ICalProperty>();

  constructor(component: ICalComponent, options: ReadOptions) {
    this.component = component;
    this.options = options;
  }

  /** The first property of a name not yet taken. */
  peek(name: string): ICalProperty | undefined {
    return this.component.properties.find(
      (property) => property.name === name && !this.used.has(property)
    );
  }

  /** Every property of a name not yet taken. */
  peekAll(name: string): ICalProperty[] {
    return this.component.properties.filter(
      (property) => property.name === name && !this.used.has(property)
    );
  }

  /** Takes a property as mapped; its parameters beyond VALUE and `known` are kept for `path`. */
  take(
    property: ICalProperty,
    path?: string,
    known: readonly string[] = []
  ): ICalProperty {
    this.used.add(property);
    const extra = Object.fromEntries(
      Object.entries(property.params).filter(
        ([name]) => name !== "VALUE" && !known.includes(name)
      )
    );
    if (
      path !== undefined &&
      this.options.passthrough &&
      Object.keys(extra).length > 0
    ) {
      this.converted[path] = {
        "@type": "ICalProperty",
        name: property.name.toLowerCase(),
        parameters: jcalParams(extra),
      };
    }
    return property;
  }

  /** Takes the first property of a name, if any. */
  takeFirst(
    name: string,
    path?: string,
    known?: readonly string[]
  ): ICalProperty | undefined {
    const property = this.peek(name);
    return property && this.take(property, path, known);
  }

  /** The text of the first property of a name, taken. */
  text(name: string, path?: string): string | undefined {
    const property = this.takeFirst(name, path);
    return property === undefined ? undefined : unescapeText(property.value);
  }

  /** The properties nothing took, in jCal form; an inline attachment is dropped or refused. */
  rest(): JCalProperty[] {
    return this.component.properties
      .filter((property) => !this.used.has(property))
      .filter((property) => !this.binary(property))
      .map(jcalProperty);
  }

  /** Whether a property is an inline BINARY ATTACH, which Cubby does not keep (ADR 0061). */
  binary(property: ICalProperty): boolean {
    const inline =
      property.name === "ATTACH" &&
      (property.params.VALUE?.[0]?.toUpperCase() === "BINARY" ||
        property.params.ENCODING?.[0]?.toUpperCase() === "BASE64");
    if (inline && this.options.refuseBinary) {
      throw new NotParsableError(
        "attachment",
        "an inline BINARY attachment is not kept; attach by URI"
      );
    }
    return inline;
  }

  /** The `iCalendar` property of what nothing took, or undefined when there is none. */
  passthrough(
    name: string,
    components: readonly JCalComponent[]
  ): Record<string, unknown> | undefined {
    const properties = this.rest();
    if (
      !this.options.passthrough ||
      (properties.length === 0 &&
        components.length === 0 &&
        Object.keys(this.converted).length === 0)
    ) {
      return undefined;
    }
    return {
      "@type": "ICalComponent",
      name,
      ...(Object.keys(this.converted).length > 0
        ? { convertedProperties: this.converted }
        : {}),
      ...(properties.length > 0 ? { properties } : {}),
      ...(components.length > 0 ? { components } : {}),
    };
  }
}
