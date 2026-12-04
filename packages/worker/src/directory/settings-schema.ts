import { isTimeZoneId } from "@cubby/calendar";
import { PRINCIPAL_VISIBILITIES } from "@cubby/directory";
import type { DirectoryStore, JsonObject } from "@cubby/directory";
import type { SpamWeights } from "@cubby/spam";
import {
  ACCOUNT_SETTING_DEFAULTS,
  MAX_DELAYED_SEND_SECONDS,
} from "@cubby/store";

import { dqsResolverUrl } from "../dqs-resolver";
import {
  ALERT_WEBHOOK_EXPECTED,
  ALERT_WEBHOOK_KEY,
  validAlertWebhook,
} from "./alert-webhook";

/**
 * The typed settings schema: per-Account keys patched on `/admin/accounts/:id`, the server keys
 * patched on `/admin/settings` that the Worker reads as numbers, and their bounds. The admin API
 * validates writes with it and `settingsSnapshot` clamps what it reads, so a value written before
 * validation existed (or a merge of valid per-Account and server values) still yields a sane snapshot.
 */
interface NumberBound {
  /** Whole numbers only. */
  integer: boolean;
  min: number;
  /** The largest allowed value, when there is one. */
  max?: number;
}

const COUNT: NumberBound = { integer: true, min: 0 };
const POSITIVE: NumberBound = { integer: true, min: 1 };
const SCORE: NumberBound = { integer: false, min: Number.NEGATIVE_INFINITY };
const NON_NEGATIVE: NumberBound = { integer: false, min: 0 };
/**
 * The EventSource ping minimum. RFC 8620 §7.3: servers "MUST NOT have a minimum allowed value
 * higher than 30".
 */
const PING_MINIMUM: NumberBound = { integer: true, max: 30, min: 1 };

/** Free-plan defaults and the soft-limit ceilings. */
export const FREE_PLAN_SOFT_BYTES = 500_000_000;
export const quotaCeilingBytes = (freePlan: boolean): number =>
  freePlan ? 800_000_000 : 8_000_000_000;
export const UNDO_WINDOW_MAXIMUM_SECONDS = 300;
const SPAM_THRESHOLD_MINIMUM = 0;
const SPAM_THRESHOLD_MAXIMUM = 100;

/** Per-Account numeric settings, each with the server key that supplies its default. */
export const ACCOUNT_NUMBER_SETTINGS = {
  burstPerMinute: { bound: POSITIVE, server: "outbound.burstPerMinute" },
  junkRetentionDays: { bound: COUNT, server: "retention.junkRetentionDays" },
  outboundBudgetPerDay: { bound: COUNT, server: "outbound.budgetPerDay" },
  quotaHardBytes: { bound: COUNT, server: "quota.hardBytes" },
  quotaSoftBytes: { bound: COUNT, server: "quota.softBytes" },
  shareLimit: { bound: COUNT, server: "shares.limit" },
  trashRetentionDays: { bound: COUNT, server: "retention.trashRetentionDays" },
  undoWindowSeconds: { bound: COUNT, server: "outbound.undoWindowSeconds" },
} as const satisfies Record<string, { bound: NumberBound; server: string }>;

type AccountNumberKey = keyof typeof ACCOUNT_NUMBER_SETTINGS;

/** Account settings written only by their own actions (delete, hold, trace, suspension). */
const RESERVED_ACCOUNT_SETTINGS = new Set([
  "createdAt",
  "disabled",
  "hold",
  "sendingSuspended",
  "suspendedAt",
  "suspensionReason",
  "traceUntil",
  "unsuspendSeq",
]);

/**
 * Spam signal weights, one `spam.weights.<name>` server key per `SpamWeights`
 * field. Points may be negative; caps, ranges and the X-CF-SpamH-Score floor may not, and the
 * domain and document counts are whole numbers.
 */
export const SPAM_WEIGHT_BOUNDS = {
  authFail: SCORE,
  bayesMinDocs: COUNT,
  bayesRange: NON_NEGATIVE,
  cfSpamAbove: NON_NEGATIVE,
  cfSpamPerPoint: SCORE,
  contact: SCORE,
  dkimAligned: SCORE,
  dqsHit: SCORE,
  executableAttachment: SCORE,
  headerAnomaly: SCORE,
  headerMax: NON_NEGATIVE,
  lookalike: SCORE,
  urlMax: NON_NEGATIVE,
  urlMaxDomains: COUNT,
  urlPerFinding: SCORE,
} as const satisfies Record<keyof SpamWeights, NumberBound>;

export const SPAM_WEIGHT_PREFIX = "spam.weights.";

/** Server keys read as numbers, with their bounds. */
const SERVER_NUMBER_SETTINGS: Record<string, NumberBound> = {
  ...Object.fromEntries(
    Object.values(ACCOUNT_NUMBER_SETTINGS).map(({ bound, server }) => [
      server,
      bound,
    ])
  ),
  "grants.maxPerAccount": COUNT,
  "grants.maxPerUser": COUNT,
  "imap.maxConnections": POSITIVE,
  maxSizeUpload: POSITIVE,
  "outbound.domainPerDay": COUNT,
  // RFC 8621 maxDelayedSend: up to a year; 0 turns send later off.
  "outbound.maxDelayedSendSeconds": {
    integer: true,
    max: MAX_DELAYED_SEND_SECONDS,
    min: 0,
  },
  "outbound.newAccountBudgetPerDay": COUNT,
  "outbound.serverPerDay": COUNT,
  "outbound.undoWindowMaximumSeconds": COUNT,
  "push.maxConnections": POSITIVE,
  "push.maxSubscriptions": POSITIVE,
  "push.minPingSeconds": PING_MINIMUM,
  "retention.erasureDays": COUNT,
  "spam.spam": SCORE,
  "spam.suspicious": SCORE,
  "spam.thresholdMaximum": SCORE,
  "spam.thresholdMinimum": SCORE,
  ...Object.fromEntries(
    Object.entries(SPAM_WEIGHT_BOUNDS).map(([name, bound]) => [
      `${SPAM_WEIGHT_PREFIX}${name}`,
      bound,
    ])
  ),
};

const SERVER_BOOLEAN_SETTINGS = new Set([
  "imap.enabled",
  "quota.freePlan",
  "smtp.enabled",
]);

/** Whether a VAPID subject is a contact RFC 8292 accepts: a `mailto:` or `https:` URL. */
const vapidSubject = (value: string): boolean => {
  if (!URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  return (
    (url.protocol === "mailto:" && url.pathname.includes("@")) ||
    (url.protocol === "https:" && url.hostname !== "")
  );
};

/**
 * Whose free/busy a User may read without a Grant or a Calendar share (`availability.default`, the
 * `docs/jmap-conformance.md` item FB2): nobody's, the Users of their Domains, or every User they see.
 */
export const AVAILABILITY_DEFAULTS = ["none", "domain", "all"] as const;
export type AvailabilityDefault = (typeof AVAILABILITY_DEFAULTS)[number];
export const DEFAULT_AVAILABILITY: AvailabilityDefault = "domain";

/**
 * A DNS host name of two or more labels, as an SRV target or a client's server field takes it. The
 * last label has a letter, so an IPv4 literal is refused.
 */
const HOST_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;

/**
 * The host IMAP and SMTP clients connect to (ADR 0045), or null while `mail.host` is unset: until
 * the Operator names the public host, nothing advertises IMAP or SMTP, which the bridge alone
 * serves.
 */
export const mailHost = (settings: Record<string, unknown>): string | null => {
  const configured = settings["mail.host"];
  return typeof configured === "string" ? configured : null;
};

/** canonicalHost as a bare host name: no scheme, path or port. */
export const canonicalHostName = (
  settings: Record<string, unknown>
): string | null => {
  const configured = settings.canonicalHost;
  return typeof configured === "string"
    ? configured.replace(/^https?:\/\//u, "").replace(/[/:].*$/u, "")
    : null;
};

/** Server keys read as strings, with the check each value must pass and what it must be. */
const SERVER_STRING_SETTINGS: Record<
  string,
  { valid: (value: string) => boolean; expected: string }
> = {
  "availability.default": {
    expected: "none, domain or all",
    valid: (value) => AVAILABILITY_DEFAULTS.some((known) => known === value),
  },
  "mail.host": {
    expected: "a host name",
    valid: (value) => HOST_NAME.test(value),
  },
  // Whether Email Sending's event subscription feeds the send events; off, an SMTP Submission's
  // NOTIFY=SUCCESS DSN is filed at acceptance and doctor does not expect events.
  "outbound.events": {
    expected: "on or off",
    valid: (value) => value === "on" || value === "off",
  },
  "principals.visibility": {
    expected: "all, domain or none",
    valid: (value) => PRINCIPAL_VISIBILITIES.some((known) => known === value),
  },
  "push.vapidSubject": {
    expected: "a mailto: or https: URL",
    valid: vapidSubject,
  },
  // ADR 0031: Users may share their collections unless the Operator says off; shares made stay.
  "sharing.objects": {
    expected: "on or off",
    valid: (value) => value === "on" || value === "off",
  },
  [ALERT_WEBHOOK_KEY]: {
    expected: ALERT_WEBHOOK_EXPECTED,
    valid: validAlertWebhook,
  },
  "spam.dqsResolver": {
    expected: "an https: DoH URL without credentials, or a host name",
    valid: (value: string) => dqsResolverUrl(value) !== null,
  },
};

/** Server-key namespaces the schema owns: an unknown key in one of them is a typo and is refused. */
const TYPED_NAMESPACES = [
  "availability.",
  "grants.",
  "mail.",
  "outbound.",
  "principals.",
  "push.",
  "quota.",
  "retention.",
  "shares.",
  "spam.",
];

/** Keys that look like settings but are not; the message names the right one. */
const REFUSED_ALIASES: Record<string, string> = {
  maxSizeUploadBytes: "maxSizeUpload",
};

/** Secrets that are Worker secrets, never settings; the message names the secret. */
const REFUSED_SECRETS: Record<string, string> = {
  "dqs.key": "DQS_KEY",
  "spam.dqsKey": "DQS_KEY",
};

export interface SettingProblem {
  code: "invalidArguments" | "reservedSetting" | "unknownSetting";
  message: string;
}

const invalid = (message: string): SettingProblem => ({
  code: "invalidArguments",
  message,
});

/** Whether a value is a number inside its bound. */
const withinBound = (value: unknown, bound: NumberBound): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  (!bound.integer || Number.isSafeInteger(value)) &&
  value >= bound.min &&
  value <= (bound.max ?? Number.POSITIVE_INFINITY);

/** What a value outside `bound` must be, for the error message. */
const boundText = (bound: NumberBound): string => {
  if (bound.integer) {
    return bound.max === undefined
      ? `an integer of at least ${bound.min}`
      : `an integer from ${bound.min} to ${bound.max}`;
  }
  return Number.isFinite(bound.min)
    ? `a number of at least ${bound.min}`
    : "a finite number";
};

const numberProblem = (
  key: string,
  value: unknown,
  bound: NumberBound
): SettingProblem | null =>
  withinBound(value, bound)
    ? null
    : invalid(`${key} must be ${boundText(bound)}`);

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** The first finite number among `values`. */
const firstNumber = (...values: unknown[]): number | undefined => {
  for (const value of values) {
    const found = finite(value);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
};

/** A key's value after a patch: an absent key keeps `stored`, and a null removes the value. */
const merge = (body: JsonObject, key: string, stored: unknown): unknown =>
  key in body ? (body[key] ?? undefined) : stored;

/** Whether the patch writes any of `keys`, so a cross-key rule is checked only when it can change. */
const touches = (body: JsonObject, ...keys: string[]): boolean =>
  keys.some((key) => key in body);

const asObject = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Checks minimum <= suspicious < spam <= maximum, each read through `read` with its default. */
const thresholdsProblem = (
  read: (key: string) => unknown,
  suspicious?: unknown,
  spam?: unknown
): SettingProblem | null => {
  const lower =
    firstNumber(read("spam.thresholdMinimum")) ?? SPAM_THRESHOLD_MINIMUM;
  const upper =
    firstNumber(read("spam.thresholdMaximum")) ?? SPAM_THRESHOLD_MAXIMUM;
  const low =
    firstNumber(suspicious, read("spam.suspicious")) ??
    ACCOUNT_SETTING_DEFAULTS.spamThresholds.suspicious;
  const high =
    firstNumber(spam, read("spam.spam")) ??
    ACCOUNT_SETTING_DEFAULTS.spamThresholds.spam;
  return low < lower || high > upper || low >= high
    ? invalid(
        `spam thresholds must satisfy ${lower} <= suspicious < spam <= ${upper}`
      )
    : null;
};

/** Checks the hard quota limit is not below the soft one, when both are known. */
const quotaProblem = (
  soft: number | undefined,
  hard: number | undefined,
  message: string
): SettingProblem | null =>
  soft !== undefined && hard !== undefined && hard < soft
    ? invalid(message)
    : null;

const serverKeyProblem = (
  key: string,
  value: unknown
): SettingProblem | null => {
  const alias = REFUSED_ALIASES[key];
  if (alias !== undefined) {
    return {
      code: "unknownSetting",
      message: `${key} is not a setting; use ${alias}`,
    };
  }
  const secret = REFUSED_SECRETS[key];
  if (secret !== undefined) {
    return {
      code: "unknownSetting",
      message: `${key} is not a setting; set the ${secret} Worker secret instead`,
    };
  }
  if (value === null) {
    return null;
  }
  const bound = SERVER_NUMBER_SETTINGS[key];
  if (bound !== undefined) {
    return numberProblem(key, value, bound);
  }
  if (SERVER_BOOLEAN_SETTINGS.has(key)) {
    return typeof value === "boolean"
      ? null
      : invalid(`${key} must be a boolean`);
  }
  const text = SERVER_STRING_SETTINGS[key];
  if (text !== undefined) {
    return typeof value === "string" && text.valid(value)
      ? null
      : invalid(`${key} must be ${text.expected}`);
  }
  return TYPED_NAMESPACES.some((prefix) => key.startsWith(prefix))
    ? { code: "unknownSetting", message: `${key} is not a setting` }
    : null;
};

/** Validates a `PATCH /admin/settings` body against the stored settings it merges into. */
export const validateServerSettingsPatch = (
  store: DirectoryStore,
  body: JsonObject
): SettingProblem | null => {
  for (const [key, value] of Object.entries(body)) {
    const problem = serverKeyProblem(key, value);
    if (problem) {
      return problem;
    }
  }
  const read = (key: string) => merge(body, key, store.getSetting(key));
  const quota = touches(body, "quota.softBytes", "quota.hardBytes")
    ? quotaProblem(
        firstNumber(read("quota.softBytes")),
        firstNumber(read("quota.hardBytes")),
        "quota.hardBytes must be at least quota.softBytes"
      )
    : null;
  if (quota) {
    return quota;
  }
  if (
    touches(
      body,
      "outbound.undoWindowSeconds",
      "outbound.undoWindowMaximumSeconds"
    ) &&
    (firstNumber(read("outbound.undoWindowSeconds")) ?? 0) >
      (firstNumber(read("outbound.undoWindowMaximumSeconds")) ??
        UNDO_WINDOW_MAXIMUM_SECONDS)
  ) {
    return invalid(
      "outbound.undoWindowSeconds must not exceed outbound.undoWindowMaximumSeconds"
    );
  }
  return touches(
    body,
    "spam.spam",
    "spam.suspicious",
    "spam.thresholdMinimum",
    "spam.thresholdMaximum"
  )
    ? thresholdsProblem(read)
    : null;
};

/** A per-Account `spamThresholds` value: null, or finite `suspicious` and `spam` scores. */
const spamThresholdsProblem = (value: unknown): SettingProblem | null => {
  if (value === null) {
    return null;
  }
  const thresholds = asObject(value);
  return thresholds &&
    Object.keys(thresholds).length > 0 &&
    Object.entries(thresholds).every(
      ([name, score]) =>
        (name === "suspicious" || name === "spam") &&
        finite(score) !== undefined
    )
    ? null
    : invalid("spamThresholds accepts only finite suspicious and spam values");
};

/** Account settings that are neither a number nor an object: what a value must be, null clearing it. */
const ACCOUNT_TYPED_SETTINGS = new Map<
  string,
  { fits: (value: unknown) => boolean; message: string }
>([
  [
    "itipAutoAdd",
    {
      fits: (value) => typeof value === "boolean",
      message: "itipAutoAdd must be a boolean",
    },
  ],
  [
    "timeZone",
    {
      fits: isTimeZoneId,
      message: "timeZone must be an IANA time zone name",
    },
  ],
]);

const accountKeyProblem = (
  key: string,
  value: unknown
): SettingProblem | null => {
  if (RESERVED_ACCOUNT_SETTINGS.has(key)) {
    return {
      code: "reservedSetting",
      message: `${key} is set by its own Account action`,
    };
  }
  if (key === "spamThresholds") {
    return spamThresholdsProblem(value);
  }
  const typed = ACCOUNT_TYPED_SETTINGS.get(key);
  if (typed !== undefined) {
    return value === null || typed.fits(value) ? null : invalid(typed.message);
  }
  if (!(key in ACCOUNT_NUMBER_SETTINGS)) {
    return {
      code: "unknownSetting",
      message: `${key} is not an Account setting`,
    };
  }
  return value === null
    ? null
    : numberProblem(
        key,
        value,
        ACCOUNT_NUMBER_SETTINGS[key as AccountNumberKey].bound
      );
};

/**
 * Validates the settings part of a `PATCH /admin/accounts/:id` body (without `displayName`) against
 * the Account's stored settings and the server settings it falls back to.
 */
export const validateAccountSettingsPatch = (
  store: DirectoryStore,
  current: JsonObject,
  body: JsonObject
): SettingProblem | null => {
  for (const [key, value] of Object.entries(body)) {
    const problem = accountKeyProblem(key, value);
    if (problem) {
      return problem;
    }
  }
  const after = (key: AccountNumberKey): number | undefined =>
    firstNumber(
      merge(body, key, current[key]),
      store.getSetting(ACCOUNT_NUMBER_SETTINGS[key].server)
    );
  const quota = touches(body, "quotaSoftBytes", "quotaHardBytes")
    ? quotaProblem(
        after("quotaSoftBytes"),
        after("quotaHardBytes"),
        "quotaHardBytes must be at least quotaSoftBytes"
      )
    : null;
  if (quota) {
    return quota;
  }
  const maximum =
    firstNumber(store.getSetting("outbound.undoWindowMaximumSeconds")) ??
    UNDO_WINDOW_MAXIMUM_SECONDS;
  if (
    touches(body, "undoWindowSeconds") &&
    (after("undoWindowSeconds") ?? 0) > maximum
  ) {
    return invalid(
      `undoWindowSeconds must not exceed the server maximum of ${maximum}`
    );
  }
  const thresholds = asObject(body.spamThresholds);
  if (!thresholds) {
    return null;
  }
  const merged = { ...asObject(current.spamThresholds), ...thresholds };
  return thresholdsProblem(
    (key) => store.getSetting(key),
    merged.suspicious,
    merged.spam
  );
};

/** Clamps a number into a bound: a fraction rounds down, a low value rises, a high one falls. */
export const clampToBound = (bound: NumberBound, value: number): number =>
  Math.min(
    bound.max ?? Number.POSITIVE_INFINITY,
    Math.max(bound.min, bound.integer ? Math.floor(value) : value)
  );

/** Clamps a number read from settings into its bound: a fraction rounds down, a low value rises. */
export const clampSetting = (key: AccountNumberKey, value: number): number =>
  clampToBound(ACCOUNT_NUMBER_SETTINGS[key].bound, value);
