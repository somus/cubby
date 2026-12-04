import type { Db } from "@cubby/sql";
import { describe, expect, test } from "vitest";

import { BAYES_TRAIN_JOB } from "../src/core/transaction";
import { effectiveSendBudget } from "../src/submission/submission-store";
import type { DeferredEmailPatch } from "../src/submission/submission-store";
import { DAY, position, setup } from "./helpers";

/** Shapes a Submission row as one created before v7, whose onSuccess effects wait for finalize. */
const deferEffects = (
  db: Db,
  id: string,
  update: DeferredEmailPatch | null,
  destroy = false
): void => {
  db.run(
    `UPDATE submissions SET onSuccessUpdateEmailJson = ?, onSuccessDestroyEmail = ?,
     onSuccessApplied = 0, revertJson = NULL WHERE id = ?`,
    update ? JSON.stringify(update) : null,
    Number(destroy),
    Number(id)
  );
};

describe("Sieve scripts and vacation", () => {
  test("tracks activation, limits and blob quota", () => {
    const { counter, sound, store } = setup();
    const before = store.usage().usedBytes;
    const id = store
      .createSieveScript({
        astJson: "{}",
        blobHash: "sieve-hash",
        blobSize: 5,
        isActive: true,
        name: "main",
        scriptText: "keep;",
      })
      .unwrap();
    sound();
    const createdState = store.changePosition("SieveScript").unwrap();
    expect(store.activeScript()?.id).toBe(id);
    expect(store.usage().usedBytes).toBe(before + 5);
    expect(store.destroySieveScript(id)).toMatchObject({
      error: { _tag: "sieveIsActive" },
    });
    store.activateSieveScript(null).unwrap();
    sound();
    store.destroySieveScript(id).unwrap();
    sound();
    expect(
      store.changesSince("SieveScript", createdState).unwrap().destroyed
    ).toEqual([id]);
    expect(counter()).toBeGreaterThan(0);
    sound();
  });

  test("vacation changes advance state and only relevant edits clear replies", () => {
    const { db, store } = setup();
    store.setVacation({ isEnabled: true, subject: "Away" }).unwrap();
    db.run(
      "INSERT INTO vacation_replied (address, repliedAt) VALUES ('a@example.test', 1)"
    );
    store.setVacation({ isEnabled: false }).unwrap();
    expect(db.exec("SELECT * FROM vacation_replied")).toHaveLength(1);
    store.setVacation({ isEnabled: true }).unwrap();
    expect(db.exec("SELECT * FROM vacation_replied")).toHaveLength(0);
    expect(store.getVacation()).toMatchObject({
      id: "singleton",
      isEnabled: true,
      subject: "Away",
    });
    const changes = store
      .changesSince("VacationResponse", position(0))
      .unwrap();
    expect(changes.created).toEqual([]);
    expect(changes.updated).toEqual(["singleton"]);
  });
});

describe("uploads, shares and outbound accounting", () => {
  test("uploads and shares count quota and expire", () => {
    const { clock, sound, store } = setup();
    const before = store.usage().usedBytes;
    store
      .recordUpload({
        blobId: "u1",
        expiresAt: clock.now + 10,
        sha256: "abc",
        size: 20,
      })
      .unwrap();
    sound();
    store
      .createShare({
        blobHash: "blob",
        expiresAt: clock.now + 10,
        id: "share-1",
        maxDownloads: 0,
        name: "a.txt",
        size: 30,
        token: "token",
        type: "text/plain",
      })
      .unwrap();
    sound();
    const shareState = store.changePosition("Share").unwrap();
    expect(store.usage().usedBytes).toBe(before + 50);
    expect(store.getShare("share-1")?.createdAt).toBe(clock.now);
    expect(store.recordShareDownload("share-1")).toMatchObject({
      error: { _tag: "forbidden" },
    });
    clock.now += 11;
    expect(store.expireUploads(["u1"])).toEqual(["u1"]);
    sound();
    store.destroyShare("share-1").unwrap();
    sound();
    expect(store.usage().usedBytes).toBe(before);
    expect(store.changesSince("Share", shareState).unwrap().destroyed).toEqual([
      "share-1",
    ]);
    sound();
  });

  test("never downgrades a suppression", () => {
    const { clock, store } = setup();
    store.suppressRecipient("x@example.test", "complaint", null);
    store.suppressRecipient(
      "x@example.test",
      "E_RECIPIENT_SUPPRESSED",
      clock.now + DAY
    );
    expect(store.getSuppressedRecipient("x@example.test")).toEqual({
      address: "x@example.test",
      reason: "complaint",
      until: null,
    });
    store.suppressRecipient("y@example.test", "soft", clock.now + 7 * DAY);
    store.suppressRecipient("y@example.test", "shorter", clock.now + DAY);
    expect(store.getSuppressedRecipient("y@example.test")).toMatchObject({
      reason: "soft",
      until: clock.now + 7 * DAY,
    });
    store.suppressRecipient("y@example.test", "complaint", null);
    expect(store.getSuppressedRecipient("y@example.test")).toMatchObject({
      reason: "complaint",
      until: null,
    });
  });

  test("counts the risk bucket straddling the window start in full", () => {
    const { clock, db, store } = setup();
    const hour = 3_600_000;
    const start = Math.floor(clock.now / hour) * hour;
    store.addOutboundRisk(5, start + 30 * 60_000);
    const later = start + DAY + 10 * 60_000;
    expect(store.readOutboundRisk(DAY, later)).toBe(5);
    expect(store.addOutboundRisk(1, later)).toBe(6);
    expect(store.readOutboundRisk(DAY, start + DAY + hour)).toBe(1);
    store.addOutboundRisk(0, start + DAY + hour);
    expect(db.exec("SELECT bucket FROM outbound_risk ORDER BY bucket")).toEqual(
      [{ bucket: start + DAY }, { bucket: start + DAY + hour }]
    );
  });

  test("a contact is recorded once, with its domain and source", () => {
    const { clock, db, store } = setup();
    store.recordContact("Friend@Example.TEST", clock.now);
    store.recordContact("friend@example.test", clock.now + 5000);
    store.recordContact("friend@example.test", clock.now + 1000);
    expect(db.exec("SELECT * FROM contacts")).toEqual([
      {
        address: "friend@example.test",
        domain: "example.test",
        firstSeen: clock.now,
        lastSeen: clock.now,
        source: "sent",
      },
    ]);
  });

  test("counts pending recipients and manages suppression, risk and contacts", () => {
    const { clock, store } = setup();
    store.recordSend("one@example.test");
    expect(store.countRecentRecipients(60_000)).toBe(1);
    store.suppressRecipient("Bad@Example.test", "complaint", null);
    expect(store.getSuppressedRecipient("bad@example.test")?.reason).toBe(
      "complaint"
    );
    expect(store.addOutboundRisk(3)).toBe(3);
    expect(store.readOutboundRisk()).toBe(3);
    store.recordContact("Friend@Example.test", clock.now);
    expect(store.hasContact("friend@example.test")).toBe(true);
  });
});

/** An Email's keywords and Mailboxes. */
const placed = (store: ReturnType<typeof setup>["store"], emailId: string) => {
  const email = store.getEmail(emailId);
  return email
    ? {
        keywords: email.keywords.toSorted(),
        mailboxIds: email.mailboxIds,
      }
    : null;
};

const submitDraft = (
  {
    deliver,
    role,
    sound,
    store,
  }: Pick<ReturnType<typeof setup>, "deliver" | "role" | "sound" | "store">,
  options: {
    undoWindowSeconds: number;
    update?: boolean;
    destroy?: boolean;
  }
) => {
  const emailId = deliver({}, [role("drafts")], ["$draft"]);
  const identityId = store
    .createIdentity({ email: "me@example.test" })
    .unwrap();
  sound();
  const created = store
    .createSubmission({
      emailId,
      envelope: {},
      holdUntil: null,
      identityId,
      mimeHash: `mime-${emailId}`,
      mimeSize: 10,
      onSuccessDestroyEmail: options.destroy === true,
      onSuccessUpdateEmail: options.update
        ? {
            keywords: { add: ["$seen"], remove: ["$draft"] },
            mailboxIds: { add: [role("sent")], remove: [role("drafts")] },
          }
        : null,
      origin: "jmap",
      recipients: ["to@example.test"],
      threadId: store.getEmail(emailId)?.threadId ?? "",
      undoWindowSeconds: options.undoWindowSeconds,
    })
    .unwrap();
  sound();
  return { created, emailId };
};

describe("onSuccess effects at create and their undo", () => {
  test("an onSuccessUpdateEmail into Junk with $junk queues no Bayes training", () => {
    const { db, deliver, role, store } = setup();
    const emailId = deliver({}, [role("drafts")], ["$draft"]);
    store
      .createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId: store.createIdentity({ email: "me@example.test" }).unwrap(),
        mimeHash: `mime-${emailId}`,
        mimeSize: 10,
        onSuccessDestroyEmail: false,
        onSuccessUpdateEmail: {
          keywords: { add: ["$junk"] },
          mailboxIds: { replace: [role("junk")] },
        },
        origin: "jmap",
        recipients: ["to@example.test"],
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 0,
      })
      .unwrap();
    expect(store.getEmail(emailId)).toMatchObject({
      keywords: expect.arrayContaining(["$junk"]),
      mailboxIds: [role("junk")],
    });
    expect(
      db.exec("SELECT 1 FROM jobs WHERE kind = ?", BAYES_TRAIN_JOB)
    ).toEqual([]);
  });

  test("applies onSuccessUpdateEmail when the Submission is created, and undo restores the draft", () => {
    const context = setup();
    const { role, sound, store } = context;
    const { created, emailId } = submitDraft(context, {
      undoWindowSeconds: 30,
      update: true,
    });
    expect(created.email).toEqual({
      destroyed: null,
      notUpdated: null,
      updated: emailId,
    });
    expect(store.getSubmission(created.id)?.onSuccessApplied).toBe(true);
    expect(placed(store, emailId)).toMatchObject({
      keywords: ["$seen"],
      mailboxIds: [role("sent")],
    });
    sound();
    const canceled = store.cancelSubmission(created.id).unwrap();
    expect(canceled.revert).toEqual({ emailId, kind: "restored" });
    expect(placed(store, emailId)).toMatchObject({
      keywords: ["$draft"],
      mailboxIds: [role("drafts")],
    });
    expect(store.getSubmission(created.id)).toMatchObject({
      onSuccessApplied: false,
      undoStatus: "canceled",
    });
    sound();
  });

  test("undo leaves an Email whose patched properties changed since", () => {
    const context = setup();
    const { role, store } = context;
    const { created, emailId } = submitDraft(context, {
      undoWindowSeconds: 30,
      update: true,
    });
    store.setKeywords(emailId, ["$flagged"], [], "jmap").unwrap();
    const canceled = store.cancelSubmission(created.id).unwrap();
    expect(canceled.revert).toEqual({
      emailId,
      kind: "skipped",
      reason: "changed",
    });
    expect(placed(store, emailId)).toMatchObject({
      keywords: expect.arrayContaining(["$flagged", "$seen"]),
      mailboxIds: [role("sent")],
    });
  });

  test("undo restores only what was patched and drops Mailboxes destroyed since", () => {
    const context = setup();
    const { deliver, role, store } = context;
    const folder = store.createMailbox("Folder").unwrap();
    context.sound();
    const emailId = deliver({}, [role("drafts"), folder], ["$draft"]);
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    const { id } = store
      .createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: "mailboxes-only",
        mimeSize: 10,
        onSuccessUpdateEmail: { mailboxIds: { replace: [role("sent")] } },
        origin: "jmap",
        recipients: ["to@example.test"],
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 30,
      })
      .unwrap();
    store.destroyMailbox(folder, false).unwrap();
    // A keyword edit is not a change to the patched property, so undo still runs and keeps it.
    store.setKeywords(emailId, ["$flagged"], [], "jmap").unwrap();
    expect(store.cancelSubmission(id).unwrap().revert.kind).toBe("restored");
    expect(placed(store, emailId)).toMatchObject({
      keywords: expect.arrayContaining(["$draft", "$flagged"]),
      mailboxIds: [role("drafts")],
    });
  });

  test("a final send keeps the update; a send every recipient refused takes it back", () => {
    const context = setup();
    const { role, store } = context;
    const kept = submitDraft(context, { undoWindowSeconds: 0, update: true });
    store.markSubmissionStarted(kept.created.id).unwrap();
    expect(store.finalizeSubmission(kept.created.id, true).unwrap()).toEqual({
      origin: "jmap",
      revert: { kind: "none" },
    });
    expect(placed(store, kept.emailId)?.mailboxIds).toEqual([role("sent")]);
    expect(store.getSubmission(kept.created.id)?.onSuccessApplied).toBe(true);

    const other = setup();
    const failed = submitDraft(other, { undoWindowSeconds: 0, update: true });
    other.store.markSubmissionStarted(failed.created.id).unwrap();
    expect(
      other.store.finalizeSubmission(failed.created.id, false).unwrap()
    ).toEqual({
      origin: "jmap",
      revert: { emailId: failed.emailId, kind: "restored" },
    });
    expect(placed(other.store, failed.emailId)).toMatchObject({
      keywords: ["$draft"],
      mailboxIds: [other.role("drafts")],
    });
    expect(other.store.getSubmission(failed.created.id)).toMatchObject({
      failed: true,
      onSuccessApplied: false,
    });
  });

  test("a forced cancel takes the update back only when no recipient was accepted", () => {
    const context = setup();
    const { role, store } = context;
    const unsent = submitDraft(context, {
      undoWindowSeconds: 30,
      update: true,
    });
    expect(store.forceCancelSubmission(unsent.created.id).unwrap()).toEqual({
      origin: "jmap",
      revert: { emailId: unsent.emailId, kind: "restored" },
    });
    expect(placed(store, unsent.emailId)?.mailboxIds).toEqual([role("drafts")]);

    const other = setup();
    const partial = submitDraft(other, { undoWindowSeconds: 0, update: true });
    other.store.markSubmissionStarted(partial.created.id).unwrap();
    other.store
      .updateSubmission(partial.created.id, {
        providerIds: { "to@example.test": "provider-id" },
      })
      .unwrap();
    expect(
      other.store.forceCancelSubmission(partial.created.id).unwrap()
    ).toEqual({ origin: "jmap", revert: { kind: "none" } });
    expect(placed(other.store, partial.emailId)?.mailboxIds).toEqual([
      other.role("sent"),
    ]);
  });

  test("onSuccessDestroyEmail destroys at create; undo, a failed send or a suspension returns the draft to store again", () => {
    const context = setup();
    const { role, sound, store } = context;
    const before = submitDraft(context, {
      destroy: true,
      undoWindowSeconds: 30,
    });
    expect(before.created.email).toEqual({
      destroyed: before.emailId,
      notUpdated: null,
      updated: null,
    });
    expect(placed(store, before.emailId)).toBeNull();
    sound();
    const canceled = store.cancelSubmission(before.created.id).unwrap();
    expect(canceled.revert).toEqual({
      draft: {
        blobHash: expect.any(String),
        keywords: ["$draft"],
        mailboxIds: expect.arrayContaining([role("drafts")]),
        receivedAt: expect.any(String),
      },
      emailId: before.emailId,
      kind: "recreate",
    });
    // Undo runs once: the record is gone after the cancel.
    expect(store.cancelSubmission(before.created.id).isErr()).toBe(true);

    // A final send (no undo window) every recipient refused returns its draft too.
    const other = setup();
    const final = submitDraft(other, { destroy: true, undoWindowSeconds: 0 });
    other.store.markSubmissionStarted(final.created.id).unwrap();
    other.sound();
    expect(
      other.store.finalizeSubmission(final.created.id, false).unwrap()
    ).toMatchObject({ revert: { emailId: final.emailId, kind: "recreate" } });
    other.sound();

    // A send some recipient accepted keeps the destroy.
    const sent = setup();
    const accepted = submitDraft(sent, { destroy: true, undoWindowSeconds: 0 });
    sent.store.markSubmissionStarted(accepted.created.id).unwrap();
    sent.sound();
    expect(
      sent.store.finalizeSubmission(accepted.created.id, true).unwrap()
    ).toEqual({ origin: "jmap", revert: { kind: "none" } });
    sent.sound();

    // A suspension before any acceptance returns it.
    const suspended = setup();
    const canceledFinal = submitDraft(suspended, {
      destroy: true,
      undoWindowSeconds: 0,
    });
    expect(
      suspended.store.forceCancelSubmission(canceledFinal.created.id).unwrap()
    ).toMatchObject({
      revert: { emailId: canceledFinal.emailId, kind: "recreate" },
    });
    suspended.sound();
  });
});

describe("submissions and hold", () => {
  test("retains accepted recipient usage after suspension cancellation and destruction", () => {
    const { deliver, sound, store } = setup();
    const emailId = deliver();
    sound();
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    sound();
    const { id } = store
      .createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: "partially-sent",
        mimeSize: 10,
        origin: "jmap",
        recipients: ["accepted@example.test", "pending@example.test"],
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 0,
      })
      .unwrap();
    sound();
    store.markSubmissionStarted(id).unwrap();
    sound();
    store
      .updateSubmission(id, {
        providerIds: { "accepted@example.test": "provider-id" },
      })
      .unwrap();
    sound();
    store.forceCancelSubmission(id).unwrap();
    sound();
    expect(store.countRecentRecipients(60_000)).toBe(1);
    store.destroySubmission(id).unwrap();
    expect(store.countRecentRecipients(60_000)).toBe(1);
    sound();
  });

  test("persists a UTC reservation day and its idempotent release marker", () => {
    const { counter, deliver, store } = setup();
    const emailId = deliver();
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    const { id } = store
      .createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: "reserved",
        mimeSize: 10,
        origin: "jmap",
        recipients: ["to@example.test"],
        reservationDay: "2026-10-01",
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 30,
      })
      .unwrap();
    expect(store.getSubmission(id)).toMatchObject({
      reservationDay: "2026-10-01",
      reservationReleased: false,
    });
    const before = counter();
    store.markSubmissionReservationReleased(id).unwrap();
    store.markSubmissionReservationReleased(id).unwrap();
    expect(store.getSubmission(id)?.reservationReleased).toBe(true);
    expect(counter()).toBe(before);
  });

  test("creates, cancels and finalizes with change tracking", () => {
    const { deliver, role, store } = setup();
    const emailId = deliver();
    const secondEmail = deliver({ blobHash: "second" });
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    const threadId = store.getEmail(emailId)?.threadId ?? "";
    const create = (suffix: string, targetEmailId = emailId) =>
      store.createSubmission({
        emailId: targetEmailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: `mime-${suffix}`,
        mimeSize: 100,
        onSuccessUpdateEmail: {
          keywords: { add: ["$seen"], remove: ["$draft"] },
          mailboxIds: { replace: [role("sent")] },
        },
        origin: "jmap",
        recipients: [`to-${suffix}@example.test`],
        threadId,
        undoWindowSeconds: 30,
      });
    const canceled = create("cancel").unwrap().id;
    expect(store.countRecentRecipients(60_000)).toBe(1);
    store.cancelSubmission(canceled).unwrap();
    expect(store.countRecentRecipients(60_000)).toBe(0);

    const secondThread = store.getEmail(secondEmail)?.threadId ?? "";
    const final = store
      .createSubmission({
        emailId: secondEmail,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: "mime-final",
        mimeSize: 100,
        onSuccessUpdateEmail: {
          keywords: { add: ["$seen"] },
          mailboxIds: { replace: [role("sent")] },
        },
        origin: "jmap",
        recipients: ["to@example.test"],
        threadId: secondThread,
        undoWindowSeconds: 0,
      })
      .unwrap().id;
    store.markSubmissionStarted(final).unwrap();
    store.finalizeSubmission(final, true).unwrap();
    expect(store.getSubmission(final)).toMatchObject({
      finalized: true,
      onSuccessApplied: true,
    });
    expect(store.getEmail(secondEmail)?.keywords).toContain("$seen");
    expect(
      store.changesSince("EmailSubmission", position(0)).unwrap().created
    ).toContain(final);
  });

  test("a purge releases the held Emails a page a call, and none while a hold is set again", () => {
    const { db, deliver, sound, store } = setup();
    const ids = [1, 2, 3, 4, 5].map((n) => deliver({ blobHash: `held-${n}` }));
    store.writeSettings({ ...store.settings(), hold: true });
    for (const id of ids) {
      store.destroyEmail(id).unwrap();
      sound();
    }
    const held = () => db.exec("SELECT 1 FROM held_emails").length;
    store.writeSettings({ ...store.settings(), hold: false });
    expect(store.purgeHeld(2)).toEqual({ more: true, released: 2 });
    expect(held()).toBe(3);
    sound();
    store.writeSettings({ ...store.settings(), hold: true });
    expect(store.purgeHeld(2)).toEqual({ more: false, released: 0 });
    expect(held()).toBe(3);
    store.writeSettings({ ...store.settings(), hold: false });
    expect(store.purgeHeld(2)).toEqual({ more: true, released: 2 });
    expect(store.purgeHeld(2)).toEqual({ more: false, released: 1 });
    expect(held()).toBe(0);
    expect(
      db.exec(
        "SELECT 1 FROM blobs WHERE refcount = 0 AND deleteAfter IS NOT NULL"
      )
    ).toHaveLength(5);
    sound();
  });

  test("hold keeps destroyed Email blob references until purge", () => {
    const { db, deliver, sound, store } = setup();
    const emailId = deliver({ blobHash: "held" });
    store.writeSettings({ ...store.settings(), hold: true });
    store.destroyEmail(emailId).unwrap();
    expect(db.exec("SELECT * FROM held_emails")).toHaveLength(1);
    expect(
      db.exec<{ refcount: number }>(
        "SELECT refcount FROM blobs WHERE hash = 'held'"
      )[0]
    ).toEqual({ refcount: 1 });
    store.writeSettings({ ...store.settings(), hold: false });
    expect(store.purgeHeld().released).toBe(1);
    expect(db.exec("SELECT * FROM held_emails")).toHaveLength(0);
    sound();
  });

  test("a Submission from before v7 applies its member edits at finalize and skips a Mailbox that disappeared", () => {
    const { db, deliver, role, store } = setup();
    const emailId = deliver({}, [role("drafts")], ["$draft"]);
    const mailboxId = store.createMailbox("Temporary").unwrap();
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    const submissionId = store
      .createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: "accepted",
        mimeSize: 10,
        origin: "jmap",
        recipients: ["to@example.test"],
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 0,
      })
      .unwrap().id;
    deferEffects(db, submissionId, {
      keywords: { add: ["$seen"], remove: ["$draft"] },
      mailboxIds: {
        add: [mailboxId, role("sent")],
        remove: [role("drafts")],
      },
    });
    store.destroyMailbox(mailboxId, false).unwrap();
    // A keyword set by another client after submission survives the deferred patch.
    store.setKeywords(emailId, ["$flagged"], [], "jmap").unwrap();
    store.markSubmissionStarted(submissionId).unwrap();
    store.finalizeSubmission(submissionId, true).unwrap();
    expect(store.getSubmission(submissionId)).toMatchObject({
      failed: false,
      finalized: true,
      onSuccessApplied: true,
    });
    const email = store.getEmail(emailId);
    expect(email?.keywords.toSorted()).toEqual(["$flagged", "$seen"]);
    expect(email?.mailboxIds).toContain(role("sent"));
    expect(email?.mailboxIds).not.toContain(role("drafts"));
  });

  test("a deferred replacement whose every Mailbox disappeared leaves Memberships alone", () => {
    const { db, deliver, role, store } = setup();
    const emailId = deliver({}, [role("drafts")], ["$draft"]);
    const mailboxId = store.createMailbox("Gone").unwrap();
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    const submissionId = store
      .createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: "replace-gone",
        mimeSize: 10,
        origin: "jmap",
        recipients: ["to@example.test"],
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 0,
      })
      .unwrap().id;
    deferEffects(db, submissionId, {
      keywords: { replace: ["$seen"] },
      mailboxIds: { replace: [mailboxId] },
    });
    store.destroyMailbox(mailboxId, false).unwrap();
    store.finalizeSubmission(submissionId, true).unwrap();
    const email = store.getEmail(emailId);
    expect(email?.keywords).toEqual(["$seen"]);
    expect(email?.mailboxIds).toContain(role("drafts"));
  });

  test("finalize after a forced cancel is a no-op, and a finalized cancel is not reopened", () => {
    const { counter, db, deliver, store } = setup();
    const emailId = deliver();
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    const { id } = store
      .createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: "forced",
        mimeSize: 10,
        origin: "jmap",
        recipients: ["to@example.test"],
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 0,
      })
      .unwrap();
    deferEffects(db, id, null, true);
    store.markSubmissionStarted(id).unwrap();
    store.forceCancelSubmission(id).unwrap();
    const before = counter();
    expect(store.finalizeSubmission(id, true).isOk()).toBe(true);
    expect(counter()).toBe(before);
    expect(store.getSubmission(id)).toMatchObject({
      finalized: true,
      undoStatus: "canceled",
    });
    expect(store.getEmail(emailId)).not.toBeNull();
  });

  test("canceled and fully failed Submissions do not block a new Submission", () => {
    const { db, deliver, store } = setup();
    const emailId = deliver();
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    const submit = (hash: string, undoWindowSeconds: number) =>
      store.createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: hash,
        mimeSize: 10,
        origin: "jmap",
        recipients: ["to@example.test"],
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds,
      });
    const first = submit("first", 30).unwrap().id;
    expect(submit("blocked", 0)).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["emailId"] },
    });
    store.cancelSubmission(first).unwrap();
    const second = submit("second", 0).unwrap().id;
    store.markSubmissionStarted(second).unwrap();
    store.finalizeSubmission(second, false).unwrap();
    expect(store.getSubmission(second)).toMatchObject({
      failed: true,
      onSuccessApplied: false,
    });
    const third = submit("third", 0).unwrap().id;
    expect(submit("blocked-again", 0)).toMatchObject({
      error: { _tag: "invalidProperties" },
    });
    // The partial unique index is the backstop for the check above.
    expect(() =>
      db.run(
        `INSERT INTO submissions (emailId, identityId, threadId, envelopeJson, recipientsJson,
           sendAt, createdAt, undoStatus, deliveryStatusJson, providerIdsJson, mimeHash, createdChange, updatedChange)
         SELECT emailId, identityId, threadId, envelopeJson, recipientsJson, sendAt, createdAt, 'final',
           '{}', '{}', mimeHash, createdChange, updatedChange FROM submissions WHERE id = ?`,
        Number(third)
      )
    ).toThrow(/UNIQUE/u);
  });

  test("checks suspension inside the create transaction and deduplicates recipients", () => {
    const { db, deliver, store } = setup();
    const emailId = deliver();
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    const input = {
      emailId,
      envelope: {},
      holdUntil: null,
      identityId,
      mimeHash: "suspended",
      mimeSize: 10,
      origin: "jmap" as const,
      recipients: ["To@Example.test", "to@example.test", "other@example.test"],
      threadId: store.getEmail(emailId)?.threadId ?? "",
      undoWindowSeconds: 0,
    };
    db.run("UPDATE meta SET value = 1 WHERE key = 'sending_suspended'");
    expect(store.createSubmission(input)).toMatchObject({
      error: { _tag: "forbiddenToSend" },
    });
    db.run("UPDATE meta SET value = 0 WHERE key = 'sending_suspended'");
    const { id } = store.createSubmission(input).unwrap();
    expect(store.getSubmission(id)?.recipients).toEqual([
      "to@example.test",
      "other@example.test",
    ]);
    expect(store.countRecentRecipients(60_000)).toBe(2);
  });

  test("rate-limit descriptions name the time enough send_log rows age out", () => {
    const { clock, store } = setup();
    store.writeSettings({
      ...store.settings(),
      burstPerMinute: 3,
      createdAt: clock.now - 30 * DAY,
      outboundBudgetPerDay: 10,
    });
    const t0 = clock.now;
    store.recordSend("a@example.test", t0 - 50_000);
    store.recordSend("b@example.test", t0 - 40_000);
    store.recordSend("c@example.test", t0 - 30_000);
    // Burst: 3 in the minute, 2 more need the 2nd oldest (t0 - 40s) to age out.
    expect(store.checkSendBudget(2, t0)).toMatchObject({
      error: {
        _tag: "rateLimit",
        description: `Account recipient burst limit of 3 exceeded; retry after ${new Date(t0 + 20_000).toISOString()}`,
      },
    });
    clock.now = t0 + 61_000;
    store.recordSend("d@example.test", clock.now - 1000);
    store.writeSettings({ ...store.settings(), outboundBudgetPerDay: 4 });
    // Day: 4 of 4 used, 1 more needs the oldest (t0 - 50s) to age out of 24 h.
    expect(store.checkSendBudget(1, clock.now)).toMatchObject({
      error: {
        description: `Account daily recipient budget of 4 exceeded; retry after ${new Date(t0 - 50_000 + DAY).toISOString()}`,
      },
    });
    expect(store.checkSendBudget(5, clock.now)).toMatchObject({
      error: { description: expect.stringContaining("is below") },
    });
  });
  test("a new Account's budget gives way to the normal one at day 7 without a settings push", () => {
    const { clock, store } = setup();
    const createdAt = clock.now - 7 * DAY + 60_000;
    store.writeSettings({
      ...store.settings(),
      burstPerMinute: 1000,
      createdAt,
      newAccountBudgetPerDay: 2,
      outboundBudgetPerDay: 5,
    });
    expect(effectiveSendBudget(store.settings(), clock.now)).toBe(2);
    expect(store.checkSendBudget(3, clock.now).isErr()).toBe(true);
    const later = createdAt + 7 * DAY;
    expect(effectiveSendBudget(store.settings(), later)).toBe(5);
    expect(store.checkSendBudget(3, later).isOk()).toBe(true);
    // A snapshot without the creation time is treated as a new Account.
    expect(
      effectiveSendBudget(
        { newAccountBudgetPerDay: 2, outboundBudgetPerDay: 5 },
        0
      )
    ).toBe(2);
    // Without a new-Account budget the default one applies, capped by the normal budget.
    expect(effectiveSendBudget({ outboundBudgetPerDay: 5 }, 0)).toBe(5);
    expect(effectiveSendBudget({ outboundBudgetPerDay: 500 }, 0)).toBe(100);
  });
  test("before the first settings push an Account has the spec defaults and the new-Account budget", () => {
    const { clock, store } = setup();
    const settings = store.settings();
    expect(settings).toMatchObject({
      quotaHardBytes: 5_500_000_000,
      quotaSoftBytes: 5_000_000_000,
      spamThresholds: { spam: 6, suspicious: 3.5 },
    });
    expect(effectiveSendBudget(settings, clock.now)).toBe(100);
  });
});

describe("content blob union and database quota", () => {
  test("deletes a shared hash only after every root is due and subtracts once", () => {
    const { clock, db, deliver, store } = setup();
    const emailId = deliver({ blobHash: "shared", size: 500 });
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    store
      .createSieveScript({
        astJson: "{}",
        blobHash: "shared",
        blobSize: 500,
        name: "shared",
        scriptText: "keep;",
      })
      .unwrap();
    const submissionId = store
      .createSubmission({
        emailId,
        envelope: {},
        holdUntil: null,
        identityId,
        mimeHash: "shared",
        mimeSize: 500,
        origin: "jmap",
        recipients: ["to@example.test"],
        threadId: store.getEmail(emailId)?.threadId ?? "",
        undoWindowSeconds: 30,
      })
      .unwrap().id;
    expect(store.usage().usedBytes).toBe(500);
    store.destroyEmail(emailId).unwrap();
    expect(store.canDeleteBlob("shared", clock.now + 8 * DAY)).toBe(false);
    store.destroySieveScript(store.listSieveScripts()[0]?.id ?? "").unwrap();
    store.cancelSubmission(submissionId).unwrap();
    store.destroySubmission(submissionId).unwrap();
    db.run(
      "UPDATE sieve_blobs SET deleteAfter = ? WHERE hash = 'shared'",
      clock.now + 8 * DAY
    );
    expect(store.purgeContentBlobs(clock.now + 7 * DAY - 1).hashes).toEqual([]);
    expect(store.purgeContentBlobs(clock.now + 7 * DAY + 1).hashes).toEqual([]);
    const due = clock.now + 8 * DAY + 1;
    expect(store.purgeContentBlobs(due).hashes).toEqual(["shared"]);
    expect(store.confirmBlobDeleted("shared", due)).toBe(true);
    expect(store.usage().usedBytes).toBe(0);
    expect(store.confirmBlobDeleted("shared", due)).toBe(false);
  });

  test("handles an auxiliary-only hash and includes database size in limits", () => {
    let databaseSize = 90;
    const { clock, store } = setup({ databaseSize: () => databaseSize });
    store
      .createSieveScript({
        astJson: "{}",
        blobHash: "script-only",
        blobSize: 5,
        name: "only",
        scriptText: "keep;",
      })
      .unwrap();
    expect(store.usage().usedBytes).toBe(95);
    store.destroySieveScript(store.listSieveScripts()[0]?.id ?? "").unwrap();
    const due = clock.now + 7 * DAY + 1;
    expect(store.purgeContentBlobs(due).hashes).toEqual(["script-only"]);
    expect(store.confirmBlobDeleted("script-only", due)).toBe(true);
    expect(store.usage().usedBytes).toBe(90);
    store.writeSettings({ ...store.settings(), quotaSoftBytes: 100 });
    expect(
      store.recordUpload({ blobId: "u-over", sha256: "x", size: 11 })
    ).toMatchObject({ error: { _tag: "overQuota" } });
    // The size is read on every check: once the database shrinks, the same Upload fits.
    databaseSize = 0;
    expect(
      store.recordUpload({ blobId: "u-over", sha256: "x", size: 11 }).isOk()
    ).toBe(true);
    expect(store.usage().usedBytes).toBe(11);
  });
});
