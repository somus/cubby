import {
  ACCOUNT_SETTING_DEFAULTS,
  MAX_DELAYED_SEND_SECONDS,
} from "@cubby/store";

/**
 * The one reading of the `outbound.maxDelayedSendSeconds` server setting, shared by the Session
 * document and the Account settings snapshot: whole seconds up to a year, 0 turning delayed send
 * off, else 30 days. A value past a year is read as a year.
 */
export const maxDelayedSend = (settings: Record<string, unknown>): number => {
  const value = settings["outbound.maxDelayedSendSeconds"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, MAX_DELAYED_SEND_SECONDS)
    : ACCOUNT_SETTING_DEFAULTS.maxDelayedSendSeconds;
};

/**
 * The FUTURERELEASE EHLO arguments (RFC 4865 §3, the date-time per erratum 2040): the longest
 * interval and the latest release time. The time is rounded down to the UTC day, so a client that
 * keeps to it is never refused, and the Session `state` that hashes it changes once a day.
 */
export const futureReleaseArgs = (
  maxSeconds: number,
  now: number
): string[] => {
  const day = now - (now % 86_400_000);
  return [
    String(maxSeconds),
    new Date(day + maxSeconds * 1000).toISOString().replace(/\.\d{3}Z$/u, "Z"),
  ];
};
