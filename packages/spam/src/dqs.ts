import type { DeliveryRecord } from "@cubby/model";

import { registrableDomain as registrable } from "./domains";
import { linksOf, senderDomainOf } from "./message";

/** URL domains looked up per message, besides the sender domain. */
export const MAX_DQS_URL_DOMAINS = 5;

/** Up to 5 distinct registrable URL domains in the order they appear, other than `skip`. */
const urlDomains = (record: DeliveryRecord, skip: string | null): string[] => {
  const domains = new Set<string>();
  for (const link of linksOf(record)) {
    if (domains.size >= MAX_DQS_URL_DOMAINS) {
      break;
    }
    if (link.domain !== null && link.domain !== skip) {
      domains.add(link.domain);
    }
  }
  return [...domains];
};

/**
 * Domains the caller looks up in the Spamhaus DBL and ZRD zones before scoring: the
 * sender's registrable domain, then up to 5 distinct registrable URL domains in the
 * order they appear. ASCII (`xn--`) form, ready for DNS. IP links are skipped.
 */
export const dqsTargets = (record: DeliveryRecord): string[] => {
  const sender = senderDomainOf(record);
  const senderRegistrable =
    sender === null ? null : (registrable(sender) ?? sender);
  return [
    ...(senderRegistrable === null ? [] : [senderRegistrable]),
    ...urlDomains(record, senderRegistrable),
  ];
};

/**
 * Domains looked up for an outgoing message: only its link domains, up to 5, since the sender
 * is one of the server's own Domains.
 */
export const dqsLinkTargets = (record: DeliveryRecord): string[] =>
  urlDomains(record, null);
