import { openNodeDb } from "@cubby/sql/node";
import { describe, expect, test } from "vitest";

import {
  decodeDataUri,
  imageDataUri,
  parseCardBlobId,
  sniffImage,
} from "../src/contacts/media";
import { LATEST_SCHEMA_VERSION, migrate } from "../src/core/migrations";
import { verifyInvariants } from "../src/invariants/invariants";
import { AccountStore } from "../src/store";
import { setup } from "./helpers";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const ascii = (text: string) => new TextEncoder().encode(text);

/** A photo Media of `bytes` octets of JPEG, as Bulwark writes one. */
const photo = (bytes = 64) => ({
  kind: "photo",
  mediaType: "image/jpeg",
  uri: imageDataUri(
    "image/jpeg",
    Uint8Array.from({ length: bytes }, (_, i) => JPEG[i] ?? i % 256)
  ),
});

describe("photo octets", () => {
  test("are sniffed for the image types a photo may be, and SVG is none", () => {
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(ascii("GIF89a..."))).toBe("image/gif");
    expect(sniffImage(ascii("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(ascii("\0\0\0\u001Cftypavif"))).toBe("image/avif");
    for (const other of [
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
      "<html>",
      "%PDF-1.7",
      "",
    ]) {
      expect(sniffImage(ascii(other))).toBeNull();
    }
  });

  test("decode from base64 and percent-encoded data: URIs, and refuse broken ones", () => {
    expect(decodeDataUri(imageDataUri("image/png", PNG))).toEqual({
      bytes: PNG,
      type: "image/png",
    });
    expect(decodeDataUri("DATA:,a%20%C3%A9")).toEqual({
      bytes: ascii("a é"),
      type: "text/plain",
    });
    expect(decodeDataUri("data:image/png;base64,***")).toBeNull();
    expect(decodeDataUri("data:,%zz")).toBeNull();
    expect(decodeDataUri("data:image/png")).toBeNull();
    expect(decodeDataUri("https://example.com/a.png")).toBeNull();
  });
});

describe("a card's photos", () => {
  test("a photo or logo that is not an image is refused, and so is any other kind inline", () => {
    const { store } = setup();
    const book = String(store.listAddressBooks()[0]?.id);
    const create = (media: Record<string, unknown>) =>
      store.createCard({ addressBookIds: [book], card: { media } });
    for (const uri of [
      `data:image/svg+xml;base64,${btoa("<svg/>")}`,
      "data:image/jpeg;base64,bm90IGFuIGltYWdl",
      "data:image/jpeg;base64,!!",
    ]) {
      expect(create({ p: { kind: "photo", uri } })).toMatchObject({
        error: { properties: ["media"] },
      });
      expect(create({ l: { kind: "logo", uri } })).toMatchObject({
        error: { properties: ["media"] },
      });
    }
    expect(
      create({ s: { kind: "sound", uri: "data:audio/ogg;base64,T2dnUw==" } })
    ).toMatchObject({ error: { properties: ["media"] } });
    expect(
      create({ r: { kind: "sound", uri: "https://example.com/a.ogg" } })
    ).toMatchObject({ value: { id: expect.any(String) } });
  });

  test("an inline photo is stored under the type its octets have, whatever it was sent as", () => {
    const { store } = setup();
    const book = String(store.listAddressBooks()[0]?.id);
    const typed = {
      kind: "photo",
      mediaType: "image/png",
      uri: imageDataUri("image/png", PNG),
    };
    const created = store
      .createCard({
        addressBookIds: [book],
        card: {
          media: {
            html: {
              kind: "photo",
              mediaType: "text/html",
              uri: `data:text/html,${[...PNG].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("")}`,
            },
            same: typed,
          },
        },
      })
      .unwrap();
    expect(created.set.media).toEqual({ html: typed, same: typed });
    expect(store.getCards([created.id]).get(created.id)?.card.media).toEqual({
      html: typed,
      same: typed,
    });
    // A Card already typed so reports nothing.
    const plain = store
      .createCard({
        addressBookIds: [book],
        card: { media: { same: typed }, uid: "typed" },
      })
      .unwrap();
    expect(plain.set.media).toBeUndefined();
  });

  test("get names each data: Media by a blobId, inline until the budget, then by blobId alone", () => {
    const { db, store } = setup();
    const book = String(store.listAddressBooks()[0]?.id);
    const ids = [1, 2, 3].map(
      (i) =>
        store
          .createCard({
            addressBookIds: [book],
            card: {
              media: {
                far: { kind: "photo", uri: "https://example.com/a.jpg" },
                p: photo(300),
              },
              uid: `u${i}`,
            },
          })
          .unwrap().id
    );
    const inlineOne = (photo(300).uri.length * 3) / 2;
    const rendered = store
      .renderCards(ids.toReversed(), {
        budget: Number.MAX_SAFE_INTEGER,
        inline: inlineOne,
      })
      .unwrap();
    const media = (id: string) =>
      rendered.get(id)?.card.media as Record<string, Record<string, unknown>>;
    const change = (id: string) =>
      db.exec<{ c: number }>(
        "SELECT updatedChange AS c FROM cards WHERE id = ?",
        Number(id)
      )[0]?.c;
    const [first, second, third] = ids as [string, string, string];
    expect(media(first)?.p).toEqual({
      blobId: `k${first}-${change(first)}-p`,
      kind: "photo",
      mediaType: "image/jpeg",
      uri: photo(300).uri,
    });
    // The second card's photo passes the inline budget, so it and every later one is a blobId.
    for (const id of [second, third]) {
      expect(media(id)?.p).toEqual({
        blobId: `k${id}-${change(id)}-p`,
        kind: "photo",
        mediaType: "image/jpeg",
      });
      expect(media(id)?.far).toEqual({
        kind: "photo",
        uri: "https://example.com/a.jpg",
      });
    }
    // What the store keeps is the card as written, with no blobId.
    expect(store.getCards([second]).get(second)?.card.media).toEqual({
      far: { kind: "photo", uri: "https://example.com/a.jpg" },
      p: photo(300),
    });
  });

  test("get refuses cards past the budget, counting only the photos it inlines", () => {
    const { db, store } = setup();
    const book = String(store.listAddressBooks()[0]?.id);
    const ids = [1, 2].map(
      (i) =>
        store
          .createCard({
            addressBookIds: [book],
            card: { media: { p: photo(30_000) }, uid: `u${i}` },
          })
          .unwrap().id
    );
    const sizes = db.exec<{ size: number; mediaBytes: number }>(
      "SELECT size, mediaBytes FROM cards ORDER BY id"
    );
    const total = sizes.reduce((sum, row) => sum + row.size, 0);
    expect(
      store.renderCards(ids, { budget: total - 1, inline: total })
    ).toMatchObject({ error: { _tag: "tooLarge" } });
    // With nothing inline, the photos' octets no longer count.
    const bare = total - sizes.reduce((sum, row) => sum + row.mediaBytes, 0);
    expect(store.renderCards(ids, { budget: bare, inline: 0 }).isOk()).toBe(
      true
    );
  });

  test("a k blobId reads its photo until the card changes, and nothing else", () => {
    const { store } = setup();
    const book = String(store.listAddressBooks()[0]?.id);
    const { id } = store
      .createCard({
        addressBookIds: [book],
        card: {
          media: {
            "p-1_x": { kind: "photo", uri: imageDataUri("image/png", PNG) },
          },
        },
      })
      .unwrap();
    const blobId = (key: string) => {
      const media = store
        .renderCards([id], { budget: 1e9, inline: 1e9 })
        .unwrap()
        .get(id)?.card.media as Record<string, { blobId: string }> | undefined;
      return media?.[key]?.blobId ?? "";
    };
    const before = blobId("p-1_x");
    expect(parseCardBlobId(before)).toMatchObject({
      cardId: Number(id),
      key: "p-1_x",
    });
    expect(store.cardMedia(before)).toEqual(PNG);
    for (const other of [
      before.replace("p-1_x", "missing"),
      `k999-1-p`,
      "k1-1-__proto__/x",
      "b1",
    ]) {
      expect(store.cardMedia(other)).toBeNull();
    }
    const current = store.getCards([id]).get(id);
    store
      .replaceCard(id, {
        addressBookIds: current?.addressBookIds ?? [],
        card: { ...current?.card, name: { full: "Renamed" } },
      })
      .unwrap();
    expect(store.cardMedia(before)).toBeNull();
    expect(store.cardMedia(blobId("p-1_x"))).toEqual(PNG);
  });
});

describe("a card's photos are kept apart from its JSON", () => {
  test("in card_media, read back whole, and rewritten or removed with the card", () => {
    const { db, store, sound } = setup();
    const book = String(store.listAddressBooks()[0]?.id);
    const far = { kind: "photo", uri: "https://example.com/a.jpg" };
    const long = `k${"x".repeat(200)}`;
    const { id } = store
      .createCard({
        addressBookIds: [book],
        card: { media: { far, [long]: photo(10), p: photo(100) } },
      })
      .unwrap();
    const stored = () =>
      JSON.parse(
        db.exec<{ cardJson: string }>("SELECT cardJson FROM cards")[0]
          ?.cardJson ?? "{}"
      ).media;
    const rows = () =>
      db.exec("SELECT cardId, key, mediaType, uri FROM card_media");
    // Only the photo a blobId names moves; a remote one and one under a longer key stay.
    expect(stored()).toEqual({
      far,
      [long]: photo(10),
      p: { kind: "photo", mediaType: "image/jpeg" },
    });
    expect(rows()).toEqual([
      {
        cardId: Number(id),
        key: "p",
        mediaType: "image/jpeg",
        uri: photo(100).uri,
      },
    ]);
    const read = () => store.getCards([id]).get(id)?.card.media;
    expect(read()).toEqual({ far, [long]: photo(10), p: photo(100) });
    sound();

    const card = store.getCards([id]).get(id)?.card;
    store
      .replaceCard(id, {
        addressBookIds: [book],
        card: { ...card, media: { far, q: photo(50) } },
      })
      .unwrap();
    expect(rows()).toMatchObject([{ key: "q", uri: photo(50).uri }]);
    expect(read()).toEqual({ far, q: photo(50) });
    sound();

    store.destroyCard(id).unwrap();
    expect(rows()).toEqual([]);
    sound();
  });

  test("v21 moves the photos of a card stored whole, and runs again on a store moved back", () => {
    const db = openNodeDb();
    migrate(db, 20);
    const store = new AccountStore(db);
    store.initialize("a");
    const legacy = {
      "@type": "Card",
      media: {
        bare: { kind: "logo", uri: imageDataUri("image/png", PNG) },
        far: { kind: "photo", uri: "https://example.com/a.jpg" },
        p: photo(100),
      },
      uid: "legacy",
      version: "1.0",
    };
    const json = JSON.stringify(legacy);
    db.run(
      `INSERT INTO cards (uid, kind, created, updated, searchText, cardJson, size, mediaBytes,
         createdChange, updatedChange) VALUES ('legacy', 'individual', 0, 0, ' ', ?, ?, 0, 1, 1)`,
      json,
      new TextEncoder().encode(json).length
    );
    const id = String(db.exec<{ id: number }>("SELECT id FROM cards")[0]?.id);
    db.run(
      "INSERT INTO card_books (bookId, cardId) VALUES (?, ?)",
      Number(store.listAddressBooks()[0]?.id),
      Number(id)
    );
    db.run(
      "UPDATE meta SET value = (SELECT count(*) FROM cards) WHERE key = 'card_count'"
    );
    db.run("UPDATE meta SET value = ? WHERE key = 'card_bytes'", json.length);
    expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
    const media = () =>
      db.exec("SELECT key, mediaType FROM card_media ORDER BY key");
    // A Media without its own mediaType is given its URI's.
    expect(media()).toEqual([
      { key: "bare", mediaType: "image/png" },
      { key: "p", mediaType: "image/jpeg" },
    ]);
    expect(store.getCards([id]).get(id)?.card).toEqual(legacy);
    expect(verifyInvariants(db)).toEqual([]);
    db.run("UPDATE cards SET mediaBytes = 0");
    db.run("UPDATE meta SET value = 17 WHERE key = 'schema_version'");
    expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(media()).toHaveLength(2);
    expect(store.getCards([id]).get(id)?.card).toEqual(legacy);
    expect(verifyInvariants(db)).toEqual([]);
  });
});

test("v19 counts the data: Media octets of the cards it finds, and runs again on a store moved back", () => {
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db);
  store.initialize("a");
  const book = String(store.listAddressBooks()[0]?.id);
  store
    .createCard({
      addressBookIds: [book],
      card: {
        media: {
          far: { kind: "photo", uri: "https://example.com/a.jpg" },
          p: photo(100),
          [`k${"x".repeat(200)}`]: photo(10),
        },
      },
    })
    .unwrap();
  const bytes = () =>
    db.exec<{ n: number }>("SELECT mediaBytes AS n FROM cards")[0]?.n;
  const counted = bytes();
  expect(counted).toBe(new TextEncoder().encode(photo(100).uri).length);
  db.run("UPDATE cards SET mediaBytes = 0");
  db.run("UPDATE meta SET value = 17 WHERE key = 'schema_version'");
  expect(migrate(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(bytes()).toBe(counted);
  expect(verifyInvariants(db)).toEqual([]);
});
