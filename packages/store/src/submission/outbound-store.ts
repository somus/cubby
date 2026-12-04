// The AccountStore's outbound accounting: sends, suppressed recipients, outbound risk and known
// contacts.
import { Panic } from "@cubby/result";

import { DAY_MS } from "../core/context";
import type { StoreContext } from "../core/context";

const OUTBOUND_RISK_BUCKET_MS = 60 * 60 * 1000;

export interface SuppressedRecipient {
  address: string;
  reason: string;
  until: number | null;
}

export const recordSend = (
  ctx: StoreContext,
  recipient: string,
  at: number = ctx.now()
): void => {
  ctx.db.transaction(() => {
    ctx.db.run(
      "INSERT INTO send_log (recipient, at, submissionId) VALUES (?, ?, NULL)",
      recipient.toLowerCase(),
      at
    );
  });
};

export const countRecentRecipients = (
  ctx: StoreContext,
  windowMs: number,
  now: number = ctx.now()
): number => {
  if (!Number.isSafeInteger(windowMs) || windowMs < 0) {
    return 0;
  }
  const [row] = ctx.db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM send_log WHERE at > ? AND at <= ?",
    now - windowMs,
    now
  );
  return row?.n ?? 0;
};

export const getSuppressedRecipient = (
  ctx: StoreContext,
  address: string
): SuppressedRecipient | null => {
  const [row] = ctx.db.exec<SuppressedRecipient>(
    `SELECT address, reason, "until" FROM suppressed_recipients
       WHERE address = ? AND ("until" IS NULL OR "until" > ?)`,
    address.toLowerCase(),
    ctx.now()
  );
  return row ?? null;
};

export const suppressRecipient = (
  ctx: StoreContext,
  address: string,
  reason: string,
  until: number | null
): void => {
  ctx.db.transaction(() => {
    ctx.db.run(
      `INSERT INTO suppressed_recipients AS s (address, reason, "until") VALUES (?, ?, ?)
         ON CONFLICT (address) DO UPDATE SET
           reason = CASE
             WHEN s."until" IS NULL THEN s.reason
             WHEN excluded."until" IS NULL OR excluded."until" >= s."until" THEN excluded.reason
             ELSE s.reason END,
           "until" = CASE
             WHEN s."until" IS NULL OR excluded."until" IS NULL THEN NULL
             ELSE max(s."until", excluded."until") END`,
      address.toLowerCase(),
      reason,
      until
    );
  });
};

export const readOutboundRisk = (
  ctx: StoreContext,
  windowMs: number = DAY_MS,
  now: number = ctx.now()
): number => {
  const [row] = ctx.db.exec<{ n: number | null }>(
    "SELECT sum(points) AS n FROM outbound_risk WHERE bucket > ? AND bucket <= ?",
    now - windowMs - OUTBOUND_RISK_BUCKET_MS,
    now
  );
  return row?.n ?? 0;
};

export const addOutboundRisk = (
  ctx: StoreContext,
  points: number,
  at: number = ctx.now()
): number => {
  if (!Number.isSafeInteger(points) || points < 0) {
    throw new Panic({
      message: "outbound risk points must be a non-negative integer",
    });
  }
  const bucket =
    Math.floor(at / OUTBOUND_RISK_BUCKET_MS) * OUTBOUND_RISK_BUCKET_MS;
  return ctx.db.transaction(() => {
    ctx.db.run(
      `INSERT INTO outbound_risk (bucket, points) VALUES (?, ?)
         ON CONFLICT (bucket) DO UPDATE SET points = points + excluded.points`,
      bucket,
      points
    );
    ctx.db.run(
      "DELETE FROM outbound_risk WHERE bucket <= ?",
      at - DAY_MS - OUTBOUND_RISK_BUCKET_MS
    );
    return readOutboundRisk(ctx, DAY_MS, at);
  });
};

export const recordContact = (
  ctx: StoreContext,
  address: string,
  at: number = ctx.now()
): void => {
  const normalized = address.toLowerCase();
  ctx.db.transaction(() => {
    ctx.db.run(
      `INSERT INTO contacts (address, domain, lastSeen, source, firstSeen)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (address) DO NOTHING`,
      normalized,
      normalized.slice(normalized.lastIndexOf("@") + 1),
      at,
      "sent",
      at
    );
  });
};

export const hasContact = (ctx: StoreContext, address: string): boolean =>
  ctx.db.exec("SELECT 1 FROM contacts WHERE address = ?", address.toLowerCase())
    .length > 0;

export const knowsAddress = (ctx: StoreContext, address: string): boolean => {
  const lower = address.toLowerCase();
  return (
    ctx.db.exec(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM contacts WHERE address = ?)
           OR EXISTS (SELECT 1 FROM card_emails WHERE address = ?)`,
      lower,
      lower
    ).length > 0
  );
};

export const hasContactDomain = (ctx: StoreContext, domain: string): boolean =>
  ctx.db.exec("SELECT 1 FROM contacts WHERE domain = ? LIMIT 1", domain)
    .length > 0;

export const countContactsSince = (ctx: StoreContext, since: number): number =>
  ctx.db.exec<{ n: number }>(
    "SELECT count(*) AS n FROM contacts WHERE firstSeen >= ?",
    since
  )[0]?.n ?? 0;
