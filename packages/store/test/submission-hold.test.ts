// Held Submissions (FUTURERELEASE, ADR 0022): budgets and reservation wait for the release, a
// per-user quota bounds them, and an SMTP Submission has no Email and records no Change.
import { describe, expect, test } from "vitest";

import {
  MAX_HELD_SUBMISSIONS,
  planHold,
} from "../src/submission/submission-hold";
import type { SubmissionInput } from "../src/submission/submission-store";
import { DAY, position, setup } from "./helpers";

const HOUR = 3_600_000;

const context = () => {
  const harness = setup();
  const identityId = harness.store
    .createIdentity({ email: "me@example.test" })
    .unwrap();
  harness.sound();
  let drafts = 0;
  /** A JMAP Submission of a new draft; the hold and the undo window as given. */
  const submit = (overrides: Partial<SubmissionInput> = {}) => {
    drafts += 1;
    const emailId = harness.deliver({ blobHash: `draft-${drafts}` }, [
      harness.role("drafts"),
    ]);
    const created = harness.store.createSubmission({
      emailId,
      envelope: { mailFrom: { email: "me@example.test" } },
      holdUntil: null,
      identityId,
      mimeHash: `mime-${drafts}`,
      mimeSize: 100,
      origin: "jmap",
      recipients: ["a@example.net", "b@example.net"],
      threadId: harness.store.getEmail(emailId)?.threadId ?? "",
      undoWindowSeconds: 0,
      ...overrides,
    });
    harness.sound();
    return created;
  };
  const sendLog = (id: string) =>
    harness.db.exec(
      "SELECT recipient, at FROM send_log WHERE submissionId = ? ORDER BY recipient",
      Number(id)
    );
  return { ...harness, identityId, sendLog, submit };
};

describe("a held Submission", () => {
  test("waits pending until its hold ends, with no send_log rows and no reservation", () => {
    const { clock, db, sendLog, sound, store, submit } = context();
    const holdUntil = clock.now + DAY;
    const { id } = submit({
      createdBy: "user-2",
      holdUntil,
      reservationDay: "2026-10-01",
    }).unwrap();
    sound();
    expect(store.getSubmission(id)).toMatchObject({
      createdAt: clock.now,
      createdBy: "user-2",
      held: true,
      origin: "jmap",
      reservationDay: null,
      reserved: false,
      sendAt: holdUntil,
      started: false,
      undoStatus: "pending",
    });
    expect(sendLog(id)).toEqual([]);
    expect(db.exec("SELECT dueAt FROM jobs WHERE kind = 'send'")).toEqual([
      { dueAt: holdUntil },
    ]);
  });

  test("is released at the hold or at the end of the undo window, whichever is later", () => {
    const { clock, store, submit } = context();
    const short = submit({
      holdUntil: clock.now + 10_000,
      undoWindowSeconds: 30,
    }).unwrap().id;
    expect(store.getSubmission(short)?.sendAt).toBe(clock.now + 30_000);
    const long = submit({
      holdUntil: clock.now + HOUR,
      undoWindowSeconds: 30,
    }).unwrap().id;
    expect(store.getSubmission(long)?.sendAt).toBe(clock.now + HOUR);
    // Neither held nor undoable: final at once and due now, its budgets taken.
    const now = submit().unwrap().id;
    expect(store.getSubmission(now)).toMatchObject({
      held: false,
      reserved: true,
      sendAt: clock.now,
      undoStatus: "final",
    });
  });

  test("is refused at create only for more recipients than a budget can ever hold", () => {
    const { clock, store, submit } = context();
    store.writeSettings({
      ...store.settings(),
      burstPerMinute: 2,
      createdAt: clock.now - 30 * DAY,
      outboundBudgetPerDay: 2,
    });
    store.recordSend("earlier@example.net", clock.now - 1000);
    store.recordSend("earlier2@example.net", clock.now - 1000);
    // Today's budget is spent, yet a held send counts only at its release.
    expect(submit({ holdUntil: clock.now + DAY }).isOk()).toBe(true);
    expect(submit()).toMatchObject({ error: { _tag: "rateLimit" } });
    expect(
      submit({
        holdUntil: clock.now + DAY,
        recipients: ["a@example.net", "b@example.net", "c@example.net"],
      })
    ).toMatchObject({
      error: {
        _tag: "rateLimit",
        description: expect.stringContaining("is below"),
      },
    });
  });

  test(`is refused past ${MAX_HELD_SUBMISSIONS} waiting, which canceled and sent ones leave`, () => {
    const { clock, db, sound, store, submit } = context();
    const first = submit({ holdUntil: clock.now + DAY }).unwrap().id;
    // The rest of the cap, written directly: the per-minute burst would stop real creates.
    db.run(
      `WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < ?)
       INSERT INTO submissions (emailId, identityId, threadId, envelopeJson, recipientsJson, sendAt,
         createdAt, undoStatus, held, reserved, deliveryStatusJson, providerIdsJson, mimeHash,
         createdChange, updatedChange)
       SELECT -value, 1, 1, '{}', '[]', 0, 0, 'pending', 1, 0, '{}', '{}', 'mime-1', 1, 1 FROM n`,
      MAX_HELD_SUBMISSIONS - 1
    );
    db.run(
      "UPDATE submission_blobs SET refcount = refcount + ? WHERE hash = 'mime-1'",
      MAX_HELD_SUBMISSIONS - 1
    );
    expect(submit({ holdUntil: clock.now + DAY })).toMatchObject({
      error: {
        _tag: "heldQuotaExceeded",
        description: `at most ${MAX_HELD_SUBMISSIONS} held Submissions may wait to be sent`,
      },
    });
    // An unheld send is not held mail.
    expect(submit().isOk()).toBe(true);
    store.cancelSubmission(first).unwrap();
    sound();
    expect(submit({ holdUntil: clock.now + DAY }).isOk()).toBe(true);
  });

  test("is refused when its MIME would take the Account past the soft limit", () => {
    const { clock, sound, store, submit } = context();
    // Room for two 1000-byte drafts and 150 bytes more.
    store.writeSettings({
      ...store.settings(),
      quotaSoftBytes: store.usage().usedBytes + 2150,
    });
    sound();
    expect(
      submit({ holdUntil: clock.now + DAY, mimeSize: 1200 })
    ).toMatchObject({
      error: {
        _tag: "heldQuotaExceeded",
        description: "storage quota exceeded; held mail counts against it",
      },
    });
    expect(submit({ holdUntil: clock.now + DAY }).isOk()).toBe(true);
  });

  test("takes its budgets at release, once, and not after a cancel", () => {
    const { clock, sendLog, sound, store, submit } = context();
    const { id } = submit({ holdUntil: clock.now + DAY }).unwrap();
    clock.now += DAY;
    store.reserveHeldSubmission(id, "2026-10-02").unwrap();
    sound();
    expect(store.getSubmission(id)).toMatchObject({
      reservationDay: "2026-10-02",
      reserved: true,
      undoStatus: "pending",
    });
    expect(sendLog(id)).toEqual([
      { at: clock.now, recipient: "a@example.net" },
      { at: clock.now, recipient: "b@example.net" },
    ]);
    store.reserveHeldSubmission(id, "2026-10-03").unwrap();
    expect(sendLog(id)).toHaveLength(2);
    expect(store.getSubmission(id)?.reservationDay).toBe("2026-10-02");

    const canceled = submit({ holdUntil: clock.now + DAY }).unwrap().id;
    store.cancelSubmission(canceled).unwrap();
    expect(store.reserveHeldSubmission(canceled, "2026-10-02")).toMatchObject({
      error: { _tag: "cannotUnsend" },
    });
    expect(sendLog(canceled)).toEqual([]);
  });

  test("is listed for its maker's revoked Grant while it waits, if made before the revocation", () => {
    const { clock, sound, store, submit } = context();
    const waiting = submit({
      createdBy: "guest",
      holdUntil: clock.now + DAY,
    }).unwrap().id;
    submit({ createdBy: "other", holdUntil: clock.now + DAY }).unwrap();
    submit({ createdBy: "guest" }).unwrap();
    const canceled = submit({
      createdBy: "guest",
      holdUntil: clock.now + DAY,
    }).unwrap().id;
    store.cancelSubmission(canceled).unwrap();
    sound();
    const revokedAt = clock.now + 1;
    clock.now += 2;
    submit({ createdBy: "guest", holdUntil: clock.now + DAY }).unwrap();
    expect(store.heldSubmissionsBy("guest", revokedAt)).toEqual([waiting]);
  });
});

describe("an SMTP Submission", () => {
  test("has no Email, records no Change, and refuses JMAP's onSuccess effects", () => {
    const { counter, identityId, sound, store } = context();
    const before = counter();
    const smtp: SubmissionInput = {
      emailId: null,
      envelope: {
        mailFrom: { email: "me@example.test", parameters: { RET: "HDRS" } },
      },
      holdUntil: null,
      identityId,
      mimeHash: "smtp-mime",
      mimeSize: 100,
      origin: "smtp",
      recipients: ["a@example.net"],
      threadId: null,
      undoWindowSeconds: 0,
    };
    const { id } = store.createSubmission(smtp).unwrap();
    sound();
    expect(store.getSubmission(id)).toMatchObject({
      emailId: null,
      envelope: {
        mailFrom: { email: "me@example.test", parameters: { RET: "HDRS" } },
      },
      origin: "smtp",
      threadId: null,
    });
    // Only the Quota moved, for the new MIME: no EmailSubmission Change names it.
    expect(counter()).toBe(before + 1);
    expect(
      store.changesSince("EmailSubmission", position(0)).unwrap().created
    ).toEqual([]);
    expect(store.finalizeSubmission(id, false).unwrap()).toEqual({
      origin: "smtp",
      submissionId: id,
    });
    sound();
    for (const refused of [
      { ...smtp, onSuccessDestroyEmail: true },
      { ...smtp, emailId: "1" },
      { ...smtp, origin: "jmap" as const },
    ]) {
      expect(store.createSubmission(refused)).toMatchObject({
        error: { _tag: "invalidProperties", properties: ["origin"] },
      });
    }
  });
});

/** planHold's refusal with this description. */
const refused = (description: string | RegExp) => ({
  error: { _tag: "invalidHold", description },
});

describe("planHold (RFC 4865 §3, erratum 2040)", () => {
  const NOW = Date.parse("2026-10-21T10:00:00.000Z");
  const MAX = 2_592_000;
  const hold = (params: Record<string, string | null> | null) =>
    planHold(params, NOW, MAX);

  test("reads HOLDFOR seconds and a HOLDUNTIL date-time with any offset, names in any case", () => {
    expect(hold({ HOLDFOR: "3600" }).unwrap()).toBe(NOW + 3_600_000);
    expect(hold({ holdFor: "1" }).unwrap()).toBe(NOW + 1000);
    expect(hold({ HOLDUNTIL: "2026-10-22T10:00:00Z" }).unwrap()).toBe(
      NOW + DAY
    );
    expect(hold({ holduntil: "2026-10-22t15:30:00+05:30" }).unwrap()).toBe(
      NOW + DAY
    );
    // Never released before the time asked: a fraction rounds up.
    expect(hold({ HOLDUNTIL: "2026-10-21T10:00:01.0001Z" }).unwrap()).toBe(
      NOW + 1001
    );
  });

  test("no hold, other parameters and a HOLDUNTIL already past mean release now", () => {
    expect(hold(null).unwrap()).toBeNull();
    expect(hold({ RET: "HDRS", SIZE: "100" }).unwrap()).toBeNull();
    expect(hold({ HOLDUNTIL: "2026-10-21T09:59:59Z" }).unwrap()).toBeNull();
    expect(hold({ HOLDUNTIL: "2026-10-21T10:00:00Z" }).unwrap()).toBeNull();
  });

  test("refuses two hold parameters, whatever their case (RFC 4865 §4.2 item 9)", () => {
    for (const params of [
      { HOLDFOR: "60", HOLDUNTIL: "2026-10-22T10:00:00Z" },
      { HOLDFOR: "60", holdfor: "60" },
    ]) {
      expect(hold(params)).toMatchObject(
        refused("only one of HOLDFOR and HOLDUNTIL may be given")
      );
    }
  });

  test.each(["0", "01", "1.5", "-5", "1000000000", "60 ", ""])(
    "refuses HOLDFOR %j",
    (value) => {
      expect(hold({ HOLDFOR: value })).toMatchObject(
        refused("HOLDFOR must be a whole number of seconds from 1 to 999999999")
      );
    }
  );

  test.each([
    "2026-02-30T10:00:00Z",
    "2026-10-22 10:00:00Z",
    "2026-10-22T10:00:00",
    "2026-10-22T24:00:00Z",
    "2026-10-22T10:00:60Z",
    "2026-10-22T10:00:00+24:00",
    "2026-10-22T05:00:00-05:00z",
    "Thu, 22 Oct 2026 10:00:00 +0000",
  ])("refuses HOLDUNTIL %j", (value) => {
    expect(hold({ HOLDUNTIL: value })).toMatchObject(
      refused("HOLDUNTIL must be an RFC 3339 date-time")
    );
  });

  test("refuses a valueless hold parameter", () => {
    expect(hold({ HOLDFOR: null })).toMatchObject(refused(/^HOLDFOR must be/u));
    expect(hold({ HOLDUNTIL: null })).toMatchObject(
      refused(/^HOLDUNTIL must be/u)
    );
  });

  test("refuses a hold past the maximum in the words Bulwark reads the limit from", () => {
    const description = `Requested hold time exceeds maximum of ${MAX} seconds`;
    expect(hold({ HOLDFOR: String(MAX) }).unwrap()).toBe(NOW + MAX * 1000);
    expect(hold({ HOLDFOR: String(MAX + 1) })).toMatchObject(
      refused(description)
    );
    expect(
      hold({
        HOLDUNTIL: new Date(NOW + MAX * 1000 + 1000).toISOString(),
      })
    ).toMatchObject(refused(description));
    expect(
      /hold time exceeds maximum of (?<limit>\d+) seconds/iu.exec(description)
        ?.groups?.limit
    ).toBe(String(MAX));
  });

  test("refuses every hold when the maximum is 0", () => {
    expect(planHold({ HOLDFOR: "1" }, NOW, 0)).toMatchObject(
      refused("FUTURERELEASE is not offered: maxDelayedSend is 0")
    );
    expect(planHold({}, NOW, 0).unwrap()).toBeNull();
  });
});
