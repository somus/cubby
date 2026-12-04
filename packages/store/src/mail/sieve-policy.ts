// What limits the Sieve notifications an Account sends (RFC 5435, RFC 5436; ADR 0026,
// docs/adr/0026-sieve-duplicate-enotify-and-vacation-seconds.md), whichever protocol queues one.

/** The most notifications an Account sends in an hour: RFC 5436 §5's example figure. */
export const NOTIFY_HOURLY_CAP = 30;
