import { recountThreadCounts } from "@cubby/store";
import type { Db } from "@cubby/store";

// Bulwark 1.16.0's label counts over the mailbox-query fixture: Trash and Junk, `$seen` and
// labels of every density, for the label-counts bench and the perf budgets.

/** Bulwark's default `emailKeywords`. */
const LABELS = ["red", "orange", "yellow", "green", "blue", "purple", "pink"];

/**
 * Trash takes every Email id % 20 = 0 and Junk every id % 20 = 10 (the fixture leaves those
 * without a Membership past id 10,001; below it they are moved, as the label rules require).
 * `$seen` on even ids; red on 2% of Emails, blue on 10%, green on 20, the rest on none.
 */
export const seedLabels = (db: Db) => {
  db.transaction(() => {
    for (const [role, rest] of [
      ["trash", 0],
      ["junk", 10],
    ] as const) {
      db.run(`DELETE FROM memberships WHERE emailId % 20 = ?`, rest);
      db.run(
        `INSERT INTO memberships (emailId, mailboxId, uid, deleted, addedChange)
         SELECT id, (SELECT id FROM mailboxes WHERE role = ?), id, 0, 1 FROM emails WHERE id % 20 = ?`,
        role,
        rest
      );
    }
    db.run(
      "INSERT INTO keywords (emailId, keyword) SELECT id, '$seen' FROM emails WHERE id % 2 = 0"
    );
    db.run(
      "INSERT INTO keywords (emailId, keyword) SELECT id, '$label:red' FROM emails WHERE id % 50 = 0 OR id % 50 = 7"
    );
    db.run(
      "INSERT INTO keywords (emailId, keyword) SELECT id, '$label:blue' FROM emails WHERE id % 10 = 3"
    );
    db.run(
      "INSERT INTO keywords (emailId, keyword) SELECT id, '$label:green' FROM emails WHERE id % (SELECT max(id) / 20 FROM emails) = 1"
    );
    // The fixture writes no Thread rows; Thread/get reads them.
    db.run(
      "INSERT OR IGNORE INTO threads (id, createdChange) SELECT DISTINCT threadId, 1 FROM emails"
    );
    db.run(
      `UPDATE mailboxes SET totalEmails = (SELECT count(*) FROM memberships WHERE mailboxId = mailboxes.id),
         unreadEmails = (SELECT count(*) FROM memberships m WHERE m.mailboxId = mailboxes.id
           AND NOT EXISTS (SELECT 1 FROM keywords k WHERE k.emailId = m.emailId AND k.keyword = '$seen'))`
    );
    recountThreadCounts(db);
  });
};

/** The 14 calls of one `getTagCounts` request, as Bulwark builds them. */
export const labelCalls = (trash: number, junk: number) =>
  LABELS.flatMap((label) => {
    const other = { inMailboxOtherThan: [String(trash), String(junk)] };
    const keyword = { hasKeyword: `$label:${label}` };
    return [
      {
        args: {
          calculateTotal: true,
          filter: { conditions: [keyword, other], operator: "AND" },
          limit: 1,
        },
        name: `${label} total`,
      },
      {
        args: {
          calculateTotal: true,
          filter: {
            conditions: [keyword, { notKeyword: "$seen" }, other],
            operator: "AND",
          },
          limit: 1,
        },
        name: `${label} unread`,
      },
    ];
  });
