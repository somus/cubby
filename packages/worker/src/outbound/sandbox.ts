// The outbound sandbox: with `OUTBOUND_RECIPIENT_SCOPE` set, as on
// staging, the Worker refuses every recipient whose domain is not one of the Directory's Domains
// before any send, so a test run cannot deliver mail anywhere else. Production leaves it unset.
// Any send may also go to the exact addresses of the `OUTBOUND_TEST_RECIPIENTS` secret, for live
// interop tests; alert mail may also go to those of the `OUTBOUND_ALERT_RECIPIENTS` secret.
// The `send_email` binding's `destination_address` and `allowed_destination_addresses` are not
// used: they list exact verified addresses, which cannot name a run's fresh test Users.
import type { Env } from "../env";

/**
 * Whether the sandbox is on. `own-domains` is the one documented value; any other non-empty value
 * also turns it on, so a mistyped value fails closed.
 */
export const outboundSandboxed = (
  env: Pick<Env, "OUTBOUND_RECIPIENT_SCOPE">
): boolean => (env.OUTBOUND_RECIPIENT_SCOPE ?? "").trim() !== "";

/**
 * Whether the sandbox lets mail go to the recipient: its domain is one of `domains` (lowercased
 * Domain names), or it is one of `addresses` exactly.
 */
export const sandboxAllows = (
  domains: ReadonlySet<string>,
  addresses: ReadonlySet<string>,
  recipient: string
): boolean =>
  domains.has(recipient.slice(recipient.lastIndexOf("@") + 1).toLowerCase()) ||
  addresses.has(recipient.toLowerCase());

/** A secret's comma separated exact addresses, lowercased. Empty when unset. */
const addressList = (value: string | undefined): ReadonlySet<string> =>
  new Set(
    (value ?? "")
      .split(",")
      .map((address) => address.trim().toLowerCase())
      .filter((address) => address !== "")
  );

/**
 * The exact addresses any send (Submissions, iMIP, vacation replies, redirects, alert mail) may
 * also go to while the sandbox is on, from the `OUTBOUND_TEST_RECIPIENTS` secret.
 */
export const testAllowlist = (
  env: Pick<Env, "OUTBOUND_TEST_RECIPIENTS">
): ReadonlySet<string> => addressList(env.OUTBOUND_TEST_RECIPIENTS);

/**
 * The exact addresses Directory alert mail alone may also go to while the sandbox is on, from the
 * `OUTBOUND_ALERT_RECIPIENTS` secret. Ordinary sends never consult it.
 */
export const alertAllowlist = (
  env: Pick<Env, "OUTBOUND_ALERT_RECIPIENTS">
): ReadonlySet<string> => addressList(env.OUTBOUND_ALERT_RECIPIENTS);
