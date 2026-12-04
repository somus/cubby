// The AccountStore's Account-wide operations: initialization, settings, quota and uploads.
import { InvalidProperties, OverQuota, Panic, Result } from "@cubby/result";
import { IN_CHUNK, chunk, placeholders } from "@cubby/sql";

import { DEFAULT_CALENDAR_NAME, insertCalendar } from "../calendars/calendars";
import {
  DEFAULT_BOOK_NAME,
  insertAddressBook,
} from "../contacts/address-books";
import { ROLE_MAILBOXES, ROLE_NAMES } from "../mail/mailbox-rules";
import { DEFAULT_MAX_DELAYED_SEND_SECONDS } from "../submission/submission-hold";
import { DAY_MS } from "./context";
import type { StoreContext } from "./context";
import {
  CALENDARS_SCHEMA_VERSION,
  CONTACTS_SCHEMA_VERSION,
  schemaVersion,
} from "./migrations";
import { mutate, optionalMeta } from "./transaction";
import { readMeta, writeMeta } from "./tx";
import type { QuotaCheck } from "./tx";

export const isUnsignedInt = (n: number): boolean =>
  Number.isSafeInteger(n) && n >= 0;

const UPLOAD_TTL_MS = DAY_MS;

export interface AccountSettings {
  /** Canonical API host, e.g. mail.example.com, from Directory settings. */
  canonicalHost?: string;
  hold: boolean;
  traceUntil: number | null;
  sendingSuspended: boolean;
  quotaSoftBytes: number;
  quotaHardBytes: number;
  undoWindowSeconds: number;
  /**
   * The longest FUTURERELEASE hold, in seconds (the Operator's `outbound.maxDelayedSendSeconds`,
   * RFC 8621 `maxDelayedSend`); 0 when delayed send is off. The default until a push carries it.
   */
  maxDelayedSendSeconds?: number;
  /** The daily recipient budget once the Account is 7 days old. */
  outboundBudgetPerDay: number;
  /** The daily recipient budget while the Account is younger than 7 days. */
  newAccountBudgetPerDay?: number;
  /** When the Account was created (epoch ms), which decides between the two budgets. */
  createdAt?: number;
  burstPerMinute: number;
  shareLimit: number;
  trashRetentionDays: number;
  junkRetentionDays: number;
  spamThresholds: { suspicious: number; spam: number };
  /** Lowercased Addresses of the Account, for Identity validation and vacation From selection. */
  addresses: string[];
  /** Domains of those Addresses that are `ready` for Email Sending. */
  sendingDomains: string[];
  disabled: boolean;
  /**
   * Whether Users may share this Account's collections (the Operator's `sharing.objects`, ADR 0031); on
   * when left out. Off, `mayShare` is false and `shareWith` writes are refused; shares stay.
   */
  sharingObjects?: boolean;
  /**
   * Whether a received invitation (iMIP REQUEST) from a known sender is added to the default
   * Calendar (ADR 0032); on when left out. Off, a new invitation stays an Email for the client.
   */
  itipAutoAdd?: boolean;
  /**
   * Whether Email Sending's event subscription feeds the send events (the Operator's
   * `outbound.events`); on when left out. Off, an SMTP Submission's NOTIFY=SUCCESS DSN is filed when
   * Email Sending accepts the recipient, as no `delivered` event will come.
   */
  outboundEvents?: boolean;
  /**
   * The Account's time zone, an IANA name: where floating times are read in a Calendar that has no
   * zone of its own, and a Personal Account owner's Principal `timeZone`. None when left out.
   */
  timeZone?: string;
}

/**
 * Account setting defaults: what an Account uses before its first settings push, and what the
 * Directory's snapshot falls back to when neither the Account nor the server sets a value. One
 * source, so the two cannot drift apart.
 */
export const ACCOUNT_SETTING_DEFAULTS = {
  burstPerMinute: 20,
  junkRetentionDays: 30,
  maxDelayedSendSeconds: DEFAULT_MAX_DELAYED_SEND_SECONDS,
  newAccountBudgetPerDay: 100,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 5_500_000_000,
  quotaSoftBytes: 5_000_000_000,
  shareLimit: 500,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
} as const;

const DEFAULT_SETTINGS: AccountSettings = {
  addresses: [],
  burstPerMinute: ACCOUNT_SETTING_DEFAULTS.burstPerMinute,
  disabled: false,
  hold: false,
  junkRetentionDays: ACCOUNT_SETTING_DEFAULTS.junkRetentionDays,
  maxDelayedSendSeconds: ACCOUNT_SETTING_DEFAULTS.maxDelayedSendSeconds,
  outboundBudgetPerDay: ACCOUNT_SETTING_DEFAULTS.outboundBudgetPerDay,
  quotaHardBytes: ACCOUNT_SETTING_DEFAULTS.quotaHardBytes,
  quotaSoftBytes: ACCOUNT_SETTING_DEFAULTS.quotaSoftBytes,
  sendingDomains: [],
  sendingSuspended: false,
  shareLimit: ACCOUNT_SETTING_DEFAULTS.shareLimit,
  spamThresholds: { ...ACCOUNT_SETTING_DEFAULTS.spamThresholds },
  traceUntil: null,
  trashRetentionDays: ACCOUNT_SETTING_DEFAULTS.trashRetentionDays,
  undoWindowSeconds: ACCOUNT_SETTING_DEFAULTS.undoWindowSeconds,
};

export interface Usage {
  usedBytes: number;
  pendingReleaseBytes: number;
}

/**
 * The soft-limit check of a batch of creations (Email/import). `fits(size)` answers whether `size`
 * more bytes stay within the limit; `add(size)` counts bytes a creation added to `used_bytes`.
 */
export interface QuotaBudget {
  fits: (size: number) => boolean;
  add: (size: number) => void;
}

export const initialize = (ctx: StoreContext, accountId: string): void => {
  mutate(ctx, (tx) => {
    const [existing] = ctx.db.exec<{ n: number }>(
      "SELECT count(*) AS n FROM mailboxes WHERE role IS NOT NULL"
    );
    if ((existing?.n ?? 0) > 0) {
      return Result.ok();
    }
    writeMeta(ctx.db, "account_id", accountId);
    const changeId = tx.changeId();
    for (const [index, role] of ROLE_MAILBOXES.entries()) {
      const [row] = ctx.db.exec<{ id: number }>(
        `INSERT INTO mailboxes (name, role, sortOrder, isSubscribed, uidValidity, uidNext, createdChange, updatedChange)
           VALUES (?, ?, ?, 1, ?, 1, ?, ?) RETURNING id`,
        ROLE_NAMES[role],
        role,
        index + 1,
        changeId,
        changeId,
        changeId
      );
      if (!row) {
        throw new Panic({ message: "insert returned no id" });
      }
      tx.record("Mailbox", row.id, "created");
    }
    // A store left before v17 (upgrade tests stop migrations early) gets its book from v17.
    if (schemaVersion(ctx.db) >= CONTACTS_SCHEMA_VERSION) {
      const book = insertAddressBook(
        ctx.db,
        changeId,
        { name: DEFAULT_BOOK_NAME },
        true
      ).unwrap();
      tx.record("AddressBook", book, "created");
    }
    // Likewise a store left before v20 gets its Calendar from v20.
    if (schemaVersion(ctx.db) >= CALENDARS_SCHEMA_VERSION) {
      const calendar = insertCalendar(
        ctx.db,
        changeId,
        { name: DEFAULT_CALENDAR_NAME },
        true
      ).unwrap();
      tx.record("Calendar", calendar, "created");
    }
    return Result.ok();
  });
};

/** This Account's id, as `initialize` recorded it; null in a store made without one. */
export const accountIdOf = (ctx: StoreContext): string | null => {
  const [row] = ctx.db.exec<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'account_id'"
  );
  return row ? String(row.value) : null;
};

export const readSettings = (ctx: StoreContext): AccountSettings => {
  const [row] = ctx.db.exec<{ value: unknown }>(
    "SELECT value FROM meta WHERE key = 'settings_json'"
  );
  if (!row || typeof row.value !== "string") {
    return structuredClone(DEFAULT_SETTINGS);
  }
  const value = JSON.parse(row.value) as Partial<AccountSettings>;
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    ...value,
    addresses: value.addresses ?? [],
    sendingDomains: value.sendingDomains ?? [],
    spamThresholds: {
      ...DEFAULT_SETTINGS.spamThresholds,
      ...value.spamThresholds,
    },
  };
};

export const writeSettings = (
  ctx: StoreContext,
  settings: AccountSettings
): void => {
  mutate(ctx, (tx): Result<void, never> => {
    const before = readSettings(ctx);
    writeMeta(ctx.db, "settings_json", JSON.stringify(settings));
    writeMeta(ctx.db, "trash_retention_days", settings.trashRetentionDays);
    writeMeta(ctx.db, "junk_retention_days", settings.junkRetentionDays);
    writeMeta(ctx.db, "sending_suspended", Number(settings.sendingSuspended));
    if (
      before.quotaSoftBytes !== settings.quotaSoftBytes ||
      before.quotaHardBytes !== settings.quotaHardBytes
    ) {
      writeMeta(ctx.db, "quota_limits_change", tx.changeId());
      tx.record("Quota", "storage", "updated");
    }
    return Result.ok();
  }).unwrap();
};

export const quotaLimitsChangedSince = (
  ctx: StoreContext,
  since: number
): boolean => optionalMeta(ctx.db, "quota_limits_change") > since;

export const usedBytes = (ctx: StoreContext): number =>
  readMeta(ctx.db, "used_bytes") + ctx.databaseSize();

export const usage = (ctx: StoreContext): Usage => {
  const [pending] = ctx.db.exec<{ n: number | null }>(
    // A hash is pending release only when every root (Email, Submission, Sieve) is at zero refs.
    `SELECT sum(size) AS n FROM (
         SELECT hash, max(size) AS size FROM (
         SELECT hash, size FROM blobs WHERE deleteAfter IS NOT NULL
         UNION ALL
         SELECT hash, size FROM submission_blobs WHERE deleteAfter IS NOT NULL
         UNION ALL
         SELECT hash, size FROM sieve_blobs WHERE deleteAfter IS NOT NULL
         ) p
         WHERE NOT EXISTS (SELECT 1 FROM blobs r WHERE r.hash = p.hash AND r.refcount > 0)
           AND NOT EXISTS (SELECT 1 FROM submission_blobs r WHERE r.hash = p.hash AND r.refcount > 0)
           AND NOT EXISTS (SELECT 1 FROM sieve_blobs r WHERE r.hash = p.hash AND r.refcount > 0)
         GROUP BY hash
       )`
  );
  return {
    pendingReleaseBytes: pending?.n ?? 0,
    usedBytes: usedBytes(ctx),
  };
};

export const contentQuota = (ctx: StoreContext): QuotaCheck => {
  let room: number | null = null;
  return (bytes) => {
    if (room === null) {
      const [row] = ctx.db.exec<{ soft: number | null; used: number }>(
        `SELECT (SELECT value ->> '$.quotaSoftBytes' FROM meta WHERE key = 'settings_json') AS soft,
             (SELECT value FROM meta WHERE key = 'used_bytes') AS used`
      );
      room =
        (row?.soft ?? DEFAULT_SETTINGS.quotaSoftBytes) -
        (Number(row?.used ?? 0) + ctx.databaseSize());
    }
    if (bytes > room) {
      return Result.err(
        new OverQuota({ description: "storage quota exceeded" })
      );
    }
    room -= bytes;
    return Result.ok();
  };
};

export const quotaBudget = (ctx: StoreContext): QuotaBudget => {
  const limit = readSettings(ctx).quotaSoftBytes;
  let counted = readMeta(ctx.db, "used_bytes");
  return {
    add: (size) => {
      counted += size;
    },
    fits: (size) => counted + ctx.databaseSize() + size <= limit,
  };
};

export const recordUpload = (
  ctx: StoreContext,
  input: {
    blobId: string;
    size: number;
    sha256: string;
    expiresAt?: number;
  }
): Result<void, InvalidProperties | OverQuota> =>
  mutate(ctx, (tx): Result<void, InvalidProperties | OverQuota> => {
    if (
      input.blobId.length === 0 ||
      input.sha256.length === 0 ||
      !isUnsignedInt(input.size)
    ) {
      return Result.err(
        new InvalidProperties({ properties: ["blobId", "size", "sha256"] })
      );
    }
    const expiresAt = input.expiresAt ?? tx.now + UPLOAD_TTL_MS;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= tx.now) {
      return Result.err(new InvalidProperties({ properties: ["expiresAt"] }));
    }
    const [existing] = ctx.db.exec<{ size: number }>(
      "SELECT size FROM uploads WHERE blobId = ?",
      input.blobId
    );
    const delta = input.size - (existing?.size ?? 0);
    if (usedBytes(ctx) + delta > readSettings(ctx).quotaSoftBytes) {
      return Result.err(
        new OverQuota({ description: "storage quota exceeded" })
      );
    }
    ctx.db.run(
      `INSERT INTO uploads (blobId, size, sha256, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (blobId) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256,
           createdAt = excluded.createdAt, expiresAt = excluded.expiresAt`,
      input.blobId,
      input.size,
      input.sha256,
      tx.now,
      expiresAt
    );
    tx.usedBytesDelta += delta;
    return Result.ok();
  });

export const upload = (
  ctx: StoreContext,
  blobId: string,
  now: number = ctx.now()
): { size: number; sha256: string } | null => {
  const [row] = ctx.db.exec<{ size: number; sha256: string }>(
    "SELECT size, sha256 FROM uploads WHERE blobId = ? AND expiresAt > ?",
    blobId,
    now
  );
  return row ? { sha256: row.sha256, size: row.size } : null;
};

export const expireUpload = (ctx: StoreContext, blobId: string): void => {
  ctx.db.run(
    "UPDATE uploads SET expiresAt = min(expiresAt, ?) WHERE blobId = ?",
    ctx.now(),
    blobId
  );
};

export const expireUploads = (
  ctx: StoreContext,
  ids: readonly string[],
  now: number = ctx.now()
): string[] =>
  mutate(ctx, (tx): Result<string[], never> => {
    const rows = ctx.db.exec<{ blobId: string; size: number }>(
      "SELECT blobId, size FROM uploads WHERE blobId IN (SELECT value FROM json_each(?)) AND expiresAt <= ? ORDER BY blobId",
      JSON.stringify(ids),
      now
    );
    if (rows.length === 0) {
      return Result.ok([]);
    }
    for (const slice of chunk(rows, IN_CHUNK)) {
      ctx.db.run(
        `DELETE FROM uploads WHERE blobId IN (${placeholders(slice.length)})`,
        ...slice.map((row) => row.blobId)
      );
    }
    tx.usedBytesDelta -= rows.reduce((sum, row) => sum + row.size, 0);
    return Result.ok(rows.map((row) => row.blobId));
  }).unwrap();
