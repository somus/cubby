// Which iTIP messages (RFC 5546) a change of an event sends, by JMAP Calendars 5.9.2: at the origin
// REQUEST to the participants on a create or an essential change and CANCEL to those taken off;
// elsewhere REPLY to the organizer for each own participant whose status changed. Pure: the store
// decides who is own and whether the event is a draft, and sends what this returns.
import { formatLocal, parseDuration, parseLocal } from "./datetime";
import { occurrenceEvent, occurrencesAmong, timesOf } from "./expand";
import { locationOf } from "./ical-write";
import type { ItipMethod, VEventInput } from "./ical-write";
import { sharedPassthrough, UNSEQUENCED } from "./jscalendar";
import type { JSCalendarEvent } from "./jscalendar";
import { canonical, isObject } from "./json-checks";
import type { Meter } from "./rrule";
import { toLocal } from "./tz";

/** One message: who sends it, to which calendar addresses, and its VEVENTs. */
export interface ItipMessage {
  method: ItipMethod;
  /** The sender's calendar address: the organizer's, or the replying participant's. */
  from: string;
  recipients: string[];
  vevents: VEventInput[];
  /** The event the message is about, for its subject and summary. */
  event: JSCalendarEvent;
}

export interface ItipChange {
  /** The event before the change; null on a create, or when it was a draft. */
  before: JSCalendarEvent | null;
  /** The event after the change; null on a destroy. */
  after: JSCalendarEvent | null;
  /** Whether the Account is the event's origin (JMAP Calendars 5 `isOrigin`). */
  isOrigin: boolean;
  /** Whether a lowercased address is one the Account receives at. */
  own: (address: string) => boolean;
  /** Spent finding which recurrence ids the rule makes. */
  meter: Meter;
  /** SCHEDULE-FORCE-SEND=REPLY (RFC 6638 §7.2): own participants reply though their status is unchanged. */
  forceReply?: boolean;
  /** SCHEDULE-FORCE-SEND=REQUEST (RFC 6638 §7.2): at the origin these attendees, by lowercased calendar address, are sent a REQUEST though nothing essential changed. */
  forceRequest?: ReadonlySet<string>;
}

/** The address of a `mailto:` URI, lowercased, or null. */
export const mailtoAddress = (uri: unknown): string | null => {
  const match =
    typeof uri === "string" ? /^mailto:(?<address>.+)$/iu.exec(uri) : null;
  return match?.groups?.address?.toLowerCase() ?? null;
};

type Participant = Record<string, unknown>;

const participantsOf = (event: JSCalendarEvent): [string, Participant][] =>
  isObject(event.participants)
    ? Object.entries(event.participants).filter(
        (entry): entry is [string, Participant] =>
          isObject(entry[1]) && typeof entry[1].calendarAddress === "string"
      )
    : [];

/** A calendar address compared without case. */
const keyOf = (participant: Participant): string =>
  String(participant.calendarAddress).toLowerCase();

const isOwnAddress = (
  own: ItipChange["own"],
  participant: Participant
): boolean => {
  const address = mailtoAddress(participant.calendarAddress);
  return address !== null && own(address);
};

/** Whether the server sends this participant's messages: `scheduleAgent` "server", the default. */
const isScheduled = (participant: Participant): boolean =>
  (participant.scheduleAgent ?? "server") === "server";

/**
 * Whom the origin tells: each participant the server schedules (`scheduleAgent` "server", the
 * default) who is not the Account's own, by lowercased calendar address.
 */
const recipientsOf = (
  event: JSCalendarEvent,
  own: ItipChange["own"]
): Map<string, string> =>
  new Map(
    participantsOf(event)
      .filter(([, p]) => isScheduled(p) && !isOwnAddress(own, p))
      .map(([, p]) => [keyOf(p), String(p.calendarAddress)])
  );

/** One override key of a series as the messages need it. */
interface Instance {
  key: string;
  excluded: boolean;
  /** The rule (or the start) makes this time: it is excluded with EXDATE, else added with RDATE. */
  generated: boolean;
  /** The override changes more than nothing: the instance gets a VEVENT of its own. */
  patched: boolean;
  event: JSCalendarEvent | null;
}

const overridesOf = (event: JSCalendarEvent): Record<string, unknown> =>
  isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};

/** The series without its overrides, as a VEVENT is written. */
const seriesOf = (event: JSCalendarEvent): JSCalendarEvent => {
  const { recurrenceOverrides: _, ...series } = event;
  return series;
};

/** Each override of the event, which of them the rule makes found in one walk. */
const instancesOf = (event: JSCalendarEvent, meter: Meter): Instance[] => {
  const overrides = overridesOf(event);
  const keys = Object.keys(overrides).filter((key) => parseLocal(key) !== null);
  const generated = occurrencesAmong(seriesOf(event), keys, meter);
  return keys.map((key) => {
    const patch = overrides[key];
    const excluded = isObject(patch) && patch.excluded === true;
    return {
      event: excluded ? null : occurrenceEvent(event, key),
      excluded,
      generated: generated.has(key),
      key,
      patched: isObject(patch) && Object.keys(patch).length > 0,
    };
  });
};

/** A participant's reply, which only that participant sets: never a reason to send a REQUEST. */
export const REPLY_FIELDS: ReadonlySet<string> = new Set([
  "participationStatus",
  "participationComment",
  "scheduleSequence",
  "scheduleStatus",
  "scheduleUpdated",
]);
/** A participant without its reply. */
export const withoutReply = (participant: unknown): unknown =>
  isObject(participant)
    ? Object.fromEntries(
        Object.entries(participant).filter(([name]) => !REPLY_FIELDS.has(name))
      )
    : participant;

/** A `participants` map without the replies. */
export const withoutReplies = (map: unknown): unknown =>
  isObject(map)
    ? Object.fromEntries(
        Object.entries(map).map(([id, p]) => [id, withoutReply(p)])
      )
    : map;

/** An override's patch without per-user properties and replies. */
const essentialPatch = (patch: unknown): unknown =>
  isObject(patch)
    ? Object.fromEntries(
        Object.entries(patch).flatMap(
          ([pointer, value]): [string, unknown][] => {
            const tokens = pointer.split("/");
            const last = tokens.at(-1) ?? "";
            if (UNSEQUENCED.has(tokens[0] ?? "") || REPLY_FIELDS.has(last)) {
              return [];
            }
            if (tokens[0] === "participants" && tokens.length === 2) {
              return [[pointer, withoutReply(value)]];
            }
            if (pointer === "iCalendar") {
              return [[pointer, sharedPassthrough(value)]];
            }
            return [
              [
                pointer,
                pointer === "participants" ? withoutReplies(value) : value,
              ],
            ];
          }
        )
      )
    : patch;

/**
 * What the participants are told about, the overrides of `dropped` left out: the event without
 * per-user properties, server-set ones and replies (5.9.2: changes to another participant's status
 * need not be sent).
 */
const essentialForm = (
  event: JSCalendarEvent,
  dropped: ReadonlySet<string>
): string =>
  canonical(
    Object.fromEntries(
      Object.entries(event).flatMap(([name, value]): [string, unknown][] => {
        if (UNSEQUENCED.has(name)) {
          return [];
        }
        if (name === "participants") {
          return [[name, withoutReplies(value)]];
        }
        if (name === "iCalendar") {
          return [[name, sharedPassthrough(value)]];
        }
        if (name === "recurrenceOverrides" && isObject(value)) {
          const kept = Object.entries(value)
            .filter(([key]) => !dropped.has(key))
            .map(([key, patch]) => [key, essentialPatch(patch)]);
          return kept.length === 0 ? [] : [[name, Object.fromEntries(kept)]];
        }
        return [[name, value]];
      })
    )
  );

/** The event with only the participants `keep` accepts, in the base and in instances. */
const onlyParticipants = (
  event: JSCalendarEvent,
  keep: (participant: Participant) => boolean
): JSCalendarEvent =>
  isObject(event.participants)
    ? {
        ...event,
        participants: Object.fromEntries(
          participantsOf(event).filter(([, p]) => keep(p))
        ),
      }
    : event;

/**
 * Who sees whom: with `hideAttendees` (5.9.2) a recipient sees only the organizer and themselves;
 * otherwise everyone.
 */
const shownTo = (event: JSCalendarEvent, recipient: string): JSCalendarEvent =>
  event.hideAttendees === true
    ? onlyParticipants(event, (p) => {
        const key = keyOf(p);
        return (
          key === recipient ||
          key === String(event.organizerCalendarAddress).toLowerCase()
        );
      })
    : event;

/** One recipient's VEVENTs, and a signature equal for every recipient sent the same ones. */
interface View {
  address: string;
  key: string;
  signature: string;
  vevents: VEventInput[];
}

/** Recipients with the same VEVENTs grouped into one message, each alone with `hideAttendees`. */
const grouped = (
  method: ItipMethod,
  from: string,
  event: JSCalendarEvent,
  views: readonly View[]
): ItipMessage[] => {
  const hidden = event.hideAttendees === true;
  const groups = new Map<string, ItipMessage>();
  for (const view of views) {
    const signature = hidden ? view.key : view.signature;
    const group = groups.get(signature);
    if (group) {
      group.recipients.push(view.address);
    } else {
      groups.set(signature, {
        event,
        from,
        method,
        recipients: [view.address],
        vevents: view.vevents,
      });
    }
  }
  return [...groups.values()];
};

type Recipients = ReadonlyMap<string, string>;

/** The recipients of each instance of an event that is not excluded, by key. */
const instanceRecipients = (
  instances: readonly Instance[],
  own: ItipChange["own"]
): Map<string, Recipients> =>
  new Map(
    instances.flatMap((i) =>
      i.event ? [[i.key, recipientsOf(i.event, own)] as const] : []
    )
  );

/**
 * What one recipient of a REQUEST is sent (5.9.2): the series when they are in it, with the
 * instances they were taken off excluded or left out, and each instance of theirs that has an
 * override of its own; only their instances when they are invited to those alone.
 */
const requestView = (
  after: JSCalendarEvent,
  instances: readonly Instance[],
  invited: ReadonlyMap<string, Recipients>,
  inSeries: boolean,
  recipient: string
): Pick<View, "signature" | "vevents"> => {
  const mine = (i: Instance) => invited.get(i.key)?.has(recipient) === true;
  const exdates = inSeries
    ? instances
        .filter((i) => i.generated && (i.excluded || !mine(i)))
        .map((i) => i.key)
    : [];
  const rdates = inSeries
    ? instances.filter((i) => !i.generated && mine(i)).map((i) => i.key)
    : [];
  const alone = instances.filter(
    (i) => i.event !== null && mine(i) && (i.patched || !inSeries)
  );
  return {
    signature: JSON.stringify([
      inSeries,
      exdates,
      rdates,
      alone.map((i) => i.key),
    ]),
    vevents: [
      ...(inSeries
        ? [{ event: shownTo(seriesOf(after), recipient), exdates, rdates }]
        : []),
      ...alone.map((i) => ({ event: shownTo(i.event ?? after, recipient) })),
    ],
  };
};

/** The origin's REQUEST to every recipient of the event after the change. */
const requests = (
  after: JSCalendarEvent,
  instances: readonly Instance[],
  own: ItipChange["own"]
): ItipMessage[] => {
  const series = recipientsOf(after, own);
  const invited = instanceRecipients(instances, own);
  const everyone = new Map(series);
  for (const recipients of invited.values()) {
    for (const [key, address] of recipients) {
      everyone.set(key, address);
    }
  }
  return grouped(
    "REQUEST",
    String(after.organizerCalendarAddress),
    after,
    [...everyone].map(([key, address]) => ({
      address,
      key,
      ...requestView(after, instances, invited, series.has(key), key),
    }))
  );
};

/** Each recipient of a batch of CANCELs: their address and the parts they are sent, in order. */
type CancelPlan = Map<string, { address: string; ids: string[] }>;

/** Adds the part `id` to each of `recipients` in `plan`. */
const addTo = (plan: CancelPlan, recipients: Recipients, id: string): void => {
  for (const [key, address] of recipients) {
    const entry = plan.get(key) ?? { address, ids: [] };
    entry.ids.push(id);
    plan.set(key, entry);
  }
};

/**
 * The CANCELs of `plan`: one VEVENT per part a recipient is sent, and recipients sent the same
 * parts share one message (RFC 5546 3.2.5), so a change cancelling many instances sends each
 * recipient one message; with `hideAttendees` each goes alone.
 */
const cancels = (
  event: JSCalendarEvent,
  parts: ReadonlyMap<string, JSCalendarEvent>,
  plan: CancelPlan
): ItipMessage[] =>
  grouped(
    "CANCEL",
    String(event.organizerCalendarAddress),
    event,
    [...plan].map(([key, { address, ids }]) => ({
      address,
      key,
      signature: ids.join("\n"),
      vevents: ids.map((id) => ({
        event: shownTo(parts.get(id) ?? event, key),
      })),
    }))
  );

/** A series or instance cancelled for everyone: STATUS:CANCELLED (RFC 5546 3.2.5). */
const cancelled = (event: JSCalendarEvent): JSCalendarEvent => ({
  ...event,
  status: "cancelled",
});

/**
 * A series or instance as sent to those taken off it: only they and the organizer are listed, and
 * no STATUS, since the event itself goes on (RFC 5546 3.2.5).
 */
const uninvited = (
  event: JSCalendarEvent,
  listed: Recipients
): JSCalendarEvent => {
  const organizer = String(event.organizerCalendarAddress).toLowerCase();
  const { status: _, ...rest } = onlyParticipants(
    event,
    (p) => listed.has(keyOf(p)) || keyOf(p) === organizer
  );
  return rest;
};

const minus = (a: Recipients, b: Recipients): Map<string, string> =>
  new Map([...a].filter(([key]) => !b.has(key)));

const excludedIn = (event: JSCalendarEvent, key: string): boolean => {
  const patch = overridesOf(event)[key];
  return isObject(patch) && patch.excluded === true;
};

/**
 * A destroyed or cancelled event: CANCEL to everyone it was sent to, SEQUENCE raised (3.2.5). An
 * invitee of single instances alone is told of those instances, never of the series (5.9.2.1).
 */
const cancelAll = (
  before: JSCalendarEvent,
  after: JSCalendarEvent | null,
  own: ItipChange["own"],
  meter: Meter
): ItipMessage[] => {
  const event = after ?? {
    ...before,
    sequence: Number(before.sequence ?? 0) + 1,
  };
  const series = recipientsOf(before, own);
  const parts = new Map([["", cancelled(seriesOf(event))]]);
  const plan: CancelPlan = new Map();
  addTo(plan, series, "");
  for (const instance of instancesOf(before, meter)) {
    const only = instance.event
      ? minus(recipientsOf(instance.event, own), series)
      : new Map<string, string>();
    const shown = occurrenceEvent(event, instance.key) ?? instance.event;
    if (only.size > 0 && shown) {
      parts.set(instance.key, cancelled(shown));
      addTo(plan, only, instance.key);
    }
  }
  return cancels(event, parts, plan);
};

/**
 * The instances a change cancels for everyone (5.9.2.2): one the rule makes, or an added one, now
 * excluded; an added one removed.
 */
const cancelledInstances = (
  before: JSCalendarEvent,
  after: JSCalendarEvent,
  beforeInstances: readonly Instance[],
  afterInstances: readonly Instance[]
): string[] => {
  const kept = overridesOf(after);
  return [
    ...afterInstances
      .filter(
        (i) =>
          i.excluded &&
          !excludedIn(before, i.key) &&
          (i.generated || Object.hasOwn(overridesOf(before), i.key))
      )
      .map((i) => i.key),
    ...beforeInstances
      .filter((i) => !(i.excluded || i.generated || Object.hasOwn(kept, i.key)))
      .map((i) => i.key),
  ];
};

/**
 * Those taken off one instance they stay invited to otherwise, each part keyed `-<recurrence id>`
 * beside the instances cancelled for all.
 */
const instanceRemovals = (
  told: JSCalendarEvent,
  afterInstances: readonly Instance[],
  beforeOf: ReadonlyMap<string, Recipients>,
  series: Recipients,
  removed: Recipients,
  own: ItipChange["own"]
): [string, JSCalendarEvent, Recipients][] => {
  const afterOf = instanceRecipients(afterInstances, own);
  return afterInstances.flatMap((i) => {
    const now = afterOf.get(i.key);
    const shown = occurrenceEvent(told, i.key);
    if (!(now && shown && (beforeOf.has(i.key) || i.generated))) {
      return [];
    }
    const off = minus(minus(beforeOf.get(i.key) ?? series, now), removed);
    return off.size === 0 ? [] : [[`-${i.key}`, uninvited(shown, off), off]];
  });
};

/**
 * An update at the origin: one batch of CANCELs (instances cancelled for all, people taken off the
 * series or an instance), then a REQUEST when anything essential changed.
 */
const updateMessages = (
  before: JSCalendarEvent,
  after: JSCalendarEvent,
  own: ItipChange["own"],
  meter: Meter
): ItipMessage[] => {
  const afterInstances = instancesOf(after, meter);
  const beforeInstances = instancesOf(before, meter);
  const beforeOf = instanceRecipients(beforeInstances, own);
  // Told with the series' new SEQUENCE, which the store raised for the change.
  const told = { ...before, sequence: after.sequence };
  const series = recipientsOf(before, own);
  const removed = minus(series, recipientsOf(after, own));
  const parts = new Map<string, JSCalendarEvent>();
  const plan: CancelPlan = new Map();
  const cancelledKeys = cancelledInstances(
    before,
    after,
    beforeInstances,
    afterInstances
  );
  for (const key of cancelledKeys) {
    const shown = occurrenceEvent(told, key);
    if (shown) {
      parts.set(key, cancelled(shown));
      addTo(plan, beforeOf.get(key) ?? series, key);
    }
  }
  if (removed.size > 0) {
    parts.set("", uninvited(seriesOf(told), removed));
    addTo(plan, removed, "");
  }
  for (const [id, shown, off] of instanceRemovals(
    told,
    afterInstances,
    beforeOf,
    series,
    removed,
    own
  )) {
    parts.set(id, shown);
    addTo(plan, off, id);
  }
  const messages = cancels(told, parts, plan);
  const dropped = new Set(cancelledKeys);
  return essentialForm(before, dropped) === essentialForm(after, dropped)
    ? messages
    : [...messages, ...requests(after, afterInstances, own)];
};

/** Each message with only the recipients of `addresses`, lowercased calendar addresses. */
const onlyTo = (
  messages: readonly ItipMessage[],
  addresses: ReadonlySet<string>
): ItipMessage[] =>
  messages.flatMap((message) => {
    const recipients = message.recipients.filter((uri) =>
      addresses.has(uri.toLowerCase())
    );
    return recipients.length === 0 ? [] : [{ ...message, recipients }];
  });

/**
 * At the origin: REQUEST on a create, CANCEL to all on a destroy or a cancel, else
 * `updateMessages`, with a REQUEST to each attendee SCHEDULE-FORCE-SEND names when it sends none.
 */
const originMessages = (change: ItipChange): ItipMessage[] => {
  const { before, after, own, meter } = change;
  if (before === null) {
    return after === null
      ? []
      : requests(after, instancesOf(after, meter), own);
  }
  const cancelling =
    after === null ||
    (after.status === "cancelled" && before.status !== "cancelled");
  if (cancelling) {
    return cancelAll(before, after, own, meter);
  }
  const messages = updateMessages(before, after, own, meter);
  const forced = change.forceRequest ?? new Set<string>();
  return forced.size === 0 || messages.some((m) => m.method === "REQUEST")
    ? messages
    : [
        ...messages,
        ...onlyTo(requests(after, instancesOf(after, meter), own), forced),
      ];
};

/** A participant's status, `needs-action` when unset (jscalendarbis 3.4.5). */
const statusOf = (entry: [string, Participant] | undefined): string =>
  typeof entry?.[1].participationStatus === "string"
    ? entry[1].participationStatus
    : "needs-action";

const participantAt = (
  event: JSCalendarEvent | null,
  address: string
): [string, Participant] | undefined =>
  event === null
    ? undefined
    : participantsOf(event).find(([, p]) => keyOf(p) === address);

/** The event as a REPLY carries it: only the replying participant, with `status`. */
const replyOf = (
  event: JSCalendarEvent,
  [id, participant]: [string, Participant],
  status: string
): VEventInput => ({
  event: {
    ...event,
    participants: { [id]: { ...participant, participationStatus: status } },
  },
});

/** A status a REPLY carries: one that changed, to anything but `needs-action`. */
const answered = (status: string, was: string): boolean =>
  status !== was && status !== "needs-action";

/**
 * The instances whose status for `address` changed apart from the series': each answered alone
 * (5.9.2.3). `series` is the status the series' own REPLY carries, or null when it sends none.
 */
const instanceReplies = (
  change: ItipChange,
  after: JSCalendarEvent,
  address: string,
  series: string | null
): VEventInput[] =>
  instancesOf(after, change.meter).flatMap((instance) => {
    const at =
      instance.event === null
        ? undefined
        : participantAt(instance.event, address);
    const status = statusOf(at);
    const prior =
      change.before === null
        ? undefined
        : participantAt(occurrenceEvent(change.before, instance.key), address);
    return instance.event !== null &&
      at !== undefined &&
      answered(status, statusOf(prior)) &&
      status !== series
      ? [replyOf(instance.event, at, status)]
      : [];
  });

/** Whether the series replies `now`: its status changed, or SCHEDULE-FORCE-SEND asks for it. */
const seriesReplies = (change: ItipChange, now: string, was: string): boolean =>
  answered(now, was) || (change.forceReply === true && now !== "needs-action");

/** One own participant's REPLY: the series' status, and each instance's that changed apart from it. */
const replyVevents = (change: ItipChange, address: string): VEventInput[] => {
  const { before, after } = change;
  const was = participantAt(before, address);
  if (after === null) {
    return before !== null && was && statusOf(was) !== "needs-action"
      ? [replyOf(seriesOf(before), was, "declined")]
      : [];
  }
  const mine = participantAt(after, address);
  const now = statusOf(mine);
  const series =
    mine !== undefined && seriesReplies(change, now, statusOf(was));
  return [
    ...(mine && series ? [replyOf(seriesOf(after), mine, now)] : []),
    ...instanceReplies(change, after, address, series ? now : null),
  ];
};

/** Whether the server schedules the organizer: its participant, if listed, has `scheduleAgent` "server". */
const organizerScheduled = (event: JSCalendarEvent): boolean => {
  const organizer = String(event.organizerCalendarAddress).toLowerCase();
  return participantsOf(event).every(
    ([, p]) => keyOf(p) !== organizer || isScheduled(p)
  );
};

/**
 * Elsewhere: a REPLY to the organizer for each own participant whose status changed to anything
 * but `needs-action` (5.9.2.3), for the series or one instance alone; a destroy declines. None
 * when the organizer is scheduled by its client or not at all (RFC 6638 §7.1).
 */
const replies = (change: ItipChange): ItipMessage[] => {
  const event = change.after ?? change.before;
  const organizer = mailtoAddress(event?.organizerCalendarAddress);
  if (
    event === null ||
    (organizer !== null && change.own(organizer)) ||
    !organizerScheduled(event)
  ) {
    return [];
  }
  return participantsOf(event)
    .filter(([, p]) => isScheduled(p) && isOwnAddress(change.own, p))
    .flatMap(([, participant]) => {
      const vevents = replyVevents(change, keyOf(participant));
      return vevents.length === 0
        ? []
        : [
            {
              event,
              from: String(participant.calendarAddress),
              method: "REPLY" as const,
              recipients: [String(event.organizerCalendarAddress)],
              vevents,
            },
          ];
    });
};

/** The iTIP messages a change sends (JMAP Calendars 5.9.2). */
export const schedulingMessages = (change: ItipChange): ItipMessage[] =>
  change.isOrigin ? originMessages(change) : replies(change);

const SUBJECTS: Record<ItipMethod, string> = {
  CANCEL: "Cancelled",
  REPLY: "Reply",
  REQUEST: "Invitation",
};

/** A local time as `YYYY-MM-DD HH:MM`, or the date alone. */
const shownTime = (local: number, date: boolean): string => {
  const text = formatLocal(local).replace("T", " ");
  return date ? text.slice(0, 10) : text.slice(0, 16);
};

/** When the event is, in its own time zone (RFC 6047 4.2's "When:"). */
const whenOf = (event: JSCalendarEvent): string => {
  const start = parseLocal(event.start) ?? 0;
  const zone = typeof event.timeZone === "string" ? event.timeZone : null;
  const date = event.showWithoutTime === true;
  const duration = parseDuration(event.duration);
  const end =
    duration === null
      ? start
      : toLocal(timesOf(start, duration, zone).endUtc, zone);
  const until = end === start ? "" : ` to ${shownTime(end, date)}`;
  return `${shownTime(start, date)}${until}${zone === null ? "" : ` (${zone})`}`;
};

/**
 * A message's Subject and its human-readable alternative (RFC 6047 2.4): the title, when, where and
 * who organizes; a REPLY says how the participant answered.
 */
export const describeMessage = (
  message: ItipMessage
): { subject: string; text: string } => {
  const { event } = message;
  const title = typeof event.title === "string" ? event.title : "";
  const replied = message.vevents[0]
    ? participantsOf(message.vevents[0].event)[0]
    : undefined;
  const status = statusOf(replied);
  const label =
    message.method === "REPLY"
      ? `${status.charAt(0).toUpperCase()}${status.slice(1)}`
      : SUBJECTS[message.method];
  const where = locationOf(event);
  const lines = [
    title,
    "",
    `When: ${whenOf(event)}`,
    ...(where === null ? [] : [`Where: ${where}`]),
    `Organizer: ${mailtoAddress(event.organizerCalendarAddress) ?? ""}`,
    ...(message.method === "REPLY"
      ? [`${mailtoAddress(message.from) ?? message.from}: ${status}`]
      : []),
  ];
  return {
    subject: `${label}: ${title}`.trim(),
    text: `${lines.join("\n")}\n`,
  };
};
