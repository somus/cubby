// Blob/lookup (RFC 9404 §4.3): the Emails, Threads and Mailboxes that reference each blobId. An
// Email references its message blob `b<hash>` and the blobId of each of its parts; a Thread or a
// Mailbox references what its Emails do.
import { decodePartBlobId, encodePartBlobId } from "@cubby/mime";
import type { BodyPart } from "@cubby/model";
import { Result } from "@cubby/result";
import { emailsByBlobHash, mailboxIdsOfEmails } from "@cubby/store";
import type { BlobEmail, Db } from "@cubby/store";
import { z } from "zod";

import { jmapError } from "../core/errors";
import type { Args, MethodContext, MethodResult } from "../core/types";
import { messageHash } from "./blob";
import { BlobId, Id, MAIL, parseArgs, tooManyIds } from "./common";
import { structureBlobIds } from "./email-render";

/** The types that can reference blobs, all defined by the Mail capability. */
type TypeName = "Email" | "Mailbox" | "Thread";
const TYPE_NAMES: ReadonlySet<string> = new Set<TypeName>([
  "Email",
  "Mailbox",
  "Thread",
]);

const LookupArgs = z.object({
  accountId: Id,
  ids: z.array(BlobId),
  typeNames: z.array(z.string()),
});

/** The stored message a blobId names, and whether it names one of its parts. */
interface Target {
  hash: string;
  part: boolean;
}

/**
 * What a blobId can match. "none" for an Upload or Share, which no Email references; null for an
 * id that is no blobId at all.
 */
const classify = (id: string): Target | "none" | null => {
  const hash = messageHash(id);
  if (hash !== null) {
    return { hash, part: false };
  }
  const part = decodePartBlobId(id);
  if (part) {
    return { hash: part.hash, part: true };
  }
  return /^[us]/u.test(id) ? "none" : null;
};

/**
 * The Emails referencing each target: every Email stored under a message hash, and for a part
 * blobId only those with a part Email/get shows under that blobId (`structureBlobIds`).
 */
const matchEmails = (
  db: Db,
  targets: ReadonlyMap<string, Target>
): Map<string, BlobEmail[]> => {
  const all = [...targets.values()];
  const partHashes = new Set(all.filter((t) => t.part).map((t) => t.hash));
  const byHash = new Map<string, BlobEmail[]>();
  for (const email of emailsByBlobHash(
    db,
    [...new Set(all.map((t) => t.hash))],
    partHashes
  )) {
    const list = byHash.get(email.blobHash);
    if (list) {
      list.push(email);
    } else {
      byHash.set(email.blobHash, [email]);
    }
  }
  const partIds = new Map<number, Set<string>>();
  const showsPart = (email: BlobEmail, id: string): boolean => {
    let shown = partIds.get(email.id);
    if (!shown) {
      // A chunk holding a part target read its body structure.
      const structure = JSON.parse(
        email.bodyStructureJson as string
      ) as BodyPart;
      shown = new Set(
        structureBlobIds(structure, (p) => encodePartBlobId(email.blobHash, p))
      );
      partIds.set(email.id, shown);
    }
    return shown.has(id);
  };
  return new Map(
    [...targets].map(([id, target]) => [
      id,
      (byHash.get(target.hash) ?? []).filter(
        (email) => !target.part || showsPart(email, id)
      ),
    ])
  );
};

const ascending = (values: Iterable<number>): string[] =>
  [...new Set(values)].toSorted((a, b) => a - b).map(String);

export const blobLookup = (args: Args, ctx: MethodContext): MethodResult => {
  const parsed = parseArgs(LookupArgs, args);
  if (parsed.isErr()) {
    return parsed;
  }
  const tooMany = tooManyIds(parsed.value.ids, ctx.limits.maxObjectsInGet);
  if (tooMany.isErr()) {
    return tooMany;
  }
  const requested = [...new Set(parsed.value.typeNames)];
  const unknown = requested.find(
    (name) => !(TYPE_NAMES.has(name) && ctx.using?.has(MAIL))
  );
  if (unknown !== undefined) {
    return Result.err(
      jmapError("unknownDataType", `${unknown} cannot be looked up here`)
    );
  }
  const typeNames = requested as TypeName[];

  const ids = [...new Set(parsed.value.ids)];
  const kinds = new Map(ids.map((id) => [id, classify(id)]));
  const targets = new Map<string, Target>();
  for (const [id, kind] of kinds) {
    if (kind !== null && kind !== "none") {
      targets.set(id, kind);
    }
  }
  const matched = matchEmails(ctx.db, targets);
  const mailboxes = typeNames.includes("Mailbox")
    ? mailboxIdsOfEmails(ctx.db, [
        ...new Set([...matched.values()].flat().map((e) => e.id)),
      ])
    : new Map<number, number[]>();
  const idsOf: Record<TypeName, (emails: BlobEmail[]) => string[]> = {
    Email: (emails) => ascending(emails.map((e) => e.id)),
    Mailbox: (emails) =>
      ascending(emails.flatMap((e) => mailboxes.get(e.id) ?? [])),
    Thread: (emails) => ascending(emails.map((e) => e.threadId)),
  };
  const notFound = ids.filter((id) => kinds.get(id) === null);
  return Result.ok({
    accountId: ctx.accountId,
    list: ids
      .filter((id) => kinds.get(id) !== null)
      .map((id) => ({
        id,
        matchedIds: Object.fromEntries(
          typeNames.map((name) => [name, idsOf[name](matched.get(id) ?? [])])
        ),
      })),
    notFound: notFound.length > 0 ? notFound : null,
  });
};
