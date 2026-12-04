// Inbound iMIP (ADR 0032): a stored, clean delivery with a scheduling object queues an `itip` job in
// its transaction; the job checks the authentication gate, asks whether a new invitation's sender
// is known, and applies the message through the store's policy. A parse failure or a refusal leaves
// the Email as it was (ADR 0005), and nothing is ever sent back.
import { mailtoAddress, readItip } from "@cubby/calendar";
import type { ItipParty, ReceivedItip } from "@cubby/calendar";
import { splitHeaderFields, utf8Length } from "@cubby/mime";
import type { AuthSummary, DeliveryRecord, MailAddress } from "@cubby/model";
import { asciiDomain, registrableDomain } from "@cubby/spam";
import type { AccountStore, Db, ItipInput } from "@cubby/store";

import type {
  AccountSettings,
  DirectoryRpc,
  InternalContext,
} from "../contracts";
import { normalizeRecipient } from "../inbound/handler";
import { enqueue } from "./persistence";
import type { Job } from "./persistence";

export const ITIP_JOB = "itip";

/** Failed runs after which a job that keeps throwing is dropped: about 15 minutes of backoff. */
export const ITIP_ATTEMPTS = 5;

/**
 * The most octets of JSON a job's payload takes. A 256 KiB stream with only line breaks escaped
 * stays well below it; control characters, six octets each once escaped, could take a row near
 * SQLite's 2 MB without it.
 */
const MAX_PAYLOAD_BYTES = 1024 * 1024;

/** What a delivery hands its `itip` job: the scheduling object and what the gate reads. */
interface ItipPayload {
  calendar: NonNullable<DeliveryRecord["calendar"]>;
  from: MailAddress;
  auth: AuthSummary | null;
  envelopeTo: string | null;
}

/**
 * The message's one From address: its header has one From field holding one address. The record
 * reads the last From field, so a second one could otherwise hide the address the DMARC verdict
 * is for.
 */
const singleFrom = (record: DeliveryRecord): MailAddress | null => {
  const fields = splitHeaderFields(record.headerBlock).filter(
    (field) => field.name === "from"
  );
  const [from] = record.from;
  return fields.length === 1 && record.from.length === 1 && from ? from : null;
};

/**
 * Queues the job for a stored clean delivery's scheduling object, in the delivery's transaction,
 * unless it was filed in Junk or Trash, has no single From address, or would make too large a row.
 */
export const enqueueItip = (
  db: Db,
  record: DeliveryRecord,
  placement: { aside: boolean },
  now: number
): void => {
  const { calendar } = record;
  const from = calendar && !placement.aside ? singleFrom(record) : null;
  if (!(calendar && from)) {
    return;
  }
  const payload: ItipPayload = {
    auth: record.auth,
    calendar,
    envelopeTo: record.envelopeTo,
    from,
  };
  if (utf8Length(JSON.stringify(payload)) <= MAX_PAYLOAD_BYTES) {
    enqueue(db, ITIP_JOB, now, payload);
  }
};

const METHODS = new Set(["REQUEST", "CANCEL", "REPLY"]);

/**
 * ADR 0032's gate: DMARC passes for the From domain, or, where that domain
 * publishes no DMARC policy, a DKIM signature passes whose `d=` is the From domain or its
 * organizational domain. SPF never counts: a forwarder passes it for any From.
 */
const authenticated = (
  auth: AuthSummary | null,
  fromDomain: string
): boolean => {
  // Compared in ASCII: an SMTPUTF8 From names its domain in Unicode, the verdicts in A-labels.
  const domain = asciiDomain(fromDomain);
  // A DMARC verdict counts only for the From domain it names.
  if (
    auth === null ||
    (auth.dmarc !== null && asciiDomain(auth.dmarcFrom ?? "") !== domain)
  ) {
    return false;
  }
  if (auth.dmarc === "pass") {
    return true;
  }
  // The private suffixes count, so a hosting platform's signature is no tenant's.
  const organization = registrableDomain(domain, { privateDomains: true });
  return (
    (auth.dmarc === null || auth.dmarc === "none") &&
    auth.dkimDomains.some((d) => d === domain || d === organization)
  );
};

/** Why the gate refuses a message, or null when it passes. */
type Refusal =
  | "notParsable"
  | "unsupportedMethod"
  | "unauthenticated"
  | "actorMismatch"
  | "notAddressed";

/** Whether a party acts as itself from the From address: its address, with no SENT-BY. */
const actsAs = (party: ItipParty | undefined | null, from: string): boolean =>
  party?.address === from && !party.sentBy;

/**
 * The actor of the message (the ORGANIZER of a REQUEST or CANCEL, the one ATTENDEE of a REPLY)
 * is the From address, with no SENT-BY (RFC 6047 3: acting for another needs the user), and the
 * other side is one of `recipients`.
 */
const actorRefusal = (
  message: ReceivedItip,
  from: string,
  recipients: readonly string[]
): Refusal | null => {
  const { organizer, attendees } = message;
  const replying = message.method === "REPLY";
  const actor = replying ? attendees : [organizer];
  if (actor.length !== 1 || !actsAs(actor[0], from)) {
    return "actorMismatch";
  }
  const other = replying ? [organizer] : attendees;
  return other.some((party) => recipients.includes(party?.address ?? ""))
    ? null
    : "notAddressed";
};

/**
 * The Account's addresses a message reached, lowercased: the envelope recipient's Address, and
 * each Identity's.
 */
const recipientsOf = (
  store: AccountStore,
  settings: AccountSettings,
  envelopeTo: string | null
): string[] => {
  const envelope = envelopeTo === null ? null : normalizeRecipient(envelopeTo);
  return [
    ...new Set([
      ...(envelope !== null && settings.addresses.includes(envelope)
        ? [envelope]
        : []),
      ...store.listIdentities().map((identity) => identity.email.toLowerCase()),
    ]),
  ];
};

/** What the job needs of the Account. */
export interface ItipJobContext {
  db: Db;
  store: AccountStore;
  settings: AccountSettings;
  accountId: string;
  internal: InternalContext;
  directory: DirectoryRpc;
}

/**
 * Whether a REQUEST's sender is a known sender (ADR 0032): a
 * Correspondent, a card's address or a User the Account's owner may see. Asked only where it
 * decides something, a new uid with the Account's switch on (`add`) or a held uid sent by another
 * organizer (a note), and the Directory only when the rest says no.
 */
const standing = async (
  context: ItipJobContext,
  message: ReceivedItip,
  sender: string
): Promise<{ known: boolean; add: boolean }> => {
  if (message.method !== "REQUEST") {
    return { add: false, known: false };
  }
  const [held] = context.db.exec<{ organizer: string | null }>(
    "SELECT eventJson ->> '$.organizerCalendarAddress' AS organizer FROM calendar_events WHERE uid = ? LIMIT 1",
    message.uid
  );
  const decides = held
    ? mailtoAddress(held.organizer) !== sender
    : context.settings.itipAutoAdd !== false;
  const known =
    decides &&
    (context.store.knowsAddress(sender) ||
      (await context.directory.visibleSender(
        context.internal,
        context.accountId,
        sender
      )));
  return { add: known && !held, known };
};

const log = (
  context: ItipJobContext,
  method: string,
  outcome: string
): void => {
  console.log(
    JSON.stringify({
      accountId: context.accountId,
      event: "itip.received",
      method,
      outcome,
      requestId: context.internal.requestId,
    })
  );
};

/** The gate's input checked: the message and its From address, or why it is refused. */
const admitted = (
  context: ItipJobContext,
  payload: ItipPayload
): { message: ReceivedItip; from: string; recipients: string[] } | Refusal => {
  const message = readItip(payload.calendar.text);
  if (message === null) {
    return "notParsable";
  }
  if (
    !METHODS.has(message.method) ||
    message.method !== payload.calendar.method
  ) {
    return "unsupportedMethod";
  }
  const from = payload.from.email.toLowerCase();
  const domain = from.slice(from.lastIndexOf("@") + 1);
  if (!(from.includes("@") && authenticated(payload.auth, domain))) {
    return "unauthenticated";
  }
  const recipients = recipientsOf(
    context.store,
    context.settings,
    payload.envelopeTo
  );
  return (
    actorRefusal(message, from, recipients) ?? { from, message, recipients }
  );
};

/**
 * The `itip` job (ADR 0032): the gate and the caps, before any Directory call, then the store's
 * policy in one transaction. Every outcome is logged; a run that throws is retried, at most
 * `ITIP_ATTEMPTS` times.
 */
export const itipJob = async (
  context: ItipJobContext,
  job: Pick<Job, "payloadJson" | "attempts">
): Promise<null> => {
  // Before anything that read the payload and threw in an earlier run.
  if (job.attempts >= ITIP_ATTEMPTS) {
    log(context, "unknown", "givenUp");
    return null;
  }
  const payload = JSON.parse(job.payloadJson) as ItipPayload;
  const gate = admitted(context, payload);
  if (typeof gate === "string" || context.store.itipCapped(gate.from)) {
    log(
      context,
      payload.calendar.method,
      typeof gate === "string" ? gate : "capped"
    );
    return null;
  }
  const { from, message, recipients } = gate;
  const { add, known } = await standing(context, message, from);
  const party =
    message.method === "REPLY" ? message.attendees[0] : message.organizer;
  const input: ItipInput = {
    attendee: message.method === "REPLY" ? from : null,
    autoAdd: add,
    changedBy: {
      calendarAddress: `mailto:${from}`,
      email: from,
      name: payload.from.name ?? party?.name ?? from,
      principalId: null,
    },
    comment: message.comment,
    events: message.events,
    known,
    method: message.method as ItipInput["method"],
    organizer: message.organizer?.address ?? "",
    recipients,
    sender: from,
    sequence: message.sequence,
    stamp: message.stamp,
    uid: message.uid,
  };
  const applied = context.store.applyItip(input);
  log(
    context,
    message.method,
    applied.isOk() ? applied.value : applied.error._tag
  );
  return null;
};
