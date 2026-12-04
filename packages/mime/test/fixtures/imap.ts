// The JMAP view of a body structure: the tree without the IMAP fields the scanner adds with `imap`.
import type { BodyPart, DeliveryRecord } from "@cubby/model";

export const withoutImap = (part: BodyPart): BodyPart => {
  const out = { ...part, subParts: part.subParts?.map(withoutImap) ?? null };
  delete out.imap;
  return out;
};

export const recordWithoutImap = <T extends { record: DeliveryRecord }>(
  parsed: T
): T => ({
  ...parsed,
  record: {
    ...parsed.record,
    bodyStructure: withoutImap(parsed.record.bodyStructure),
  },
});
