// Authentication summary from Cloudflare's Authentication-Results.
//
// Only the topmost Authentication-Results whose authserv-id is mx.cloudflare.net is
// trusted. Sender-supplied instances survive lower in the message and are ignored, which
// is why this reads the ordered header fields and never a merged Headers object:
// `message.headers.get("authentication-results")` returns every instance joined by commas.
//
// Observed on a deployed Worker, 2026-10-13: Cloudflare prepends, in this order, above the
// sender's headers, Received, ARC-Seal, ARC-Message-Signature, ARC-Authentication-Results
// (d=cloudflare-email.net, s=cf2024-1), Received-SPF, Authentication-Results and
// X-CF-SpamH-Score (0 to 5, undocumented). Its Authentication-Results reads
//   mx.cloudflare.net; dmarc=<result> header.from=<domain> policy.dmarc=<policy>;
//   spf=<result> (...) smtp.helo=<helo>; spf=<result> (...) smtp.mailfrom=<addr>;
//   arc=<result> smtp.remote-ip=<ip>

import type { AuthSummary } from "@cubby/model";

import { splitParams } from "./headers";
import type { HeaderField } from "./headers";

const TRUSTED_AUTHSERV_ID = "mx.cloudflare.net";

interface ResInfo {
  method: string;
  props: Map<string, string>;
  result: string;
}

// method[/version]=result followed by ptype.property=value pairs; comments are already gone.
const PAIR =
  /(?<key>[A-Za-z0-9_.-]+(?:\/[0-9]+)?)\s*=\s*(?<value>"(?:[^"\\]|\\.)*"|[^\s"]+)/gu;

const parseResInfo = (text: string): ResInfo | null => {
  const pairs = [...text.matchAll(PAIR)].map(
    (m) =>
      [
        (m.groups?.key ?? "").toLowerCase(),
        (m.groups?.value ?? "").replaceAll(/^"|"$/gu, ""),
      ] as const
  );
  const [first, ...rest] = pairs;
  if (!first) {
    return null;
  }
  return {
    method: first[0].replace(/\/.*$/u, ""),
    props: new Map(rest),
    result: first[1].toLowerCase(),
  };
};

const authservId = (value: string): string => {
  const [head = ""] = splitParams(value);
  return (head.trim().split(/\s+/u)[0] ?? "").toLowerCase();
};

// Fields Cloudflare prepends that may sit between its Authentication-Results and its
// X-CF-SpamH-Score. Observed on Email Routing, it prepends Received, ARC-Seal,
// ARC-Message-Signature, ARC-Authentication-Results, Received-SPF, Authentication-Results
// and X-CF-SpamH-Score in that order, the score although its docs no longer list it. A
// second Authentication-Results is never Cloudflare's: it adds exactly one.
const CLOUDFLARE_FIELDS: ReadonlySet<string> = new Set([
  "arc-authentication-results",
  "arc-message-signature",
  "arc-seal",
  "received",
  "received-spf",
  "x-cf-spamh-score",
]);
const SCORE = /^[0-5]$/u;
const CLOUDFLARE_RECEIVED = /\bby\s+cloudflare-email\.net\b/iu;

const isCloudflareField = (f: HeaderField): boolean =>
  f.name !== null &&
  CLOUDFLARE_FIELDS.has(f.name) &&
  (f.name !== "received" || CLOUDFLARE_RECEIVED.test(f.value));

/**
 * X-CF-SpamH-Score from the Cloudflare-prepended block only: after the trusted
 * Authentication-Results and before the first field Cloudflare does not add, where a
 * Received line counts as Cloudflare's only when stamped `by cloudflare-email.net`. A score
 * the sender wrote lower down is never read. Only a single digit 0 to 5 is accepted.
 */
const spamScore = (
  fields: readonly HeaderField[],
  trustedIndex: number
): number | null => {
  for (const f of fields.slice(trustedIndex + 1)) {
    if (!isCloudflareField(f)) {
      return null;
    }
    if (f.name === "x-cf-spamh-score") {
      return SCORE.test(f.value) ? Number(f.value) : null;
    }
  }
  return null;
};

const dkimDomainsOf = (passing: readonly ResInfo[]): string[] => {
  const domains = new Set<string>();
  for (const r of passing) {
    const d =
      r.props.get("header.d") ?? r.props.get("header.i")?.replace(/^.*@/u, "");
    if (d) {
      domains.add(d.toLowerCase());
    }
  }
  return [...domains];
};

/**
 * Builds the summary from the ordered top-level header fields. Returns null when no
 * trusted Authentication-Results is present (for example imported mail); X-CF-SpamH-Score
 * is then ignored too, since nothing shows that Cloudflare added it.
 */
export const parseAuth = (
  fields: readonly HeaderField[]
): AuthSummary | null => {
  const trustedIndex = fields.findIndex(
    (f) =>
      f.name === "authentication-results" &&
      authservId(f.value) === TRUSTED_AUTHSERV_ID
  );
  const trusted = fields[trustedIndex];
  if (!trusted) {
    return null;
  }
  const infos = splitParams(trusted.value)
    .slice(1)
    .map(parseResInfo)
    .filter((r): r is ResInfo => r !== null);

  const spfs = infos.filter((r) => r.method === "spf");
  const spf = spfs.find((r) => r.props.has("smtp.mailfrom")) ?? spfs[0];
  const dkims = infos.filter((r) => r.method === "dkim");
  const dkimPass = dkims.filter((r) => r.result === "pass");
  const dmarc = infos.find((r) => r.method === "dmarc");
  const remoteIp = infos
    .map((r) => r.props.get("smtp.remote-ip"))
    .find((ip) => ip !== undefined);

  return {
    cfSpamScore: spamScore(fields, trustedIndex),
    dkim: dkimPass.length > 0 ? "pass" : (dkims[0]?.result ?? null),
    dkimDomains: dkimDomainsOf(dkimPass),
    dmarc: dmarc?.result ?? null,
    dmarcFrom: dmarc?.props.get("header.from")?.toLowerCase() ?? null,
    dmarcPolicy: dmarc?.props.get("policy.dmarc")?.toLowerCase() ?? null,
    remoteIp: remoteIp ?? null,
    spf: spf?.result ?? null,
  };
};
