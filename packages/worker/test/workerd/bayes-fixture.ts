import { AccountStore, BAYES_TRAIN_JOB } from "@cubby/store";
import type { Db } from "@cubby/store";

import { trainEmail } from "../../src/account/bayes";
import { enqueue } from "../../src/account/persistence";

/** Distinct body words per Email, so each training touches about this many tokens. */
const WORDS = 300;

/**
 * A model of `tokens` rows, least recently updated first, and `emails` Emails trained as spam on
 * top of it (so the model is at its cap when it holds `BAYES_TOKEN_CAP` rows). Queues one
 * `bayes train` job that flips every one of those Emails to ham.
 */
export const seedBayesFlips = (db: Db, tokens: number, emails: number) => {
  const store = new AccountStore(db, { now: () => 1 });
  store.initialize("perf-bayes");
  db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO bayes_tokens (token, spamCount, hamCount, updatedAt)
     SELECT printf('body:seed%06d', i), 1 + i % 3, i % 2, i FROM n`,
    tokens
  );
  const inbox = store.mailboxIdByRole("inbox");
  const ids = Array.from({ length: emails }, (_, e) => {
    const text = Array.from({ length: WORDS }, (_word, w) => `e${e}w${w}`).join(
      " "
    );
    const { emailId } = store
      .deliver(
        {
          attachmentNames: [],
          attachmentParts: [],
          auth: null,
          bcc: [],
          blobHash: `bayes-${e}`,
          bodyStructure: {
            charset: "utf-8",
            cid: null,
            disposition: null,
            encoding: "7bit",
            language: null,
            length: text.length,
            location: null,
            name: null,
            offset: 0,
            partId: "1",
            size: text.length,
            subParts: null,
            type: "text/plain",
          },
          cc: [],
          envelopeFrom: "promo@spam.example",
          envelopeTo: "me@example.org",
          from: [{ email: "promo@spam.example", name: null }],
          ftsText: text,
          hasAttachment: false,
          headerBlock: "Subject: offer\r\n",
          headerTruncated: false,
          htmlBodyParts: [],
          inReplyTo: [],
          links: [],
          messageId: [`bayes-${e}@spam.example`],
          preview: "offer",
          receivedAt: "2026-10-21T00:00:00Z",
          references: [],
          replyTo: [],
          sentAt: null,
          size: 100 + text.length,
          subject: "offer",
          textBodyParts: ["1"],
          to: [{ email: "me@example.org", name: null }],
        },
        { keywords: [], mailboxIds: [inbox] }
      )
      .unwrap();
    trainEmail(db, store, Number(emailId), "spam", 2);
    return Number(emailId);
  });
  db.run("DELETE FROM jobs");
  enqueue(db, BAYES_TRAIN_JOB, 0, { pending: ids.map((id) => [id, "ham"]) });
};
