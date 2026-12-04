// The reads behind a reverse blob lookup (JMAP Blob/lookup, RFC 9404 §4.3): the Emails stored
// under a message hash, their Threads and their Mailboxes. Read-only; a destroyed Email held for
// its grace period is no longer in `emails`, so it never matches.
import { chunk, IN_CHUNK, placeholders } from "@cubby/sql";
import type { Db } from "@cubby/sql";

export interface BlobEmail {
  id: number;
  blobHash: string;
  threadId: number;
  /** The stored body structure; null unless its hash was asked for with it. */
  bodyStructureJson: string | null;
}

/**
 * The Emails stored under any of `hashes`, through the emails_blob index. The body structure is
 * read only in a chunk that holds a hash of `withStructure`. Same bytes are normally one Email
 * (E1), but nothing makes the hash unique, so a hash may give several.
 */
export const emailsByBlobHash = (
  db: Db,
  hashes: readonly string[],
  withStructure: ReadonlySet<string>
): BlobEmail[] =>
  chunk(hashes, IN_CHUNK).flatMap((slice) =>
    db.exec<BlobEmail>(
      `SELECT id, blobHash, threadId, ${slice.some((h) => withStructure.has(h)) ? "bodyStructureJson" : "NULL AS bodyStructureJson"}
       FROM emails WHERE blobHash IN (${placeholders(slice.length)})`,
      ...slice
    )
  );

/** The Mailbox ids of each given Email, by Email id. */
export const mailboxIdsOfEmails = (
  db: Db,
  emailIds: readonly number[]
): Map<number, number[]> => {
  const out = new Map<number, number[]>();
  for (const slice of chunk(emailIds, IN_CHUNK)) {
    for (const row of db.exec<{ emailId: number; mailboxId: number }>(
      `SELECT emailId, mailboxId FROM memberships WHERE emailId IN (${placeholders(slice.length)})`,
      ...slice
    )) {
      const list = out.get(row.emailId);
      if (list) {
        list.push(row.mailboxId);
      } else {
        out.set(row.emailId, [row.mailboxId]);
      }
    }
  }
  return out;
};
