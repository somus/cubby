// A POST to the scheduling Outbox (RFC 6638 §5, ADR 0063): a VFREEBUSY REQUEST read, and the
// schedule-response that answers each ATTENDEE with the busy time Principal/getAvailability would
// give the caller. Pure: the edge's `FreeBusyLookup` decides who is answered.
import { mailtoAddress, parseICalendar, parseUtc } from "@cubby/calendar";
import type { ICalComponent, ICalProperty } from "@cubby/calendar";
import { element, NS, writeXml } from "@cubby/dav";
import type { XmlElement } from "@cubby/dav";
import { MAX_AVAILABILITY_DAYS } from "@cubby/jmap";
import type { BusyPeriod } from "@cubby/store";

import { writeFreeBusyReply } from "./caldav";

/** The most ATTENDEEs one request asks about: `maxParticipantsPerEvent`, an invitation's own cap. */
const MAX_FREEBUSY_RECIPIENTS = 100;
const DAY_MS = 86_400_000;

/** What one address's free/busy came to, for the caller. */
export type RecipientBusy =
  | readonly BusyPeriod[]
  | "unknown"
  | "forbidden"
  | "rateLimit"
  | "tooLarge"
  | "serverUnavailable";

/**
 * The edge's answer for one address, lowercased; `own` is the caller's calendar user addresses, and
 * `maskUid` the event left out of their own busy time.
 */
export type FreeBusyLookup = (
  address: string,
  window: { utcStart: number; utcEnd: number; maskUid: string | null },
  own: readonly string[]
) => Promise<RecipientBusy>;

/** A VFREEBUSY REQUEST as it is answered. */
export interface FreeBusyRequest {
  uid: string | null;
  /** `X-CALENDARSERVER-MASK-UID`: the uid of the event the organizer is editing, or null. */
  maskUid: string | null;
  organizer: ICalProperty;
  attendees: ICalProperty[];
  utcStart: number;
  utcEnd: number;
}

/** Why a request is refused: a malformed message, or a window past the cap. */
export type FreeBusyProblem = { invalid: string } | { tooLarge: true };

const prop = (component: ICalComponent, name: string) =>
  component.properties.find((p) => p.name === name);

/** A UTC DATE-TIME (`20261210T100000Z`) as epoch ms, or null. */
const utcOf = (value: string | undefined): number | null =>
  parseUtc(
    (value ?? "").replace(
      /^(?<y>\d{4})(?<mo>\d{2})(?<d>\d{2})T(?<h>\d{2})(?<mi>\d{2})(?<s>\d{2})Z$/u,
      "$<y>-$<mo>-$<d>T$<h>:$<mi>:$<s>Z"
    )
  );

/** The one VFREEBUSY of a METHOD:REQUEST VCALENDAR, or why there is none. */
const vfreebusyOf = (text: string): ICalComponent | string => {
  const [calendar, ...more] = parseICalendar(text) ?? [];
  if (calendar?.name !== "VCALENDAR" || more.length > 0) {
    return "the body is one VCALENDAR";
  }
  if (prop(calendar, "METHOD")?.value.toUpperCase() !== "REQUEST") {
    return "METHOD is REQUEST";
  }
  const [vfreebusy, ...others] = calendar.components.filter(
    (c) => c.name !== "VTIMEZONE"
  );
  return vfreebusy?.name === "VFREEBUSY" && others.length === 0
    ? vfreebusy
    : "the VCALENDAR holds one VFREEBUSY";
};

/**
 * The request of an Outbox POST's iCalendar (RFC 5546 §3.3.2): one VFREEBUSY with ORGANIZER, at
 * least one ATTENDEE and at most `MAX_FREEBUSY_RECIPIENTS`, and a UTC DTSTART before DTEND at
 * most `maxAvailabilityDuration` apart.
 */
export const readFreeBusyRequest = (
  text: string
): FreeBusyRequest | FreeBusyProblem => {
  const vfreebusy = vfreebusyOf(text);
  if (typeof vfreebusy === "string") {
    return { invalid: vfreebusy };
  }
  const organizer = prop(vfreebusy, "ORGANIZER");
  const attendees = vfreebusy.properties.filter((p) => p.name === "ATTENDEE");
  const utcStart = utcOf(prop(vfreebusy, "DTSTART")?.value);
  const utcEnd = utcOf(prop(vfreebusy, "DTEND")?.value);
  if (
    !organizer ||
    attendees.length === 0 ||
    utcStart === null ||
    utcEnd === null ||
    utcEnd <= utcStart
  ) {
    return {
      invalid:
        "a VFREEBUSY names its ORGANIZER, ATTENDEEs and a UTC DTSTART before DTEND",
    };
  }
  if (attendees.length > MAX_FREEBUSY_RECIPIENTS) {
    return { invalid: `at most ${MAX_FREEBUSY_RECIPIENTS} ATTENDEEs` };
  }
  if (utcEnd - utcStart > MAX_AVAILABILITY_DAYS * DAY_MS) {
    return { tooLarge: true };
  }
  return {
    attendees,
    maskUid: prop(vfreebusy, "X-CALENDARSERVER-MASK-UID")?.value ?? null,
    organizer,
    uid: prop(vfreebusy, "UID")?.value ?? null,
    utcEnd,
    utcStart,
  };
};

/** RFC 5546 §3.6's REQUEST-STATUS of each refusal. */
const STATUS: Record<Exclude<RecipientBusy, readonly BusyPeriod[]>, string> = {
  forbidden: "3.8;No authority",
  rateLimit: "5.1;Service unavailable",
  serverUnavailable: "5.1;Service unavailable",
  tooLarge: "5.1;Service unavailable",
  unknown: "3.7;Invalid calendar user",
};

const caldav = (name: string, children: XmlElement["children"] = []) =>
  element({ name, ns: NS.caldav }, children);

/** One ATTENDEE's CALDAV:response: its status, and its VFREEBUSY REPLY when answered. */
const responseOf = (
  request: FreeBusyRequest,
  attendee: ICalProperty,
  busy: RecipientBusy,
  now: number
): XmlElement =>
  caldav("response", [
    caldav("recipient", [
      element({ name: "href", ns: NS.dav }, [attendee.value]),
    ]),
    ...(typeof busy === "string"
      ? [caldav("request-status", [STATUS[busy]])]
      : [
          caldav("request-status", ["2.0;Success"]),
          caldav("calendar-data", [
            writeFreeBusyReply(request, attendee, busy, now),
          ]),
        ]),
  ]);

/**
 * The schedule-response of a request (RFC 6638 §10.1): one response for each distinct ATTENDEE,
 * in order, each asked through `lookup` at once; one that is no `mailto:` is unknown.
 */
export const answerFreeBusy = async (
  request: FreeBusyRequest,
  own: readonly string[],
  lookup: FreeBusyLookup,
  now: number
): Promise<string> => {
  const attendees = request.attendees.filter(
    (a, i, all) =>
      all.findIndex((b) => b.value.toLowerCase() === a.value.toLowerCase()) ===
      i
  );
  const window = {
    maskUid: request.maskUid,
    utcEnd: request.utcEnd,
    utcStart: request.utcStart,
  };
  const answers = await Promise.all(
    attendees.map((attendee) => {
      const address = mailtoAddress(attendee.value);
      return address === null
        ? Promise.resolve<RecipientBusy>("unknown")
        : lookup(address, window, own);
    })
  );
  return writeXml(
    caldav(
      "schedule-response",
      attendees.map((attendee, i) =>
        responseOf(request, attendee, answers[i] ?? "unknown", now)
      )
    )
  );
};
