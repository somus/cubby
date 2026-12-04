import { describe, expect, test } from "vitest";

import { position, setup } from "./helpers";

describe("identities", () => {
  test("create, read, update and destroy write Identity Changes", () => {
    const { store, sound, db, counter } = setup();
    const identityChanges = () =>
      db.exec(
        "SELECT objectId, op FROM changes WHERE type = 'Identity' AND changeId = ?",
        counter()
      );
    const id = store
      .createIdentity({
        email: "me@example.org",
        name: "Me",
        replyTo: [{ email: "r@example.org", name: null }],
      })
      .unwrap();
    sound();
    expect(identityChanges()).toEqual([{ objectId: id, op: "created" }]);
    expect(store.changePosition("Identity").unwrap()).toEqual(
      position(counter())
    );
    expect(store.getIdentity(id)).toEqual({
      bcc: null,
      email: "me@example.org",
      htmlSignature: "",
      id,
      mayDelete: true,
      name: "Me",
      replyTo: [{ email: "r@example.org", name: null }],
      textSignature: "",
    });

    expect(
      store.updateIdentity(id, { replyTo: null, textSignature: "-- me" }).isOk()
    ).toBe(true);
    sound();
    expect(identityChanges()).toEqual([{ objectId: id, op: "updated" }]);
    expect(store.getIdentity(id)).toMatchObject({
      replyTo: null,
      textSignature: "-- me",
    });

    const at = counter();
    expect(store.updateIdentity(id, { name: "Me" }).isOk()).toBe(true);
    expect(counter()).toBe(at);

    expect(store.destroyIdentity(id).isOk()).toBe(true);
    sound();
    expect(identityChanges()).toEqual([{ objectId: id, op: "destroyed" }]);
    expect(store.listIdentities()).toEqual([]);
  });

  test("ids are monotonic and never reused", () => {
    const { store } = setup();
    const a = store.createIdentity({ email: "a@example.org" }).unwrap();
    store.destroyIdentity(a).unwrap();
    const b = store.createIdentity({ email: "b@example.org" }).unwrap();
    expect(Number(b)).toBeGreaterThan(Number(a));
  });

  test("mayDelete false refuses destroy; unknown ids and a blank email are errors", () => {
    const { store, counter } = setup();
    const id = store
      .createIdentity({ email: "fixed@example.org", mayDelete: false })
      .unwrap();
    const at = counter();
    expect(store.destroyIdentity(id)).toMatchObject({
      error: { _tag: "forbidden" },
    });
    expect(store.destroyIdentity("999")).toMatchObject({
      error: { _tag: "notFound" },
    });
    expect(store.updateIdentity("999", { name: "x" })).toMatchObject({
      error: { _tag: "notFound" },
    });
    expect(store.createIdentity({ email: " " })).toMatchObject({
      error: { _tag: "invalidProperties", properties: ["email"] },
    });
    expect(counter()).toBe(at);
    expect(store.getIdentity("nope")).toBeNull();
  });
});

describe("identity email", () => {
  test("is stored trimmed", () => {
    const { store } = setup();
    const id = store.createIdentity({ email: "  me@example.org \t" }).unwrap();
    expect(store.getIdentity(id)?.email).toBe("me@example.org");
  });
});
