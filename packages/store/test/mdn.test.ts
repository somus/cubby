// MDNs (ADR 0023): one per Email, none for junk, at most 50 an hour within the shared send budget,
// and the `$mdnsent` write, the send_log row, the record and the send job in one transaction.
import { describe, expect, test } from "vitest";

import { MDN_HOURLY_CAP } from "../src/submission/mdn-policy";
import { DAY, setup } from "./helpers";

const HOUR = 3_600_000;
const SET_MDNSENT = { keywords: { add: ["$MDNSent"] } };

/** The tag of a refusal, or "ok". */
const tagOf = (result: { isErr: () => boolean; error?: unknown }) =>
  result.isErr() ? (result.error as { _tag: string })._tag : "ok";

const context = () => {
  const harness = setup();
  const queue = (emailId: string, updateEmail: object = SET_MDNSENT) => {
    const result = harness.store.queueMdn({
      emailId,
      recipient: "Joe@Example.org",
      sendJob: { kind: "mdn", recipients: ["joe@example.org"] },
      updateEmail,
    });
    harness.sound();
    return result;
  };
  return { ...harness, queue };
};

describe("queueMdn", () => {
  test("sets $mdnsent as a JMAP write, records the MDN, counts its recipient and queues its send", () => {
    const { clock, counter, db, deliver, queue, store } = context();
    const emailId = deliver();
    const before = counter();
    expect(queue(emailId).unwrap()).toEqual({
      destroyed: null,
      notUpdated: null,
      updated: emailId,
    });
    expect(store.getEmail(emailId)?.keywords).toContain("$mdnsent");
    expect(counter()).toBe(before + 1);
    expect(db.exec("SELECT emailId, at FROM mdn_sent")).toEqual([
      { at: clock.now, emailId: Number(emailId) },
    ]);
    expect(db.exec("SELECT recipient, submissionId FROM send_log")).toEqual([
      { recipient: "joe@example.org", submissionId: null },
    ]);
    expect(
      db.exec("SELECT dueAt, payloadJson FROM jobs WHERE kind = 'send'")
    ).toEqual([
      {
        dueAt: clock.now,
        payloadJson: JSON.stringify({
          kind: "mdn",
          recipients: ["joe@example.org"],
        }),
      },
    ]);
  });

  test("allows one MDN per Email, even after $mdnsent is cleared", () => {
    const { deliver, queue, store } = context();
    const emailId = deliver();
    queue(emailId).unwrap();
    expect(tagOf(queue(emailId))).toBe("mdnAlreadySent");
    store.setKeywords(emailId, [], ["$mdnsent"], "jmap").unwrap();
    expect(tagOf(queue(emailId))).toBe("mdnAlreadySent");
    expect(tagOf(store.checkMdn(deliver({}, undefined, ["$MDNSent"])))).toBe(
      "mdnAlreadySent"
    );
  });

  test("refuses an update that does not leave $mdnsent set, writing nothing", () => {
    const { db, deliver, queue } = context();
    const emailId = deliver();
    for (const updateEmail of [
      {},
      { keywords: { add: ["$seen"] } },
      { keywords: { replace: ["$seen"] } },
    ]) {
      expect(tagOf(queue(emailId, updateEmail))).toBe("invalidProperties");
    }
    expect(db.exec("SELECT count(*) AS n FROM mdn_sent")).toEqual([{ n: 0 }]);
    expect(
      db.exec("SELECT count(*) AS n FROM jobs WHERE kind = 'send'")
    ).toEqual([{ n: 0 }]);
  });

  test("refuses junk mail, a missing Email and a suspended Account", () => {
    const { db, deliver, queue, role } = context();
    expect(tagOf(queue(deliver({}, [role("junk")])))).toBe("forbidden");
    expect(tagOf(queue(deliver({}, undefined, ["$junk"])))).toBe("forbidden");
    expect(tagOf(queue("999999"))).toBe("notFound");
    db.run(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('sending_suspended', 1)"
    );
    expect(tagOf(queue(deliver()))).toBe("forbiddenToSend");
  });

  test(`sends at most ${MDN_HOURLY_CAP} an hour, and forgets an MDN after 30 days`, () => {
    const { clock, db, deliver, queue, store } = context();
    for (let i = 0; i < MDN_HOURLY_CAP; i += 1) {
      db.run(
        "INSERT INTO mdn_sent (emailId, at) VALUES (?, ?)",
        100_000 + i,
        clock.now - 1000
      );
    }
    const emailId = deliver();
    expect(tagOf(queue(emailId))).toBe("rateLimit");
    clock.now += HOUR;
    queue(emailId).unwrap();
    clock.now += 30 * DAY;
    store.pruneHistory();
    expect(db.exec("SELECT emailId FROM mdn_sent")).toEqual([
      { emailId: Number(emailId) },
    ]);
    clock.now += HOUR;
    store.pruneHistory();
    expect(db.exec("SELECT emailId FROM mdn_sent")).toEqual([]);
  });

  test("counts against the shared recipient budget", () => {
    const { clock, deliver, queue, store } = context();
    for (let i = 0; i < store.settings().burstPerMinute; i += 1) {
      store.recordSend(`r${i}@example.net`, clock.now);
    }
    expect(tagOf(queue(deliver()))).toBe("rateLimit");
  });
});

describe("emailForMessageId", () => {
  test("finds an Email by its own Message-ID, or a sent one by the provider's id, and only one", () => {
    const { db, deliver, role, store } = context();
    const received = deliver({ messageId: ["own@example.org"] });
    expect(store.emailForMessageId("own@example.org")).toBe(received);
    deliver({ blobHash: "twin", messageId: ["twin@example.org"] });
    deliver({ blobHash: "twin-2", messageId: ["twin@example.org"] });
    expect(store.emailForMessageId("twin@example.org")).toBeNull();
    expect(store.emailForMessageId("nobody@example.org")).toBeNull();
    // A send the provider accepted under its own id, linked to the thread as the send job links it.
    const sent = deliver({ messageId: ["ours@example.org"] }, [role("drafts")]);
    const view = store.getEmail(sent);
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    const { id } = store
      .createSubmission({
        emailId: sent,
        envelope: { mailFrom: { email: "me@example.test" } },
        holdUntil: null,
        identityId,
        mimeHash: "mime-sent",
        mimeSize: 100,
        origin: "jmap",
        recipients: ["joe@example.net"],
        threadId: view?.threadId ?? "",
        undoWindowSeconds: 0,
      })
      .unwrap();
    db.run(
      "UPDATE submissions SET providerIdsJson = ? WHERE id = ?",
      JSON.stringify({ "joe@example.net": "<provider@cf.example>" }),
      Number(id)
    );
    store.recordSentThreadRef("provider@cf.example", {
      messageId: null,
      threadId: view?.threadId ?? "",
    });
    expect(store.emailForMessageId("provider@cf.example")).toBe(sent);
  });
});
