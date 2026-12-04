// Facts the signals read from a delivery record, derived once.
import type { BodyPart, DeliveryRecord } from "@cubby/model";

import { addressDomain } from "./domains";
import type { AttachmentInfo } from "./signals/attachments";
import { extractLinks } from "./urls";
import type { Link } from "./urls";

/** The first From address, lowercased; null when there is none. */
export const fromAddressOf = (record: DeliveryRecord): string | null =>
  record.from[0]?.email.toLowerCase() ?? null;

/** The From domain in ASCII form, falling back to the envelope sender. */
export const senderDomainOf = (record: DeliveryRecord): string | null => {
  const from = fromAddressOf(record);
  const domain = from === null ? null : addressDomain(from);
  if (domain !== null) {
    return domain;
  }
  return record.envelopeFrom === null
    ? null
    : addressDomain(record.envelopeFrom);
};

/** The parts of a body structure that hold content, not other parts. */
export const leaves = (part: BodyPart): BodyPart[] =>
  part.subParts === null ? [part] : part.subParts.flatMap(leaves);

/** Names and types of the attachment parts, plus any attachment names without a part. */
export const attachmentsOf = (record: DeliveryRecord): AttachmentInfo[] => {
  const ids = new Set(record.attachmentParts);
  const parts = leaves(record.bodyStructure)
    .filter((part) => part.partId !== null && ids.has(part.partId))
    .map((part) => ({ name: part.name, type: part.type.toLowerCase() }));
  const named = new Set(parts.map((part) => part.name));
  const extra = record.attachmentNames
    .filter((name) => !named.has(name))
    .map((name) => ({ name, type: "" }));
  return [...parts, ...extra];
};

/** The record's extracted links, plus bare URLs in the text body. */
export const linksOf = (record: DeliveryRecord): Link[] =>
  extractLinks({ links: record.links, text: record.ftsText });
