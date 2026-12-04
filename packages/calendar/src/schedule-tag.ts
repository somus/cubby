/* oxlint-disable no-bitwise, unicorn/prefer-code-point -- the tag's digest mixes UTF-16 code units in 32-bit lanes */
// What RFC 6638 asks of a scheduling object resource (an event with participants) beyond its
// iCalendar: its Schedule-Tag (§3.2.10), derived on read from the stored events without the
// participants' replies, so a received REPLY moves the ETag and not the tag (ADR 0063); and the
// replies a PUT keeps from the stored event: `scheduleStatus` always, which the server sets, and
// every reply of another participant after a matching If-Schedule-Tag-Match.
import { LIMITS, occurrenceEvent, occurrencesAmong } from "./expand";
import { REPLY_FIELDS, withoutReplies, withoutReply } from "./itip";
import type { JSCalendarEvent } from "./jscalendar";
import { canonical, isObject } from "./json-checks";
import { Meter } from "./rrule";

type Participant = Record<string, unknown>;

/** Whether an event is a scheduling object resource's: it has participants. */
export const hasParticipants = (event: JSCalendarEvent | null): boolean =>
  event !== null &&
  isObject(event.participants) &&
  Object.keys(event.participants).length > 0;

/** An override's patch without the replies, whether it holds participants whole or by pointer. */
const patchWithoutReplies = (patch: unknown): unknown =>
  isObject(patch)
    ? Object.fromEntries(
        Object.entries(patch).flatMap(
          ([pointer, value]): [string, unknown][] => {
            const [head, , field] = pointer.split("/");
            if (head !== "participants") {
              return [[pointer, value]];
            }
            if (field !== undefined) {
              return REPLY_FIELDS.has(field) ? [] : [[pointer, value]];
            }
            return [
              [
                pointer,
                pointer === head ? withoutReplies(value) : withoutReply(value),
              ],
            ];
          }
        )
      )
    : patch;

/**
 * The event as its Schedule-Tag sees it: every participant's reply left out, and an override that
 * held nothing else (a received REPLY to one instance makes one) with it.
 */
const tagForm = (event: JSCalendarEvent): JSCalendarEvent => {
  const overrides = isObject(event.recurrenceOverrides)
    ? Object.entries(event.recurrenceOverrides)
        .map(([key, patch]) => [key, patchWithoutReplies(patch)] as const)
        .filter(
          ([, patch]) => !isObject(patch) || Object.keys(patch).length > 0
        )
    : [];
  const { recurrenceOverrides: _, ...rest } = event;
  return {
    ...rest,
    participants: withoutReplies(event.participants),
    ...(overrides.length > 0
      ? { recurrenceOverrides: Object.fromEntries(overrides) }
      : {}),
  };
};

/** A 64-bit digest of a text (cyrb53's mixing in two 32-bit lanes): a tag, not a secret. */
const digest = (text: string): string => {
  let h1 = 0xde_ad_be_ef;
  let h2 = 0x41_c6_ce_57;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ unit, 2_654_435_761);
    h2 = Math.imul(h2 ^ unit, 1_597_334_677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2_246_822_507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3_266_489_909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2_246_822_507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3_266_489_909);
  return [h2, h1].map((h) => (h >>> 0).toString(16).padStart(8, "0")).join("");
};

/**
 * The Schedule-Tag of a resource's stored events, quoted as an opaque-tag (RFC 6638 §8.3); null
 * when none has participants, which is no scheduling object resource.
 */
export const scheduleTagOf = (
  events: readonly JSCalendarEvent[]
): string | null =>
  events.some(hasParticipants)
    ? `"${digest(canonical(events.map(tagForm)))}"`
    : null;

/** A participant with each of `fields` as `stored` has it, or without it where `stored` has none. */
const withFields = (
  participant: Participant,
  stored: unknown,
  fields: ReadonlySet<string>
): Participant => {
  const out = { ...participant };
  for (const field of fields) {
    if (isObject(stored) && stored[field] !== undefined) {
      out[field] = stored[field];
    } else {
      Reflect.deleteProperty(out, field);
    }
  }
  return out;
};

/** The fields a PUT keeps of one participant's stored reply. */
export type KeptReplies = (participant: Participant) => ReadonlySet<string>;

const participantsWith = (
  map: unknown,
  stored: unknown,
  kept: KeptReplies
): unknown =>
  isObject(map)
    ? Object.fromEntries(
        Object.entries(map).map(([id, p]) => [
          id,
          isObject(p)
            ? withFields(p, isObject(stored) ? stored[id] : undefined, kept(p))
            : p,
        ])
      )
    : map;

/** Pointers setting each reply field `kept` names that a participant of `was` holds and `now`'s lacks. */
const replyPointers = (
  was: JSCalendarEvent,
  now: JSCalendarEvent,
  kept: KeptReplies
): Record<string, unknown> => {
  const stored = isObject(was.participants) ? was.participants : {};
  const current = isObject(now.participants) ? now.participants : {};
  const pointers: Record<string, unknown> = {};
  for (const [id, p] of Object.entries(stored)) {
    const into = current[id];
    if (!(isObject(p) && isObject(into))) {
      continue;
    }
    for (const field of kept(into)) {
      if (
        p[field] !== undefined &&
        canonical(p[field]) !== canonical(into[field])
      ) {
        pointers[`participants/${id}/${field}`] = p[field];
      }
    }
  }
  return pointers;
};

/** The instances whose stored override holds participants, whole or by pointer, and is not excluded. */
const overriddenParticipants = (stored: JSCalendarEvent): string[] =>
  Object.entries(
    isObject(stored.recurrenceOverrides) ? stored.recurrenceOverrides : {}
  )
    .filter(
      ([, patch]) =>
        isObject(patch) &&
        patch.excluded !== true &&
        Object.keys(patch).some((pointer) => pointer.startsWith("participants"))
    )
    .map(([key]) => key);

/**
 * `out` with the replies each instance of `stored` holds by override, as a received REPLY to one
 * instance is kept (ADR 0032), set again by pointer where `out` is still that instance and lacks
 * them; an override of `out` holding its participants whole is `participantsWith`'s.
 */
const withInstanceReplies = (
  stored: JSCalendarEvent,
  out: JSCalendarEvent,
  kept: KeptReplies
): JSCalendarEvent => {
  const overrides = isObject(out.recurrenceOverrides)
    ? { ...out.recurrenceOverrides }
    : {};
  let changed = false;
  for (const key of occurrencesAmong(
    out,
    overriddenParticipants(stored),
    new Meter(LIMITS.candidatesPerEvent)
  )) {
    const patch = isObject(overrides[key]) ? overrides[key] : {};
    const was = occurrenceEvent(stored, key);
    const now = occurrenceEvent(out, key);
    const pointers =
      was && now && !isObject(patch.participants)
        ? replyPointers(was, now, kept)
        : {};
    if (Object.keys(pointers).length > 0) {
      overrides[key] = { ...patch, ...pointers };
      changed = true;
    }
  }
  return changed ? { ...out, recurrenceOverrides: overrides } : out;
};

/**
 * `incoming` with the reply fields `kept` names of each participant taken from the stored event's
 * participant of the same id, or dropped where it has none (a create has none). An override's
 * `participants`, held whole as a client's RECURRENCE-ID VEVENT reads, is compared with the stored
 * instance's; a stored instance's replies held by pointer are kept by pointer (`withInstanceReplies`).
 */
export const withStoredReplies = (
  stored: JSCalendarEvent | null,
  incoming: JSCalendarEvent,
  kept: KeptReplies
): JSCalendarEvent => {
  const out = { ...incoming };
  if (isObject(incoming.participants)) {
    out.participants = participantsWith(
      incoming.participants,
      stored?.participants,
      kept
    );
  }
  if (isObject(incoming.recurrenceOverrides)) {
    out.recurrenceOverrides = Object.fromEntries(
      Object.entries(incoming.recurrenceOverrides).map(([key, patch]) => [
        key,
        isObject(patch) && isObject(patch.participants)
          ? {
              ...patch,
              participants: participantsWith(
                patch.participants,
                stored === null
                  ? undefined
                  : occurrenceEvent(stored, key)?.participants,
                kept
              ),
            }
          : patch,
      ])
    );
  }
  return stored === null ? out : withInstanceReplies(stored, out, kept);
};

/** `event` with `scheduleStatus` set on each participant at one of `addresses`, lowercased. */
export const withScheduleStatus = (
  event: JSCalendarEvent,
  addresses: ReadonlySet<string>,
  status: readonly string[]
): JSCalendarEvent =>
  isObject(event.participants)
    ? {
        ...event,
        participants: Object.fromEntries(
          Object.entries(event.participants).map(([id, p]) => [
            id,
            isObject(p) &&
            addresses.has(String(p.calendarAddress).toLowerCase())
              ? { ...p, scheduleStatus: [...status] }
              : p,
          ])
        ),
      }
    : event;
