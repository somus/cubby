import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { account, field, ok } from "./harness";
import type { Account } from "./harness";

type Objects = Record<string, Record<string, unknown>>;

const JPEG = Uint8Array.from({ length: 600 }, (_, i) =>
  i < 3 ? ([0xff, 0xd8, 0xff][i] ?? 0) : i % 251
);
const dataUri = (type: string, bytes: Uint8Array) =>
  `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;

const bookOf = (a: Account) => String(a.store.listAddressBooks()[0]?.id);

/** An Upload of `bytes`, recorded as the Worker records one. */
let uploads = 0;
const upload = (a: Account, bytes: Uint8Array): string => {
  uploads += 1;
  const blobId = `uphoto${uploads}`;
  a.blobs.uploads.set(blobId, bytes);
  a.store
    .recordUpload({
      blobId,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    })
    .unwrap();
  return blobId;
};

const mediaOf = async (a: Account, id: string) => {
  const [card] = (await field(
    a,
    "ContactCard/get",
    { ids: [id], properties: ["media"] },
    "list"
  )) as Objects[];
  return card?.media as Objects;
};

describe("ContactCard photos by blobId", () => {
  it("puts an uploaded image in as a data: URI, reports it, and names it by a k blobId", async () => {
    const a = account();
    const blobId = upload(a, JPEG);
    const set = await ok(a, "ContactCard/set", {
      create: {
        c: {
          addressBookIds: { [bookOf(a)]: true },
          media: { p: { blobId, kind: "photo" } },
        },
      },
    });
    const created = (set.created as Objects).c ?? {};
    expect(created.media).toEqual({
      p: {
        kind: "photo",
        mediaType: "image/jpeg",
        uri: dataUri("image/jpeg", JPEG),
      },
    });
    const id = String(created.id);
    const media = await mediaOf(a, id);
    expect(media.p).toEqual({
      blobId: expect.stringMatching(new RegExp(`^k${id}-\\d+-p$`, "u")),
      kind: "photo",
      mediaType: "image/jpeg",
      uri: dataUri("image/jpeg", JPEG),
    });
    // The k blobId is a blob of the Account: Blob/get reads the photo's octets.
    const blob = await ok(a, "Blob/get", {
      ids: [media.p?.blobId],
      properties: ["data:asBase64", "size"],
    });
    expect(blob.list).toEqual([
      {
        "data:asBase64": Buffer.from(JPEG).toString("base64"),
        id: media.p?.blobId,
        size: JPEG.length,
      },
    ]);
  });

  it("refuses an upload that is no image, SVG included, an unknown blob and one too large", async () => {
    const a = account();
    const book = bookOf(a);
    const svg = upload(
      a,
      new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')
    );
    const text = upload(a, new TextEncoder().encode("hello"));
    const big = upload(
      a,
      Uint8Array.from({ length: 200 * 1024 }, (_, i) => JPEG[i % 3] ?? 0)
    );
    const card = (blobId: string) => ({
      addressBookIds: { [book]: true },
      media: { p: { blobId, kind: "photo" } },
    });
    const set = await ok(a, "ContactCard/set", {
      create: {
        big: card(big),
        missing: card("unope"),
        svg: card(svg),
        text: card(text),
      },
    });
    expect(set.created).toBeNull();
    expect(set.notCreated).toMatchObject({
      big: { type: "tooLarge" },
      missing: { type: "blobNotFound" },
      svg: { properties: ["media"], type: "invalidProperties" },
      text: { properties: ["media"], type: "invalidProperties" },
    });
  });

  it("a stale k blobId finds nothing once the card changes, and an echoed one keeps the photo", async () => {
    const a = account();
    const { id } = a.store
      .createCard({
        addressBookIds: [bookOf(a)],
        card: {
          media: { p: { kind: "photo", uri: dataUri("image/jpeg", JPEG) } },
        },
      })
      .unwrap();
    const before = await mediaOf(a, id);
    // A client writing back what get gave it keeps the photo, and the server changed nothing.
    const echoed = await ok(a, "ContactCard/set", {
      update: { [id]: { media: before, name: { full: "Renamed" } } },
    });
    expect((echoed.updated as Objects)[id]).toEqual({
      updated: expect.any(String),
    });
    const after = await mediaOf(a, id);
    expect(after.p?.uri).toBe(dataUri("image/jpeg", JPEG));
    expect(after.p?.blobId).not.toBe(before.p?.blobId);
    expect(
      await field(a, "Blob/get", { ids: [before.p?.blobId] }, "notFound")
    ).toEqual([before.p?.blobId]);
    const set = await ok(a, "ContactCard/set", {
      create: {
        fresh: {
          addressBookIds: { [bookOf(a)]: true },
          media: { p: { blobId: after.p?.blobId, kind: "photo" } },
        },
        stale: {
          addressBookIds: { [bookOf(a)]: true },
          media: { p: { blobId: before.p?.blobId, kind: "photo" } },
        },
      },
    });
    expect(set.notCreated).toMatchObject({
      stale: { type: "blobNotFound" },
    });
    expect((set.created as Objects).fresh?.media).toEqual({
      p: {
        kind: "photo",
        mediaType: "image/jpeg",
        uri: dataUri("image/jpeg", JPEG),
      },
    });
  });

  it("a Media's blobId replaces its photo only where the Media names no uri", async () => {
    const a = account();
    const png = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1,
    ]);
    const { id } = a.store
      .createCard({
        addressBookIds: [bookOf(a)],
        card: {
          media: { p: { kind: "photo", uri: dataUri("image/jpeg", JPEG) } },
        },
      })
      .unwrap();
    const replaced = await ok(a, "ContactCard/set", {
      update: {
        [id]: { "media/p": { blobId: upload(a, png), kind: "photo" } },
      },
    });
    expect((replaced.updated as Objects)[id]?.media).toEqual({
      p: {
        kind: "photo",
        mediaType: "image/png",
        uri: dataUri("image/png", png),
      },
    });
    // Beside a uri a blobId is dropped unread: one from another Account, as an export carries,
    // copies nothing in.
    const other = account("a2");
    const foreign = other.store
      .createCard({
        addressBookIds: [bookOf(other)],
        card: {
          media: { q: { kind: "photo", uri: dataUri("image/png", png) } },
        },
      })
      .unwrap().id;
    const kept = await ok(a, "ContactCard/set", {
      update: {
        [id]: {
          "media/p/blobId": `k${foreign}-1-q`,
          "media/p/mediaType": "image/jpeg",
          "media/p/uri": dataUri("image/jpeg", JPEG),
        },
      },
    });
    expect((kept.updated as Objects)[id]).toEqual({
      updated: expect.any(String),
    });
    const media = await mediaOf(a, id);
    expect(media.p?.uri).toBe(dataUri("image/jpeg", JPEG));
  });
});

describe("ContactCard/get and inline photos", () => {
  it("answers photos inline up to the call's budget, then by blobId alone", async () => {
    const a = account();
    const book = bookOf(a);
    // 30 photos of about 150 KiB of data: URI: the budget, 4 MiB, holds 27 of them.
    const photo = dataUri(
      "image/jpeg",
      Uint8Array.from({ length: 110 * 1024 }, (_, i) => JPEG[i] ?? i % 251)
    );
    const ids = Array.from(
      { length: 30 },
      (_, i) =>
        a.store
          .createCard({
            addressBookIds: [book],
            card: { media: { p: { kind: "photo", uri: photo } }, uid: `u${i}` },
          })
          .unwrap().id
    );
    const list = (await field(
      a,
      "ContactCard/get",
      { ids, properties: ["media"] },
      "list"
    )) as { id: string; media: Objects }[];
    const inline = list.filter((card) => card.media.p?.uri !== undefined);
    expect(inline.map((card) => card.id)).toEqual(ids.slice(0, 27));
    for (const card of list) {
      expect(card.media.p).toMatchObject({
        blobId: expect.stringMatching(/^k\d+-\d+-p$/u),
        kind: "photo",
        mediaType: "image/jpeg",
      });
    }
  });
});
