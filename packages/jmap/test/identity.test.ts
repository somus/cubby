import { describe, expect, it } from "vitest";

import { account, field, call, ok } from "./harness";

describe("Identity", () => {
  it("creates, reads, updates and destroys Identities as admin", async () => {
    const a = account();
    a.binding.addresses = new Set(["me@example.org"]);
    const { state } = await ok(a, "Identity/get", { ids: null });
    const set = await ok(a, "Identity/set", {
      create: {
        bad: { email: "other@example.org" },
        me: {
          email: "Me@example.org",
          name: "Me",
          replyTo: [{ email: "r@example.org", name: null }],
        },
        server: { email: "me@example.org", mayDelete: false },
      },
    });
    const id = (set.created as Record<string, { id: string }>).me?.id ?? "";
    expect((set.notCreated as Record<string, { type: string }>).bad?.type).toBe(
      "forbiddenFrom"
    );
    expect((set.notCreated as Record<string, unknown>).server).toMatchObject({
      properties: ["mayDelete"],
      type: "invalidProperties",
    });
    expect(await field(a, "Identity/get", { ids: [id] }, "list")).toEqual([
      {
        bcc: null,
        email: "Me@example.org",
        htmlSignature: "",
        id,
        mayDelete: true,
        name: "Me",
        replyTo: [{ email: "r@example.org", name: null }],
        textSignature: "",
      },
    ]);
    const update = await ok(a, "Identity/set", {
      update: { 999: { name: "x" }, [id]: { email: "x@example.org" } },
    });
    expect(
      (update.notUpdated as Record<string, { type: string }>)[id]?.type
    ).toBe("invalidProperties");
    expect(
      (update.notUpdated as Record<string, { type: string }>)["999"]?.type
    ).toBe("notFound");
    await ok(a, "Identity/set", {
      update: { [id]: { name: "New", textSignature: "--" } },
    });
    expect(a.store.getIdentity(id)).toMatchObject({
      name: "New",
      textSignature: "--",
    });
    const changes = await ok(a, "Identity/changes", { sinceState: state });
    expect(changes.created).toEqual([id]);
    expect(
      await field(a, "Identity/set", { destroy: [id] }, "destroyed")
    ).toEqual([id]);
  });

  it("reads a null signature as the default on create, and a null as the default on update", async () => {
    const a = account();
    a.binding.addresses = new Set(["me@example.org"]);
    const set = await ok(a, "Identity/set", {
      create: {
        me: {
          email: "me@example.org",
          htmlSignature: null,
          textSignature: null,
        },
        unnamed: { email: "me@example.org", name: null },
      },
    });
    const id = (set.created as Record<string, { id: string }>).me?.id ?? "";
    expect(a.store.getIdentity(id)).toMatchObject({
      htmlSignature: "",
      textSignature: "",
    });
    // name has a default too, but only a PatchObject gives null a meaning (RFC 8620 §5.3).
    expect((set.notCreated as Record<string, unknown>).unnamed).toMatchObject({
      properties: ["name"],
      type: "invalidProperties",
    });

    await ok(a, "Identity/set", {
      update: {
        [id]: { htmlSignature: "<b>Me</b>", name: "Me", textSignature: "--" },
      },
    });
    const update = await ok(a, "Identity/set", {
      update: {
        [id]: { htmlSignature: null, name: null, textSignature: null },
      },
    });
    expect(update.updated).toEqual({ [id]: null });
    expect(a.store.getIdentity(id)).toMatchObject({
      htmlSignature: "",
      name: "",
      textSignature: "",
    });
    // Nothing else is relaxed.
    const refused = await ok(a, "Identity/set", {
      update: { [id]: { email: null } },
    });
    expect(
      (refused.notUpdated as Record<string, { type: string }>)[id]?.type
    ).toBe("invalidProperties");
  });

  it("refuses creation when the address list is unavailable", async () => {
    const a = account();
    const set = await ok(a, "Identity/set", {
      create: { x: { email: "me@example.org" } },
    });
    expect((set.notCreated as Record<string, unknown>).x).toEqual({
      description: "address list unavailable",
      type: "forbidden",
    });
  });

  it("requires the admin Role for Identity/set and refuses undeletable Identities", async () => {
    const member = account("m", "member");
    const [, forbidden] = await call(member, "Identity/set", {
      create: { x: { email: "a@b" } },
    });
    expect(forbidden.type).toBe("forbidden");
    expect(await field(member, "Identity/get", {}, "list")).toEqual([]);
    const a = account();
    const fixed = a.store
      .createIdentity({ email: "fixed@example.org", mayDelete: false })
      .unwrap();
    const result = await ok(a, "Identity/set", { destroy: [fixed] });
    expect(
      (result.notDestroyed as Record<string, { type: string }>)[fixed]?.type
    ).toBe("forbidden");
  });
});
