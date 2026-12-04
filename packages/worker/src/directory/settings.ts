import type { DirectoryStore, JsonObject } from "@cubby/directory";
import type { SpamWeights } from "@cubby/spam";
import { ACCOUNT_SETTING_DEFAULTS } from "@cubby/store";

import type { AccountSettings } from "../contracts";
import { maxDelayedSend } from "../delayed-send";
import { maxSizeUpload } from "../upload-limit";
import { ALERT_WEBHOOK_KEY } from "./alert-webhook";
import {
  clampSetting,
  clampToBound,
  FREE_PLAN_SOFT_BYTES,
  quotaCeilingBytes,
  SPAM_WEIGHT_BOUNDS,
  SPAM_WEIGHT_PREFIX,
  UNDO_WINDOW_MAXIMUM_SECONDS,
} from "./settings-schema";
import type { ACCOUNT_NUMBER_SETTINGS } from "./settings-schema";

/**
 * Server settings whose values are secret: write-only through the admin API, redacted in PATCH
 * responses, `GET /admin/settings` and audit snapshots. One registry of their keys, so readers and
 * redaction cannot drift apart.
 */
const SECRET_SETTINGS = {
  alertWebhookUrl: ALERT_WEBHOOK_KEY,
  dqsResolver: "spam.dqsResolver",
  vapidPrivateJwk: "vapid.privateJwk",
} as const satisfies Record<string, string>;

const SECRET_KEYS: ReadonlySet<string> = new Set(
  Object.values(SECRET_SETTINGS)
);
/** Catches secrets added later under an unregistered key. */
const SECRET_PATTERN =
  /password|secret|token|webhook|privatekey|privatejwk|apikey|credential/iu;

export const isSecretSetting = (key: string): boolean =>
  SECRET_KEYS.has(key) || SECRET_PATTERN.test(key);

const REDACTED = "[write-only]";

/** Replaces secret values by a marker; a null (deleted) value stays null. */
export const redactSettings = <T>(
  entries: Record<string, T>
): Record<string, T | typeof REDACTED> =>
  Object.fromEntries(
    Object.entries(entries).map(([key, value]) => [
      key,
      isSecretSetting(key) && value !== null ? REDACTED : value,
    ])
  );

/** Every stored server setting, by key. */
export const settingsRecord = (
  store: DirectoryStore
): Record<string, unknown> =>
  Object.fromEntries(
    store.listSettings().map(({ key, value }) => [key, value])
  );

/** The configured value of a registered secret. */
export const secretSetting = (
  store: DirectoryStore,
  name: keyof typeof SECRET_SETTINGS
): string | undefined => {
  const value = store.getSetting(SECRET_SETTINGS[name]);
  return typeof value === "string" && value !== "" ? value : undefined;
};

/** The spam weights set as server settings, each clamped into its bound; unset ones are omitted. */
const spamWeights = (store: DirectoryStore): Partial<SpamWeights> =>
  Object.fromEntries(
    Object.entries(SPAM_WEIGHT_BOUNDS).flatMap(([name, bound]) => {
      const value = store.getSetting(`${SPAM_WEIGHT_PREFIX}${name}`);
      return typeof value === "number" && Number.isFinite(value)
        ? [[name, clampToBound(bound, value)]]
        : [];
    })
  );

/** The per-Account value, else the server's, else the default, clamped into its bound. */
const numberSetting = (
  store: DirectoryStore,
  accountSettings: JsonObject,
  key: keyof typeof ACCOUNT_NUMBER_SETTINGS,
  serverKey: string,
  fallback: number
): number => {
  const value = accountSettings[key] ?? store.getSetting(serverKey);
  return clampSetting(
    key,
    typeof value === "number" && Number.isFinite(value) ? value : fallback
  );
};

/**
 * An Account's quota limits from its already-read settings, so inbound recipient lookup reads only
 * the server settings involved rather than a whole settings snapshot.
 */
export const quotaLimits = (
  store: DirectoryStore,
  accountSettings: JsonObject
): { quotaHardBytes: number; quotaSoftBytes: number } => {
  const freePlan = store.getSetting("quota.freePlan") === true;
  const ceiling = quotaCeilingBytes(freePlan);
  const quotaSoftBytes = Math.min(
    ceiling,
    numberSetting(
      store,
      accountSettings,
      "quotaSoftBytes",
      "quota.softBytes",
      freePlan ? FREE_PLAN_SOFT_BYTES : ACCOUNT_SETTING_DEFAULTS.quotaSoftBytes
    )
  );
  // Never below the soft limit, whichever layers the two values came from.
  const quotaHardBytes = Math.max(
    quotaSoftBytes,
    Math.min(
      ceiling,
      numberSetting(
        store,
        accountSettings,
        "quotaHardBytes",
        "quota.hardBytes",
        Math.floor(quotaSoftBytes * 1.1)
      )
    )
  );
  return { quotaHardBytes, quotaSoftBytes };
};

export const settingsSnapshot = (
  store: DirectoryStore,
  accountId: string
): AccountSettings | null => {
  const found = store.getAccount(accountId);
  if (found.isErr()) {
    return null;
  }
  const account = found.value;
  const number = (
    key: keyof typeof ACCOUNT_NUMBER_SETTINGS,
    serverKey: string,
    fallback: number
  ): number => numberSetting(store, account.settings, key, serverKey, fallback);
  const server = (key: string, fallback: number): number => {
    const value = store.getSetting(key);
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : fallback;
  };
  const addresses = store.listAddresses({ accountId });
  const domains = new Set(addresses.map((address) => address.domainId));
  const thresholds = account.settings.spamThresholds;
  const spam =
    thresholds !== null &&
    typeof thresholds === "object" &&
    !Array.isArray(thresholds)
      ? thresholds
      : {};
  const { quotaHardBytes, quotaSoftBytes } = quotaLimits(
    store,
    account.settings
  );
  const spamBand =
    typeof spam.spam === "number"
      ? spam.spam
      : server("spam.spam", ACCOUNT_SETTING_DEFAULTS.spamThresholds.spam);
  const suspiciousBand =
    typeof spam.suspicious === "number"
      ? spam.suspicious
      : server(
          "spam.suspicious",
          ACCOUNT_SETTING_DEFAULTS.spamThresholds.suspicious
        );
  const undoWindowMaximum = Math.max(
    0,
    server("outbound.undoWindowMaximumSeconds", UNDO_WINDOW_MAXIMUM_SECONDS)
  );
  const configuredHost = store.getSetting("canonicalHost");
  const canonicalHost =
    typeof configuredHost === "string"
      ? configuredHost.replace(/^https?:\/\//u, "").replace(/\/+$/u, "")
      : "";
  const weights = spamWeights(store);
  const dqsResolver = secretSetting(store, "dqsResolver");
  return {
    addresses: addresses.map((address) => address.address),
    ...(canonicalHost === "" ? {} : { canonicalHost }),
    burstPerMinute: number(
      "burstPerMinute",
      "outbound.burstPerMinute",
      ACCOUNT_SETTING_DEFAULTS.burstPerMinute
    ),
    createdAt: account.createdAt,
    disabled: account.disabled,
    ...(dqsResolver === undefined ? {} : { dqsResolver }),
    hold: account.hold,
    // Inbound iMIP adds new invitations from known senders unless the Account says off (ADR 0032).
    itipAutoAdd: account.settings.itipAutoAdd !== false,
    junkRetentionDays: number(
      "junkRetentionDays",
      "retention.junkRetentionDays",
      ACCOUNT_SETTING_DEFAULTS.junkRetentionDays
    ),
    maxDelayedSendSeconds: maxDelayedSend({
      "outbound.maxDelayedSendSeconds": store.getSetting(
        "outbound.maxDelayedSendSeconds"
      ),
    }),
    maxSizeUpload: maxSizeUpload({
      maxSizeUpload: store.getSetting("maxSizeUpload"),
    }),
    newAccountBudgetPerDay: number(
      "outboundBudgetPerDay",
      "outbound.newAccountBudgetPerDay",
      ACCOUNT_SETTING_DEFAULTS.newAccountBudgetPerDay
    ),
    outboundBudgetPerDay: number(
      "outboundBudgetPerDay",
      "outbound.budgetPerDay",
      ACCOUNT_SETTING_DEFAULTS.outboundBudgetPerDay
    ),
    // Email Sending's events feed the send events unless the Operator says off.
    outboundEvents: store.getSetting("outbound.events") !== "off",
    quotaHardBytes,
    quotaSoftBytes,
    sendingDomains: store
      .listDomains()
      .filter((domain) => domains.has(domain.id) && domain.status === "ready")
      .map((domain) => domain.name),
    sendingSuspended: account.settings.sendingSuspended === true,
    shareLimit: number(
      "shareLimit",
      "shares.limit",
      ACCOUNT_SETTING_DEFAULTS.shareLimit
    ),
    // Object shares (ADR 0031) are on unless the Operator switched them off.
    sharingObjects: store.getSetting("sharing.objects") !== "off",
    // An inverted pair collapses the suspicious band rather than overlapping the spam band.
    spamThresholds: {
      spam: spamBand,
      suspicious: Math.min(suspiciousBand, spamBand),
    },
    ...(Object.keys(weights).length === 0 ? {} : { spamWeights: weights }),
    // Where floating times are read in a Calendar without a zone; none unless the Account sets one.
    ...(typeof account.settings.timeZone === "string"
      ? { timeZone: account.settings.timeZone }
      : {}),
    traceUntil: account.traceUntil,
    trashRetentionDays: number(
      "trashRetentionDays",
      "retention.trashRetentionDays",
      ACCOUNT_SETTING_DEFAULTS.trashRetentionDays
    ),
    undoWindowSeconds: Math.min(
      undoWindowMaximum,
      number(
        "undoWindowSeconds",
        "outbound.undoWindowSeconds",
        ACCOUNT_SETTING_DEFAULTS.undoWindowSeconds
      )
    ),
    // Always sent, so an Account records the current value before the next unsuspend raises it.
    unsuspendSeq:
      typeof account.settings.unsuspendSeq === "number" &&
      Number.isSafeInteger(account.settings.unsuspendSeq)
        ? account.settings.unsuspendSeq
        : 0,
  };
};
