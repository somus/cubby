import { describe, expect, test } from "vitest";

import { record } from "./fixtures";
import { DAY, setup } from "./helpers";

describe("retainUnreferencedBlob", () => {
  test("inserts a refcount-0 row due for deletion and counts its bytes once", () => {
    const { store, db, clock, sound } = setup();
    const before = store.usage().usedBytes;
    expect(
      store.retainUnreferencedBlob("orphan", 500, clock.now + 3_600_000)
    ).toBe(true);
    sound();
    expect(db.exec("SELECT * FROM blobs WHERE hash = 'orphan'")).toEqual([
      {
        deleteAfter: clock.now + 3_600_000,
        hash: "orphan",
        refcount: 0,
        size: 500,
      },
    ]);
    expect(store.usage().usedBytes).toBe(before + 500);
    expect(store.canDeleteBlob("orphan", clock.now)).toBe(false);
    expect(store.purgeContentBlobs(clock.now + 3_600_000).hashes).toEqual([
      "orphan",
    ]);
    expect(store.confirmBlobDeleted("orphan", clock.now + 3_600_000)).toBe(
      true
    );
    expect(store.usage().usedBytes).toBe(before);
    sound();
  });

  test("leaves an existing row alone and a later delivery takes the reference", () => {
    const { store, db, clock, role, sound } = setup();
    store
      .deliver(record({ blobHash: "live", size: 300 }), {
        keywords: [],
        mailboxIds: [role("inbox")],
      })
      .unwrap();
    sound();
    expect(store.retainUnreferencedBlob("live", 300, clock.now)).toBe(false);
    expect(
      db.exec("SELECT refcount, deleteAfter FROM blobs WHERE hash = 'live'")
    ).toEqual([{ deleteAfter: null, refcount: 1 }]);

    store.retainUnreferencedBlob("later", 200, clock.now + DAY);
    sound();
    const used = store.usage().usedBytes;
    store
      .deliver(record({ blobHash: "later", size: 200 }), {
        keywords: [],
        mailboxIds: [role("inbox")],
      })
      .unwrap();
    expect(
      db.exec("SELECT refcount, deleteAfter FROM blobs WHERE hash = 'later'")
    ).toEqual([{ deleteAfter: null, refcount: 1 }]);
    expect(store.usage().usedBytes).toBe(used);
    expect(store.purgeContentBlobs(clock.now + 2 * DAY).hashes).toEqual([]);
    sound();
  });
});
