import { distinctLinkDomains, textDomain } from "../urls";
import type { Link } from "../urls";
import { DEFAULT_WEIGHTS, NO_SIGNAL } from "../weights";
import type { SignalResult, SpamWeights } from "../weights";

/**
 * One `urlPerFinding` (+1) for each kind of finding, capped at `urlMax` (+3): link text
 * naming a different registrable domain than its href, a raw-IP link, more than
 * `urlMaxDomains` (20) distinct link domains, and a link host that cannot be registered
 * under the Public Suffix List.
 */
export const urlsSignal = (
  links: readonly Link[],
  weights: Readonly<SpamWeights> = DEFAULT_WEIGHTS
): SignalResult => {
  const findings: string[] = [];
  const mismatch = links.find((link) => {
    if (link.text === null) {
      return false;
    }
    const claimed = textDomain(link.text);
    return claimed !== null && claimed !== link.domain;
  });
  if (mismatch !== undefined) {
    findings.push(`link text names another domain than ${mismatch.host}`);
  }
  const ip = links.find((link) => link.isIp);
  if (ip !== undefined) {
    findings.push(`raw-IP link ${ip.host}`);
  }
  const domains = distinctLinkDomains(links).length;
  if (domains > weights.urlMaxDomains) {
    findings.push(`${domains} distinct link domains`);
  }
  const unregistrable = links.find(
    (link) => !link.isIp && link.domain === null
  );
  if (unregistrable !== undefined) {
    findings.push(`unregistrable link domain ${unregistrable.host}`);
  }
  if (findings.length === 0) {
    return NO_SIGNAL;
  }
  return {
    points: Math.min(weights.urlMax, findings.length * weights.urlPerFinding),
    reason: findings.join("; "),
  };
};
