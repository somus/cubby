import { createHash } from "node:crypto";

import { headerValue } from "@cubby/mime";
import { roleOfSpecialUse } from "@cubby/model";
import type { DeliveryRecord } from "@cubby/model";
import {
  compile,
  deserialize,
  examinesParts,
  execute,
  serialize,
} from "@cubby/sieve";
import type {
  Action,
  CompiledScript,
  DuplicateKey,
  ExecutionResult,
  PartField,
  VacationLookup,
} from "@cubby/sieve";
import { score } from "@cubby/spam";
import type { ScoreResult } from "@cubby/spam";
import { CONTENT_ROOTS, mailboxIdIn } from "@cubby/store";
import type { AccountStore, Db, MailboxView } from "@cubby/store";

import type {
  AccountSettings,
  DeliverResult,
  InboundEnvelope,
} from "../contracts";
import { retryHorizonSeconds } from "../outbound/backoff";
import { bayesStore } from "./bayes";
import { blobHeld, holdBlob, recentlyDeleted } from "./blob-holds";
import { addressDomain, contactsReader } from "./contacts";
import { enqueueItip } from "./itip";
import { DAY, enqueue, HOUR, meta } from "./persistence";
import type { SendPayload } from "./send";
import type { SpamInputs } from "./spam-inputs";

type DeliveryDiagnostic =
  | "invalidSieve"
  | "sieveRecompiled"
  | "sieveAborted"
  | "sieveWarning"
  | "retryReject";
type OnDiagnostic = (code: DeliveryDiagnostic) => void;

interface VacationRow {
  isEnabled: boolean;
  fromDate: string | null;
  toDate: string | null;
  subject: string | null;
  textBody: string | null;
  htmlBody: string | null;
}

const encoder = new TextEncoder();
const ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+$/u;

/** The address inside any angle brackets, in its original case. */
const unbracketed = (value: string): string => {
  const trimmed = value.trim();
  const open = trimmed.lastIndexOf("<");
  if (open !== -1 && trimmed.endsWith(">")) {
    return trimmed.slice(open + 1, -1).trim();
  }
  return trimmed.replaceAll(/^<|>$/gu, "");
};

/** The address lowercased whole: a key for comparison and dedup, never a destination. */
const bareAddress = (value: string): string => unbracketed(value).toLowerCase();

/**
 * The envelope sender as a destination: the local part keeps its case (RFC 5321 §2.4 lets the
 * receiving host treat it as case-sensitive), the domain is lowercased.
 */
const envelopeRecipient = (value: string): string => {
  const address = unbracketed(value);
  const at = address.lastIndexOf("@");
  return at === -1
    ? address
    : `${address.slice(0, at)}${address.slice(at).toLowerCase()}`;
};

const childMailbox = (
  mailboxes: readonly MailboxView[],
  parentId: string | null,
  name: string
): MailboxView | undefined =>
  mailboxes.find(
    (mailbox) => mailbox.parentId === parentId && mailbox.name === name
  );

const mailboxAtPath = (
  mailboxes: readonly MailboxView[],
  path: string
): MailboxView | null => {
  const parts = path
    .split("/")
    .map((part) => part.normalize("NFC"))
    .filter((part) => part !== "");
  let parentId: string | null = null;
  let found: MailboxView | undefined;
  for (const part of parts) {
    found = childMailbox(mailboxes, parentId, part);
    if (!found && parentId === null && part.toLowerCase() === "inbox") {
      found = mailboxes.find((mailbox) => mailbox.role === "inbox");
    }
    if (!found) {
      return null;
    }
    parentId = found.id;
  }
  return found ?? null;
};

/**
 * The Mailbox lookups of one delivery's Sieve run and placement. The list is read once, at the
 * first lookup: evaluation never changes Mailboxes. The Account id, which a MAILBOXID carries
 * (ADR 0020), is read only for a `:mailboxid`.
 */
const sieveMailboxes = (db: Db, store: AccountStore) => {
  let list: MailboxView[] | undefined;
  let accountId: string | undefined;
  const all = (): MailboxView[] => {
    list ??= store.listMailboxes();
    return list;
  };
  return {
    atPath: (path: string): MailboxView | null => mailboxAtPath(all(), path),
    /** Whether the Mailbox at `path`, or any when null, has the attribute's role (RFC 8579). */
    hasSpecialUse: (attribute: string, path: string | null): boolean => {
      const role = roleOfSpecialUse(attribute);
      if (role === null) {
        return false;
      }
      return path === null
        ? all().some((mailbox) => mailbox.role === role)
        : mailboxAtPath(all(), path)?.role === role;
    },
    /** The Mailbox a bare JMAP id or a MAILBOXID of this Account names (RFC 9042). */
    withId: (value: string): MailboxView | null => {
      accountId ??= String(meta(db, "account_id") ?? "");
      const id = mailboxIdIn(accountId, value);
      return id === null
        ? null
        : (all().find((mailbox) => mailbox.id === id) ?? null);
    },
  };
};
type SieveMailboxes = ReturnType<typeof sieveMailboxes>;

const validMailboxPath = (path: string): boolean =>
  path
    .split("/")
    .filter((part) => part !== "")
    .every(
      (part) =>
        part.trim() !== "" &&
        encoder.encode(part.normalize("NFC")).length <= 200
    );

const resolveMailbox = (
  store: AccountStore,
  path: string,
  create: boolean
): string | null => {
  const existing = mailboxAtPath(store.listMailboxes(), path);
  if (existing) {
    return existing.id;
  }
  if (!create || !validMailboxPath(path)) {
    return null;
  }
  let parentId: string | null = null;
  for (const raw of path.split("/").filter((part) => part !== "")) {
    const name = raw.normalize("NFC");
    const current = childMailbox(store.listMailboxes(), parentId, name);
    if (current) {
      parentId = current.id;
      continue;
    }
    const created = store.createMailbox(name, parentId);
    if (created.isErr()) {
      return null;
    }
    parentId = created.value;
  }
  return parentId;
};

const noScript = (): ExecutionResult => ({
  aborted: false,
  actions: [],
  duplicates: [],
  errors: [],
  implicitKeep: true,
  keywords: [],
  steps: 0,
  stopped: false,
  warnings: [],
});

/**
 * The native VacationResponse's handle. Any edit of it clears every reply record, so one fixed
 * handle is enough; a Sieve vacation always has its own explicit or synthesized handle.
 */
const NATIVE_VACATION_HANDLE = "jmap:VacationResponse";

/** Whether this sender got a reply for this handle within the window (RFC 5230 §4.2). */
const vacationSeen = (
  store: AccountStore,
  now: number,
  lookup: VacationLookup
): boolean => {
  const repliedAt = store.lastVacationReply(lookup.sender, lookup.handle);
  return repliedAt !== null && repliedAt > now - lookup.seconds * 1000;
};

/**
 * What `sieve_duplicates` keys a duplicate test's id by: SHA-256 of the JSON pair of handle and id,
 * so no handle and id can collide with another pair (a NUL can occur in either), and the table
 * never holds a Message-ID or a script's unique id (RFC 7352 §3 SHOULD hash).
 */
const duplicateHash = ({ handle, id }: DuplicateKey): string =>
  createHash("sha256")
    .update(JSON.stringify([handle, id]))
    .digest("base64url");

/** Records the ids a finished run's duplicate tests saw, in the delivery's transaction. */
const recordDuplicates = (
  store: AccountStore,
  sieve: ExecutionResult,
  now: number
): void =>
  store.recordDuplicates(
    sieve.duplicates.map((entry) => ({
      expiresAt: now + entry.seconds * 1000,
      idHash: duplicateHash(entry),
    }))
  );

/**
 * The active script's compiled form. One this build cannot read (a format change, a rollback) is
 * rebuilt from the source and written back in its own statement, before and whatever the
 * delivery's transaction; the compiled form is a cache no JMAP property shows, so no Change.
 */
const compiledScript = (
  store: AccountStore,
  active: { id: string; astJson: string; scriptText: string },
  onDiagnostic: OnDiagnostic | undefined
): ReturnType<typeof compile> => {
  const stored = deserialize(active.astJson);
  if (stored.isOk()) {
    return stored;
  }
  const recompiled = compile(active.scriptText);
  if (recompiled.isErr()) {
    onDiagnostic?.("invalidSieve");
    return recompiled;
  }
  store.cacheSieveAst(active.id, serialize(recompiled.value));
  onDiagnostic?.("sieveRecompiled");
  return recompiled;
};

/** The active script, compiled; null when there is none or it no longer compiles. */
const activeSieve = (
  store: AccountStore,
  onDiagnostic?: OnDiagnostic
): CompiledScript | null => {
  const active = store.activeScript();
  if (!active) {
    return null;
  }
  const parsed = compiledScript(store, active, onDiagnostic);
  return parsed.isOk() ? parsed.value : null;
};

/**
 * The active script, read without writing, for the reads before the delivery's operation (which
 * holds writes during a move). `script` is null when there is none or its source no longer
 * compiles, and undefined when only its stored form is unreadable: `deliverMessage` then
 * recompiles and caches it in the operation. `partHeaders` is whether the run reads them
 * (`examinesParts`), from the source when the stored form is unreadable.
 */
export const peekActiveSieve = (
  store: AccountStore,
  onDiagnostic?: OnDiagnostic
): {
  script: CompiledScript | null | undefined;
  partHeaders: boolean;
} => {
  const active = store.activeScript();
  if (!active) {
    return { partHeaders: false, script: null };
  }
  const stored = deserialize(active.astJson);
  if (stored.isOk()) {
    return { partHeaders: examinesParts(stored.value), script: stored.value };
  }
  const compiled = compile(active.scriptText);
  if (compiled.isErr()) {
    onDiagnostic?.("invalidSieve");
    return { partHeaders: false, script: null };
  }
  return { partHeaders: examinesParts(compiled.value), script: undefined };
};

/** What the Sieve run takes from before the delivery: `DeliverMessageOptions`. */
interface SieveInputs {
  readonly script?: CompiledScript | null | undefined;
  readonly partHeaders?: readonly (readonly PartField[])[] | null | undefined;
}

const runSieve = (
  store: AccountStore,
  mailboxes: SieveMailboxes,
  record: DeliveryRecord,
  envelope: InboundEnvelope,
  spamScore: number,
  now: number,
  { partHeaders = null, script }: SieveInputs,
  onDiagnostic?: OnDiagnostic
): ExecutionResult => {
  const compiled =
    script === undefined ? activeSieve(store, onDiagnostic) : script;
  if (compiled === null) {
    return noScript();
  }
  const result = execute(
    compiled,
    {
      envelopeFrom: envelope.mailFrom,
      envelopeTo: envelope.rcptTo,
      partHeaders,
      record,
      spamScore,
    },
    {
      duplicateSeen: (key) => store.duplicateSeen(duplicateHash(key), now),
      mailboxExists: (path) => mailboxes.atPath(path) !== null,
      mailboxIdExists: (id) => mailboxes.withId(id) !== null,
      now: new Date(now),
      specialUseExists: mailboxes.hasSpecialUse,
      vacationSeen: (lookup) => vacationSeen(store, now, lookup),
    }
  );
  if (result.aborted) {
    onDiagnostic?.("sieveAborted");
  }
  if (result.warnings.length > 0) {
    onDiagnostic?.("sieveWarning");
  }
  return result;
};

const headerValues = (record: DeliveryRecord, name: string): string[] =>
  headerValue(record.headerBlock, name, { all: true });

/** The message says it was sent automatically: an Auto-Submitted field other than "no" (RFC 3834). */
const autoSubmitted = (record: DeliveryRecord): boolean =>
  headerValues(record, "Auto-Submitted").some(
    (value) => value.trim().toLowerCase() !== "no"
  );

const hasVacationLoopHeader = (record: DeliveryRecord): boolean => {
  if (autoSubmitted(record)) {
    return true;
  }
  if (
    headerValues(record, "Precedence").some((value) =>
      /(?:^|[,\s])(?:bulk|list|junk)(?:$|[,\s])/iu.test(value)
    )
  ) {
    return true;
  }
  if (
    ["List-Id", "List-Post", "List-Unsubscribe", "List-Help"].some(
      (name) => headerValues(record, name).length > 0
    )
  ) {
    return true;
  }
  return headerValues(record, "X-Auto-Response-Suppress").some((value) =>
    /(?:^|[,\s])(?:all|oof|autoreply)(?:$|[,\s])/iu.test(value)
  );
};

const baseRecipient = (address: string): string => {
  const lower = address.toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at <= 0) {
    return lower;
  }
  const local = lower.slice(0, at);
  return `${local.split("+")[0] ?? local}${lower.slice(at)}`;
};

const addressedToAccount = (
  record: DeliveryRecord,
  addresses: readonly string[]
): boolean => {
  const own = new Set(addresses.map(baseRecipient));
  return [...record.to, ...record.cc].some((address) =>
    own.has(baseRecipient(address.email))
  );
};

const accountAddresses = (
  store: AccountStore,
  settings: AccountSettings
): string[] => [
  ...new Set([
    ...settings.addresses.map((address) => address.toLowerCase()),
    ...store.listIdentities().map((identity) => identity.email.toLowerCase()),
  ]),
];

/**
 * Whether an address is one only automated mail comes from (RFC 5230 §4.6, RFC 3834 §2): a
 * daemon or list-manager local part, an `owner-` or `-request` list address, or a bounce address.
 */
const automatedAddress = (value: string): boolean => {
  const parsed = bareAddress(value);
  const local = parsed.slice(0, parsed.lastIndexOf("@"));
  return (
    [
      "mailer-daemon",
      "postmaster",
      "no-reply",
      "noreply",
      "listserv",
      "majordomo",
    ].includes(local) ||
    local.startsWith("bounce") ||
    local.startsWith("owner-") ||
    local.endsWith("-request")
  );
};

const vacationAllowed = (
  store: AccountStore,
  record: DeliveryRecord,
  ownAddresses: readonly string[],
  lookup: VacationLookup,
  now: number
): boolean => {
  // The reply goes to the envelope sender, so a null or unusable reverse path gets none.
  const { sender } = lookup;
  if (!ADDRESS.test(sender) || hasVacationLoopHeader(record)) {
    return false;
  }
  // Neither the envelope sender nor any From may be automated or one of the Account's own.
  const own = new Set(ownAddresses);
  if (
    [sender, ...record.from.map((address) => address.email)].some(
      (address) =>
        automatedAddress(address) || own.has(address.trim().toLowerCase())
    ) ||
    !addressedToAccount(record, ownAddresses) ||
    vacationSeen(store, now, lookup)
  ) {
    return false;
  }
  return store.countVacationRepliesSince(now - HOUR) < 50;
};

/**
 * The reply's From and envelope sender: only ever one of the Account's current Addresses (or a
 * `+tag` of one). A requested `:from` the Account does not own is ignored, then the first To or Cc
 * recipient the Account owns is used, then the Primary Address. Sieve `:addresses` widen only the
 * recipient match (RFC 5230 §4.5), never the sender.
 */
const vacationFrom = (
  settings: AccountSettings,
  record: DeliveryRecord,
  requested: string | null
): string | null => {
  const owned = new Set(
    settings.addresses.map((address) => address.toLowerCase())
  );
  if (requested !== null) {
    const parsed = bareAddress(requested);
    if (owned.has(baseRecipient(parsed))) {
      return parsed;
    }
  }
  const recipient = [...record.to, ...record.cc]
    .map((address) => baseRecipient(address.email))
    .find((address) => owned.has(address));
  return recipient ?? settings.addresses[0]?.toLowerCase() ?? null;
};

const vacationEmail = (
  record: DeliveryRecord,
  from: string,
  to: string,
  subject: string,
  textBody: string,
  htmlBody: string | null
): Record<string, unknown> => {
  const bodyValues: Record<string, { value: string }> = {
    text: { value: textBody },
  };
  const email: Record<string, unknown> = {
    bodyValues,
    from: [{ email: from }],
    "header:Auto-Submitted:asText": "auto-replied",
    "header:Precedence:asText": "bulk",
    "header:X-Auto-Response-Suppress:asText": "All",
    inReplyTo: record.messageId.slice(0, 1),
    references:
      record.messageId.length > 0
        ? [...record.references, record.messageId[0]]
        : record.references,
    subject,
    textBody: [{ partId: "text", type: "text/plain" }],
    to: [{ email: to }],
  };
  if (htmlBody !== null) {
    bodyValues.html = { value: htmlBody };
    email.htmlBody = [{ partId: "html", type: "text/html" }];
  }
  return email;
};

const enqueueVacation = (
  db: Db,
  store: AccountStore,
  record: DeliveryRecord,
  settings: AccountSettings,
  now: number,
  input: {
    addresses?: string[];
    seconds: number;
    from: string | null;
    handle: string;
    htmlBody: string | null;
    mimeEntity?: string;
    /** The envelope sender as recorded, from `envelopeRecipient`: the reply's only recipient. */
    recipient: string;
    /** The same envelope sender lowercased whole: the key for dedup and the skip list. */
    sender: string;
    subject: string | null;
    textBody: string;
  }
): void => {
  // Addresses the message may be addressed to; the sender is chosen from the owned ones only.
  const recipientAddresses = [
    ...new Set([
      ...accountAddresses(store, settings),
      ...(input.addresses ?? []).map((address) => address.toLowerCase()),
    ]),
  ];
  const lookup: VacationLookup = {
    handle: input.handle,
    seconds: input.seconds,
    sender: input.sender,
  };
  if (!vacationAllowed(store, record, recipientAddresses, lookup, now)) {
    return;
  }
  const from = vacationFrom(settings, record, input.from);
  if (from === null) {
    return;
  }
  // RFC 5230 §4 and RFC 3834 §4: the reply goes to the envelope sender the platform recorded
  // (MAIL FROM), never to Reply-To or From, and dedup is keyed on the same address lowercased.
  const { recipient } = input;
  const payload: SendPayload = {
    email: vacationEmail(
      record,
      from,
      recipient,
      input.subject ?? `Auto: ${record.subject ?? ""}`,
      input.textBody,
      input.htmlBody
    ),
    kind: "vacation",
    mailFrom: from,
    ...(input.mimeEntity === undefined ? {} : { mimeEntity: input.mimeEntity }),
    recipients: [recipient],
  };
  enqueue(db, "send", now, payload);
  store.recordVacationReply(input.sender, input.handle, now);
};

const activeNativeVacation = (
  store: AccountStore,
  now: number
): VacationRow | null => {
  const row = store.getVacation();
  if (!row.isEnabled) {
    return null;
  }
  const from = row.fromDate === null ? null : Date.parse(row.fromDate);
  const to = row.toDate === null ? null : Date.parse(row.toDate);
  if (
    (from !== null && (!Number.isFinite(from) || from > now)) ||
    (to !== null && (!Number.isFinite(to) || to <= now))
  ) {
    return null;
  }
  return row;
};

const redirectBlocked = (record: DeliveryRecord): boolean =>
  autoSubmitted(record) ||
  headerValues(record, "List-Id").length > 0 ||
  headerValues(record, "X-Cubby-Redirect").some((value) =>
    value.toLowerCase().includes("cubby")
  );

/** The most code points of a notification's subject, and of its body. */
const NOTIFY_SUBJECT_CHARS = 256;
const NOTIFY_BODY_CHARS = 4096;

/** A C0 control character or DEL. */
const isControl = (char: string): boolean => {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
};

/** One line of header text: every control character a space, so no value can start a field. */
const headerText = (value: string, max: number): string => {
  const line = [...value]
    .map((char) => (isControl(char) ? " " : char))
    .join("")
    .trim();
  // Cut by code point, so a surrogate pair is never split.
  return [...line].slice(0, max).join("");
};

/** Body text: line breaks and tabs kept, other control characters dropped, cut by code point. */
const bodyText = (value: string): string =>
  [...value]
    .filter((char) => !isControl(char) || "\r\n\t".includes(char))
    .slice(0, NOTIFY_BODY_CHARS)
    .join("");

/** The trigger's From, Subject and Date, one line each: a notification's default body. */
const triggerSummary = (record: DeliveryRecord): string => {
  const [sender] = record.from;
  const from = sender ? `${sender.name ?? ""} <${sender.email}>`.trim() : "";
  return [
    `From: ${from}`,
    `Subject: ${record.subject ?? ""}`,
    `Date: ${record.sentAt ?? record.receivedAt}`,
  ]
    .map((line) => headerText(line, NOTIFY_SUBJECT_CHARS))
    .join("\r\n");
};

/**
 * A notification's Email (RFC 5436 §2.7): the subject `:message`, else the URI's, else the
 * trigger's; the body the URI's, else the trigger's From, Subject and Date.
 */
const notificationEmail = (
  record: DeliveryRecord,
  action: Action & { type: "notify" },
  from: string
): Record<string, unknown> => {
  const subject = headerText(
    action.message ?? action.subject ?? record.subject ?? "",
    NOTIFY_SUBJECT_CHARS
  );
  return {
    bodyValues: {
      text: { value: bodyText(action.body ?? triggerSummary(record)) },
    },
    from: [{ email: from }],
    subject: subject === "" ? "New message" : subject,
    textBody: [{ partId: "text", type: "text/plain" }],
    to: action.recipients.map((email) => ({ email })),
  };
};

/**
 * Queues a Sieve run's notification (RFC 5435, RFC 5436; ADR 0026) as a system send, in the
 * delivery's transaction. None for a trigger sent automatically, which RFC 5436 §2.7 asks so that
 * notifications cannot loop, and none once the store's hourly cap is spent. Callers skip the spam
 * band. The notification goes from an Address the Account owns, and the recipients are logged
 * hashed (RFC 5435 §8 MUST log).
 */
const enqueueNotification = (
  db: Db,
  store: AccountStore,
  record: DeliveryRecord,
  settings: AccountSettings,
  action: Action & { type: "notify" },
  now: number
): void => {
  const owner = settings.addresses[0]?.toLowerCase() ?? "";
  // RFC 5436 §2.7: a trigger with a null reverse path needs a notification with one too, which
  // `send_email` cannot send, so none goes out, as no vacation reply does.
  if (
    !ADDRESS.test(owner) ||
    autoSubmitted(record) ||
    bareAddress(record.envelopeFrom ?? "") === ""
  ) {
    return;
  }
  const from = vacationFrom(settings, record, action.from);
  if (from === null || !store.claimNotification(now)) {
    return;
  }
  const payload: SendPayload = {
    email: notificationEmail(record, action, from),
    kind: "notify",
    mailFrom: from,
    notifyOwner: owner,
    recipients: action.recipients,
  };
  enqueue(db, "send", now, payload);
  console.log(
    JSON.stringify({
      outcome: "sieveNotify",
      recipients: action.recipients.map((recipient) =>
        createHash("sha256")
          .update(recipient.toLowerCase())
          .digest("base64url")
          .slice(0, 16)
      ),
    })
  );
};

/**
 * What a finished Sieve run leaves besides the placement, in the delivery's transaction: the ids
 * its duplicate tests saw, and its notification for mail outside the spam band.
 */
const commitSieveRun = (
  db: Db,
  store: AccountStore,
  record: DeliveryRecord,
  settings: AccountSettings,
  sieve: ExecutionResult,
  spam: ScoreResult,
  now: number
): void => {
  recordDuplicates(store, sieve, now);
  const notify = sieve.actions.find(
    (action): action is Action & { type: "notify" } => action.type === "notify"
  );
  if (notify && spam.band !== "spam") {
    enqueueNotification(db, store, record, settings, notify, now);
  }
};

const throwStoreError = (error: unknown): never => {
  throw error instanceof Error ? error : new Error(String(error));
};

const scoreDelivery = (
  db: Db,
  store: AccountStore,
  record: DeliveryRecord,
  settings: AccountSettings,
  now: number,
  inputs: SpamInputs
): ScoreResult =>
  score(record, {
    archiveEntries: inputs.archiveEntries,
    bayes: bayesStore(store, () => now),
    contacts: contactsReader(db, store),
    dqs: inputs.dqs,
    ownDomains: [
      ...new Set(
        [...settings.addresses, ...settings.sendingDomains].flatMap(
          (address) => {
            const domain = address.includes("@")
              ? addressDomain(address)
              : address.toLowerCase();
            return domain === null ? [] : [domain];
          }
        )
      ),
    ],
    thresholds: settings.spamThresholds,
    weights: settings.spamWeights,
  });

/**
 * Where a fileinto files: the Mailbox its `:mailboxid` or `:specialuse` named, which the
 * interpreter kept only when it exists, else the named path, created with `:create`. A `:create`
 * never gives the new Mailbox the id or the role asked for: ids are the server's and roles fixed.
 */
const fileintoTarget = (
  store: AccountStore,
  lookup: SieveMailboxes,
  action: Action & { type: "fileinto" }
): string | null => {
  if (action.mailboxId !== undefined) {
    const found = lookup.withId(action.mailboxId);
    if (found) {
      return found.id;
    }
  }
  const role =
    action.specialUse === undefined
      ? null
      : roleOfSpecialUse(action.specialUse);
  if (role !== null) {
    return store.mailboxIdByRole(role);
  }
  return action.exists || action.create
    ? resolveMailbox(store, action.mailbox, action.create)
    : null;
};

/**
 * The last of the targets that is Trash or Junk, which takes the message alone. Only the Inbox, the
 * usual case, is neither: the two roles are read for any other target.
 */
const asideTarget = (
  store: AccountStore,
  mailboxIds: string[],
  inbox: string
): string | undefined => {
  if (mailboxIds.every((id) => id === inbox)) {
    return undefined;
  }
  const { junk, trash } = store.asideMailboxIds();
  return mailboxIds.findLast((id) => id === trash || id === junk);
};

const deliveryPlacement = (
  store: AccountStore,
  lookup: SieveMailboxes,
  spam: ScoreResult,
  sieve: ExecutionResult
): { keywords: string[]; mailboxIds: string[]; aside: boolean } => {
  const inbox = store.mailboxIdByRole("inbox");
  const mailboxIds = new Set<string>();
  const keywords = new Set([...spam.keywords, ...sieve.keywords]);
  if (sieve.implicitKeep) {
    mailboxIds.add(spam.isSpam ? store.mailboxIdByRole("junk") : inbox);
  }
  for (const action of sieve.actions) {
    if (action.type === "keep") {
      mailboxIds.add(inbox);
      for (const keyword of action.keywords) {
        keywords.add(keyword);
      }
    } else if (action.type === "fileinto") {
      mailboxIds.add(fileintoTarget(store, lookup, action) ?? inbox);
      for (const keyword of action.keywords) {
        keywords.add(keyword);
      }
    }
  }
  const special = asideTarget(store, [...mailboxIds], inbox);
  return {
    aside: special !== undefined,
    keywords: [...keywords],
    mailboxIds: special === undefined ? [...mailboxIds] : [special],
  };
};

/**
 * Queues a `send` job per Sieve redirect, each holding the message object for its lifetime.
 * Callers skip redirects for the spam band.
 */
const enqueueRedirects = (
  db: Db,
  record: DeliveryRecord,
  settings: AccountSettings,
  sieve: ExecutionResult,
  now: number
): number => {
  const primary = settings.addresses[0]?.toLowerCase();
  if (!primary || redirectBlocked(record)) {
    return 0;
  }
  let queued = 0;
  for (const action of sieve.actions) {
    if (action.type === "redirect") {
      const payload: SendPayload = {
        blobHash: record.blobHash,
        kind: "redirect",
        mailFrom: primary,
        recipients: [action.address],
        redirectServer: "cubby",
      };
      holdBlob(
        db,
        enqueue(db, "send", now, payload),
        record.blobHash,
        record.size
      );
      queued += 1;
    }
  }
  return queued;
};

/** Vacation replies run only for clean mail that was kept or filed. */
const enqueueVacations = (
  db: Db,
  store: AccountStore,
  record: DeliveryRecord,
  envelope: InboundEnvelope,
  settings: AccountSettings,
  sieve: ExecutionResult,
  now: number
): void => {
  // Sieve's `sender` is this same envelope sender, lowercased by the interpreter.
  const recipient = envelopeRecipient(envelope.mailFrom);
  for (const action of sieve.actions) {
    if (action.type === "vacation") {
      enqueueVacation(db, store, record, settings, now, {
        addresses: action.addresses,
        from: action.from,
        handle: action.handle,
        htmlBody: null,
        ...(action.mime ? { mimeEntity: action.reason } : {}),
        recipient,
        seconds: action.seconds,
        sender: action.sender,
        subject: action.subject,
        textBody: action.mime ? "" : action.reason,
      });
    }
  }
  const native = activeNativeVacation(store, now);
  const sender = bareAddress(envelope.mailFrom);
  if (native && sender !== "") {
    enqueueVacation(db, store, record, settings, now, {
      from: null,
      handle: NATIVE_VACATION_HANDLE,
      htmlBody: native.htmlBody,
      recipient,
      seconds: (7 * DAY) / 1000,
      sender,
      subject: native.subject,
      textBody: native.textBody ?? "",
    });
  }
};

/** What the delivery decided, for logs and the per-Account capture. */
type SieveOutcome =
  | "none"
  | "keep"
  | "fileinto"
  | "redirect"
  | "discard"
  | "reject";

const sieveOutcome = (sieve: ExecutionResult): SieveOutcome => {
  const types = new Set(sieve.actions.map((action) => action.type));
  for (const type of ["reject", "ereject"] as const) {
    if (types.has(type)) {
      return "reject";
    }
  }
  for (const type of ["discard", "redirect", "fileinto", "keep"] as const) {
    if (types.has(type)) {
      return type;
    }
  }
  return "none";
};

/** Discard and reject store nothing; the object stays until the blob delete job finds it unreferenced. */
const unstored = (
  db: Db,
  store: AccountStore,
  record: DeliveryRecord,
  now: number
): void => {
  if (!blobHeld(db, record.blobHash)) {
    store.retainUnreferencedBlob(record.blobHash, record.size, now + HOUR);
  }
};

/**
 * `max_retries` of every delivery-retry queue consumer in wrangler.jsonc. Their backoff (30 s
 * doubling to the 12 h cap) sums to about 10.2 days, which dead-letters a message well inside the
 * 14-day queue retention (`QUEUE_RETENTION_SECONDS`); a message that outlived retention would be
 * deleted without reaching the dead-letter queue.
 */
export const DELIVERY_RETRY_ATTEMPTS = 30;

/**
 * How long a delivery receipt is kept: the latest a retry of the delivery can still arrive, which
 * is every queue backoff delay summed, plus a week for consumer lag.
 */
export const DELIVERY_RECEIPT_RETENTION =
  retryHorizonSeconds(DELIVERY_RETRY_ATTEMPTS) * 1000 + 7 * DAY;

/** Records a delivery's outcome under its id, in the transaction that commits its effects. */
type Receipt = (result: DeliverResult) => DeliverResult;

/** The outcome recorded for a delivery id, or null when that delivery has not committed. */
export const recordedDelivery = (
  db: Db,
  deliveryId: string
): DeliverResult | null => {
  const [row] = db.exec<{ resultJson: string }>(
    "SELECT resultJson FROM do_delivery_receipts WHERE deliveryId = ?",
    deliveryId
  );
  return row ? (JSON.parse(row.resultJson) as DeliverResult) : null;
};

const deliverOutcome = (
  db: Db,
  store: AccountStore,
  record: DeliveryRecord,
  envelope: InboundEnvelope,
  settings: AccountSettings,
  now: number,
  receipt: Receipt,
  onDiagnostic: OnDiagnostic | undefined,
  inputs: SpamInputs,
  sieveInputs: SieveInputs
): DeliverResult => {
  const deliveryRecord: DeliveryRecord = {
    ...record,
    envelopeFrom: envelope.mailFrom,
    envelopeTo: envelope.rcptTo,
  };
  // Asked once: nothing from here to the commit awaits, so the store takes the answer as its own.
  const duplicate = store.duplicateOf(deliveryRecord.blobHash);
  if (duplicate) {
    return db.transaction(() => {
      const delivered = store.deliver(deliveryRecord, {
        duplicate,
        inbound: true,
        keywords: [],
        mailboxIds: [store.mailboxIdByRole("inbox")],
      });
      if (delivered.isErr()) {
        return throwStoreError(delivered.error);
      }
      return receipt({
        emailId: delivered.value.emailId,
        outcome: "duplicate",
      });
    });
  }

  const spam = scoreDelivery(db, store, deliveryRecord, settings, now, inputs);
  const mailboxes = sieveMailboxes(db, store);
  const sieve = runSieve(
    store,
    mailboxes,
    deliveryRecord,
    envelope,
    spam.score,
    now,
    sieveInputs,
    onDiagnostic
  );
  const facts = { sieveAction: sieveOutcome(sieve), spamBand: spam.band };
  const knownHash =
    db.exec(
      `SELECT 1 FROM ${CONTENT_ROOTS} WHERE hash = ? LIMIT 1`,
      deliveryRecord.blobHash
    ).length > 0;
  const rejection = sieve.actions.find(
    (
      action
    ): action is Action & { type: "reject" | "ereject"; reason: string } =>
      action.type === "reject" || action.type === "ereject"
  );
  if (rejection) {
    if (envelope.retry) {
      onDiagnostic?.("retryReject");
    }
    return db.transaction(() => {
      commitSieveRun(db, store, deliveryRecord, settings, sieve, spam, now);
      unstored(db, store, deliveryRecord, now);
      return receipt(
        envelope.retry
          ? { ...facts, blobWasNew: false, outcome: "discard" }
          : {
              ...facts,
              blobWasNew: false,
              outcome: "reject",
              reason: rejection.reason,
            }
      );
    });
  }

  return db.transaction((): DeliverResult => {
    commitSieveRun(db, store, deliveryRecord, settings, sieve, spam, now);
    const discarded = sieve.actions.some((action) => action.type === "discard");
    const placement = discarded
      ? { aside: false, keywords: [], mailboxIds: [] }
      : deliveryPlacement(store, mailboxes, spam, sieve);
    const redirects = sieve.actions.some(
      (action) => action.type === "redirect"
    );
    let queued = 0;
    if (spam.band === "spam") {
      if (redirects && placement.mailboxIds.length === 0) {
        placement.mailboxIds = [store.mailboxIdByRole("junk")];
        placement.keywords = [
          ...new Set([...placement.keywords, ...spam.keywords]),
        ];
      }
    } else {
      queued = enqueueRedirects(db, deliveryRecord, settings, sieve, now);
    }
    if (placement.mailboxIds.length === 0) {
      if (queued === 0) {
        unstored(db, store, deliveryRecord, now);
      }
      return receipt({ ...facts, blobWasNew: false, outcome: "discard" });
    }
    // New mail moves EmailDelivery wherever it is filed, Junk and a fileinto Mailbox included
    // (RFC 8621 §1.5; docs/jmap-conformance.md item P3).
    const delivered = store.deliver(deliveryRecord, {
      ...placement,
      clampKeywords: true,
      duplicate,
      inbound: true,
    });
    if (delivered.isErr()) {
      return throwStoreError(delivered.error);
    }
    if (!delivered.value.created) {
      return receipt({
        emailId: delivered.value.emailId,
        outcome: "duplicate",
      });
    }
    if (spam.band === "clean") {
      enqueueVacations(
        db,
        store,
        deliveryRecord,
        envelope,
        settings,
        sieve,
        now
      );
      enqueueItip(db, deliveryRecord, placement, now);
    }
    return receipt({
      ...facts,
      blobWasNew: !knownHash && queued === 0 && delivered.value.blobWasNew,
      emailId: delivered.value.emailId,
      outcome: "stored",
      threadId: delivered.value.threadId,
    });
  });
};

/**
 * The delivery id the outcome is recorded under, and what was read before the transaction: the spam
 * inputs, the active script (`peekActiveSieve`; read, recompiled and cached here when undefined)
 * and, for a script that tests `:mime :anychild`, every entity's header fields (`sievePartHeaders`).
 */
export interface DeliverMessageOptions extends SieveInputs {
  readonly deliveryId?: string | undefined;
  readonly inputs?: SpamInputs | undefined;
}

/**
 * Runs inbound policy and commits the Email and side-effect jobs synchronously.
 *
 * - Reject (or, on the retry path, the discard it becomes) and discard store nothing and always
 *   report `blobWasNew: false`; the object is left to the blob delete job (see `unstored`).
 * - A redirect is queued for the clean and suspicious bands, holding the object; without `:copy`
 *   nothing is stored and the result is a discard with `blobWasNew: false`. For the spam band the
 *   redirect is skipped and a message that would otherwise not be stored is kept in Junk.
 * - A delivery of a hash the delete job removed in the last day carries `repairBlob: true`.
 * - With a `deliveryId`, the outcome is recorded in the transaction that commits the delivery, and
 *   a repeat of that id returns the recorded outcome without running anything again.
 * - `inputs` are the ZIP listings and DQS answers read before the transaction (`spamInputs`).
 * - `script` is the active script as it was before the reads; a script activated meanwhile applies
 *   from the next delivery.
 */
export const deliverMessage = (
  db: Db,
  store: AccountStore,
  record: DeliveryRecord,
  envelope: InboundEnvelope,
  settings: AccountSettings,
  now: number,
  onDiagnostic?: OnDiagnostic,
  { deliveryId, inputs = {}, ...sieveInputs }: DeliverMessageOptions = {}
): DeliverResult => {
  const result =
    (deliveryId === undefined ? null : recordedDelivery(db, deliveryId)) ??
    deliverOutcome(
      db,
      store,
      record,
      envelope,
      settings,
      now,
      (outcome) => {
        if (deliveryId !== undefined) {
          db.run(
            "INSERT INTO do_delivery_receipts (deliveryId, resultJson, at) VALUES (?, ?, ?)",
            deliveryId,
            JSON.stringify(outcome),
            now
          );
        }
        return outcome;
      },
      onDiagnostic,
      inputs,
      sieveInputs
    );
  return recentlyDeleted(db, record.blobHash, now)
    ? { ...result, repairBlob: true }
    : result;
};
