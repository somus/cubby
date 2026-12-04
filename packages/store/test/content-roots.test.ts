// Content blob roots (Email, Submission, Sieve) share one GC: grace, re-reference, hold, abandonment.
import { describe, expect, test } from "vitest";

import { CONTENT_ROOT_TABLES } from "../src/core/content-roots";
import { DAY, setup } from "./helpers";
import type { Setup } from "./helpers";

const script = (store: Setup["store"], name: string, blobHash: string) =>
  store
    .createSieveScript({
      astJson: "{}",
      blobHash,
      blobSize: 50,
      name,
      scriptText: "keep;",
    })
    .unwrap();

const submit = (
  { store }: Pick<Setup, "store">,
  emailId: string,
  identityId: string,
  mimeHash: string
) =>
  store
    .createSubmission({
      emailId,
      envelope: {},
      holdUntil: null,
      identityId,
      mimeHash,
      mimeSize: 70,
      origin: "jmap",
      recipients: ["to@example.test"],
      threadId: store.getEmail(emailId)?.threadId ?? "",
      undoWindowSeconds: 30,
    })
    .unwrap().id;

describe("re-referencing a root during its grace", () => {
  test("a Sieve source referenced again survives the GC", () => {
    const { clock, db, sound, store } = setup();
    const first = script(store, "one", "source");
    sound();
    store.destroySieveScript(first).unwrap();
    sound();
    clock.now += 3 * DAY;
    script(store, "two", "source");
    sound();
    expect(
      db.exec(
        "SELECT refcount, deleteAfter FROM sieve_blobs WHERE hash = ?",
        "source"
      )
    ).toEqual([{ deleteAfter: null, refcount: 1 }]);
    expect(store.purgeContentBlobs(clock.now + 30 * DAY).hashes).toEqual([]);
    expect(store.usage()).toMatchObject({
      pendingReleaseBytes: 0,
      usedBytes: 50,
    });
  });

  test("a Submission's final MIME referenced again survives the GC", () => {
    const setupResult = setup();
    const { clock, db, deliver, sound, store } = setupResult;
    const identityId = store
      .createIdentity({ email: "me@example.test" })
      .unwrap();
    sound();
    const first = deliver();
    const submission = submit(setupResult, first, identityId, "mime");
    sound();
    store.cancelSubmission(submission).unwrap();
    sound();
    store.destroySubmission(submission).unwrap();
    sound();
    expect(store.usage().pendingReleaseBytes).toBe(70);
    clock.now += 3 * DAY;
    submit(setupResult, deliver(), identityId, "mime");
    sound();
    expect(
      db.exec(
        "SELECT refcount, deleteAfter FROM submission_blobs WHERE hash = ?",
        "mime"
      )
    ).toEqual([{ deleteAfter: null, refcount: 1 }]);
    expect(store.purgeContentBlobs(clock.now + 30 * DAY).hashes).toEqual(
      expect.not.arrayContaining(["mime"])
    );
    expect(store.usage().pendingReleaseBytes).toBe(0);
  });
});

describe("hold and the unified GC", () => {
  test("a held Email keeps its hash out of the GC until the hold lifts and grace passes", () => {
    const { clock, deliver, sound, store } = setup();
    const emailId = deliver({ blobHash: "held", size: 50 });
    const scriptId = script(store, "held", "held");
    sound();
    store.writeSettings({ ...store.settings(), hold: true });
    sound();
    store.destroyEmail(emailId).unwrap();
    sound();
    store.destroySieveScript(scriptId).unwrap();
    sound();
    const later = clock.now + 30 * DAY;
    expect(store.purgeContentBlobs(later).hashes).toEqual([]);
    expect(store.usage().pendingReleaseBytes).toBe(0);
    expect(store.purgeHeld().released).toBe(0);

    store.writeSettings({ ...store.settings(), hold: false });
    sound();
    expect(store.purgeHeld().released).toBe(1);
    sound();
    expect(store.usage().pendingReleaseBytes).toBe(50);
    expect(store.purgeContentBlobs(clock.now + 7 * DAY - 1).hashes).toEqual([]);
    const due = clock.now + 7 * DAY;
    expect(store.purgeContentBlobs(due).hashes).toEqual(["held"]);
    expect(store.confirmBlobDeleted("held", due)).toBe(true);
    sound();
    expect(store.usage()).toMatchObject({
      pendingReleaseBytes: 0,
      usedBytes: 0,
    });
  });
});

describe("abandoned Sieve sources", () => {
  test("become a refcount-0 root in grace, counted once and collected by the GC", () => {
    const { clock, deliver, sound, store } = setup();
    store.abandonSieveBlob("orphan", 40);
    sound();
    expect(store.usage()).toMatchObject({
      pendingReleaseBytes: 40,
      usedBytes: 40,
    });

    // A hash that is also an Email root is not counted twice.
    deliver({ blobHash: "mail", size: 60 });
    store.abandonSieveBlob("mail", 60);
    sound();
    expect(store.usage()).toMatchObject({
      pendingReleaseBytes: 40,
      usedBytes: 100,
    });

    // A live script's root is left alone.
    script(store, "live", "live");
    sound();
    store.abandonSieveBlob("live", 50);
    sound();
    expect(store.usage().usedBytes).toBe(150);

    const due = clock.now + 7 * DAY;
    expect(store.purgeContentBlobs(due).hashes).toEqual(["orphan"]);
    expect(store.confirmBlobDeleted("orphan", due)).toBe(true);
    sound();
    expect(store.usage()).toMatchObject({
      pendingReleaseBytes: 0,
      usedBytes: 110,
    });
  });
});

describe("the shared root list", () => {
  test("confirmation retains accounting when a root is referenced again after selection", () => {
    const { clock, sound, store } = setup();
    store.retainUnreferencedBlob("race", 50, clock.now);
    sound();
    expect(store.purgeContentBlobs(clock.now).hashes).toEqual(["race"]);
    script(store, "live", "race");
    sound();
    expect(store.confirmBlobDeleted("race", clock.now)).toBe(false);
    expect(store.blobStatus("race")).toBe("referenced");
    expect(store.usage().usedBytes).toBe(50);
    sound();
  });

  test("names every table shaped like a content root", () => {
    const { db } = setup();
    const tables = db
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
      )
      .map((row) => row.name)
      // A sharee's shadow of a blob (v36) mirrors a root's shape, but guards no object.
      .filter((name) => name !== "share_blobs")
      .filter((name) => {
        const columns = new Set(
          db
            .exec<{ name: string }>(
              "SELECT name FROM pragma_table_info(?)",
              name
            )
            .map((column) => column.name)
        );
        return ["hash", "size", "refcount", "deleteAfter"].every((column) =>
          columns.has(column)
        );
      });
    expect(tables).toEqual([...CONTENT_ROOT_TABLES].toSorted());
  });

  test("a hash is due only when every root is, and confirmation drops every root", () => {
    const { clock, db, store } = setup();
    for (const table of CONTENT_ROOT_TABLES) {
      db.run(
        `INSERT INTO ${table} (hash, size, refcount, deleteAfter) VALUES ('h', 1, 0, ?)`,
        clock.now - 1
      );
    }
    db.run("UPDATE sieve_blobs SET refcount = 1, deleteAfter = NULL");
    expect(store.purgeContentBlobs(clock.now).hashes).toEqual([]);
    db.run(
      "UPDATE sieve_blobs SET refcount = 0, deleteAfter = ?",
      clock.now - 1
    );
    expect(store.purgeContentBlobs(clock.now).hashes).toEqual(["h"]);
    expect(store.confirmBlobDeleted("h", clock.now)).toBe(true);
    for (const table of CONTENT_ROOT_TABLES) {
      expect(db.exec(`SELECT 1 FROM ${table}`)).toEqual([]);
    }
  });
});
