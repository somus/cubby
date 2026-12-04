import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { runCli } from "../src/commands";

const CONTACTS = "urn:ietf:params:jmap:contacts";
const fixtures = path.resolve(import.meta.dirname, "../fixtures");

const directories: string[] = [];
const temporary = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cubby-contacts-"));
  directories.push(directory);
  return directory;
};
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});

type Args = Record<string, unknown>;
interface StoredCard {
  id: string;
  addressBookIds: Record<string, boolean>;
  card: Args;
}
interface FakeAccount {
  books: { id: string; name: string; isDefault: boolean }[];
  cards: StoredCard[];
}
type Method = (account: FakeAccount, args: Args) => Args;

/** The fake server's download route for a `k` photo blobId: the photo's octets, or 404. */
const photoDownload = (
  accounts: Record<string, FakeAccount>,
  pathname: string
): Response => {
  const blob =
    /^\/jmap\/download\/(?<account>[^/]+)\/k(?<card>[^-]+)-1-(?<key>[^/]+)\//u.exec(
      pathname
    )?.groups;
  const stored = accounts[blob?.account ?? ""]?.cards.find(
    (card) => card.id === blob?.card
  );
  const media = stored?.card.media as Record<string, Args> | undefined;
  const uri = String(media?.[blob?.key ?? ""]?.uri ?? "");
  return uri
    ? new Response(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"))
    : new Response(null, { status: 404 });
};

/** A JMAP server with just enough of RFC 9610 for the vCard commands; it records each call. */
const fakeServer = (
  accounts: Record<string, FakeAccount>,
  options: {
    queryLimit?: number;
    vanish?: string[];
    /** Octets of data: photos one ContactCard/get answers inline, as Cubby does (K6). */
    inlinePhotos?: number;
  } = {}
) => {
  let next = 0;
  const calls: { name: string; args: Args }[] = [];
  const methods: Record<string, Method> = {
    "AddressBook/get": (account) => ({ list: account.books }),
    "ContactCard/get": (account, args) => {
      const ids = args.ids as string[];
      let inline = options.inlinePhotos ?? Infinity;
      /** Cubby's rendering: every data: Media gets a k blobId; past the budget, no uri. */
      const render = (card: StoredCard): Args => {
        const media = card.card.media as Record<string, Args> | undefined;
        if (!media) {
          return card.card;
        }
        const rendered = Object.fromEntries(
          Object.entries(media).map(([key, entry]) => {
            const uri = String(entry.uri);
            inline -= uri.length;
            const { uri: _uri, ...rest } = entry;
            return [
              key,
              {
                ...(inline >= 0 ? entry : rest),
                blobId: `k${card.id}-1-${key}`,
              },
            ];
          })
        );
        return { ...card.card, media: rendered };
      };
      return {
        list: account.cards
          .filter(
            (card) =>
              ids.includes(card.id) && !options.vanish?.includes(card.id)
          )
          .map((card) => ({
            ...render(card),
            addressBookIds: card.addressBookIds,
            id: card.id,
          })),
      };
    },
    "ContactCard/query": (account, args) => {
      const bookId = (args.filter as Args).inAddressBook as string;
      const ids = account.cards
        .filter((card) => card.addressBookIds[bookId])
        .map((card) => card.id);
      const start =
        args.anchor === undefined ? 0 : ids.indexOf(args.anchor as string) + 1;
      const limit = Math.min(
        args.limit as number,
        options.queryLimit ?? Infinity
      );
      return { ids: ids.slice(start, start + limit), limit };
    },
    "ContactCard/set": (account, args) => {
      const created: Args = {};
      const notCreated: Args = {};
      for (const [key, raw] of Object.entries(
        args.create as Record<string, Args>
      )) {
        const { addressBookIds, ...card } = raw;
        if (JSON.stringify(card).includes('"blobId"')) {
          // A blobId names a blob of the Account it came from, never this one's.
          notCreated[key] = { type: "blobNotFound" };
          continue;
        }
        if (account.cards.some((stored) => stored.card.uid === card.uid)) {
          notCreated[key] = { type: "alreadyExists" };
          continue;
        }
        if (card.kind !== undefined && card.kind !== "group" && card.members) {
          notCreated[key] = {
            description: "members needs kind group",
            type: "invalidProperties",
          };
          continue;
        }
        next += 1;
        const id = `c${next}`;
        account.cards.push({
          addressBookIds: addressBookIds as Record<string, boolean>,
          card: { uid: `urn:uuid:made-${next}`, ...card },
          id,
        });
        created[key] = { id };
      }
      return { created, notCreated };
    },
  };
  const fetcher = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer app-password"
    );
    if (url.pathname.startsWith("/jmap/download/")) {
      return Promise.resolve(photoDownload(accounts, url.pathname));
    }
    if (url.pathname === "/.well-known/jmap") {
      return Promise.resolve(
        Response.json({
          accounts: Object.fromEntries(
            Object.keys(accounts).map((id) => [id, { isReadOnly: false }])
          ),
          capabilities: {
            [CONTACTS]: {},
            "urn:ietf:params:jmap:core": {
              maxObjectsInGet: 3,
              maxObjectsInSet: 2,
              maxSizeUpload: 1_000_000,
            },
          },
          downloadUrl:
            "http://localhost:8787/jmap/download/{accountId}/{blobId}/{name}?type={type}",
        })
      );
    }
    const body = JSON.parse(String(init?.body)) as {
      using: string[];
      methodCalls: [string, Args, string][];
    };
    expect(body.using).toContain(CONTACTS);
    return Promise.resolve(
      Response.json({
        methodResponses: body.methodCalls.map(([name, args, tag]) => {
          calls.push({ args, name });
          return [
            name,
            (methods[name] as Method)(
              accounts[args.accountId as string] as FakeAccount,
              args
            ),
            tag,
          ];
        }),
      })
    );
  };
  return { calls, fetcher: fetcher as typeof fetch };
};

const cli = async (args: string[], fetcher: typeof fetch) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli([...args, "--json"], {
    env: {
      CUBBY_TOKEN: "app-password",
      CUBBY_URL: "http://localhost:8787",
    },
    fetch: fetcher,
    sleep: () => Promise.resolve(),
    stderr: (line) => stderr.push(line),
    stdout: (line) => stdout.push(line),
  });
  return { code, stderr, stdout: stdout.join("\n") };
};

const account = (): FakeAccount => ({
  books: [
    { id: "b-default", isDefault: true, name: "Contacts" },
    { id: "b-work", isDefault: false, name: "Work/Clients" },
  ],
  cards: [],
});

const vcard = (...lines: string[]) =>
  ["BEGIN:VCARD", "VERSION:4.0", ...lines, "END:VCARD", ""].join("\r\n");

/** A JPEG `data:` URI of 150,000 octets, different for each `index`. */
const photo = (index: number) =>
  `data:image/jpeg;base64,${Buffer.from(
    Uint8Array.from({ length: 150_000 }, (_, i) =>
      i < 3 ? ([0xff, 0xd8, 0xff][i] ?? 0) : (i + index) % 251
    )
  ).toString("base64")}`;

describe("account import-contacts", () => {
  test("imports a file's cards in batches, counts a known uid as a duplicate and reports each failure in its place", async () => {
    const target = account();
    target.cards.push({
      addressBookIds: { "b-default": true },
      card: { "@type": "Card", uid: "urn:uuid:known", version: "1.0" },
      id: "old",
    });
    const server = fakeServer({ a1: target });
    const directory = await temporary();
    const file = path.join(directory, "cards.vcf");
    const v3 = await readFile(path.join(fixtures, "contacts-v3.vcf"));
    await writeFile(
      file,
      Buffer.concat([
        v3,
        Buffer.from(vcard("UID:urn:uuid:known", "FN:Known")),
        Buffer.from(vcard("FN:Broken", "no colon")),
        // A fold that splits the two bytes of ü.
        Buffer.from("BEGIN:VCARD\r\nVERSION:4.0\r\nFN:M\u00C3", "latin1"),
        Buffer.from("\r\n \u00BCller\r\nEND:VCARD\r\n", "latin1"),
        Buffer.from(vcard(`NOTE:${"x".repeat(300 * 1024)}`)),
        Buffer.from(vcard(`NOTE:${"x".repeat(1100 * 1024)}`)),
        Buffer.from(vcard("KIND:individual", "MEMBER:urn:uuid:a")),
        Buffer.from(vcard("FN:Last")),
      ])
    );
    const imported = await cli(
      ["account", "import-contacts", "a1", file],
      server.fetcher
    );
    expect(imported.code).toBe(1);
    expect(JSON.parse(imported.stdout)).toEqual({
      accountId: "a1",
      addressBookId: "b-default",
      created: 3,
      duplicates: 1,
      failed: [
        {
          card: 3,
          description: '"no colon" is not a vCard line',
          type: "invalidVCard",
        },
        {
          card: 5,
          description: expect.stringMatching(
            /over the 262144 the server keeps/u
          ),
          type: "tooLarge",
        },
        {
          card: 6,
          description: "a vCard is over 1048576 bytes",
          type: "invalidVCard",
        },
        {
          card: 7,
          description: "members needs kind group",
          type: "invalidProperties",
        },
      ],
      read: 8,
    });
    const sets = server.calls.filter((call) => call.name === "ContactCard/set");
    expect(sets.map((call) => Object.keys(call.args.create as Args))).toEqual([
      ["c1", "c2"],
      ["c4", "c7"],
      ["c8"],
    ]);
    const names = target.cards.map(
      (card) => (card.card.name as Args | undefined)?.full
    );
    expect(names).toEqual([undefined, "Dr. John Smith, Jr.", "Müller", "Last"]);
    expect(target.cards.every((card) => card.addressBookIds["b-default"])).toBe(
      true
    );

    const again = await cli(
      [
        "account",
        "import-contacts",
        "a1",
        path.join(fixtures, "contacts-v3.vcf"),
        "--address-book",
        "Work/Clients",
      ],
      server.fetcher
    );
    expect(JSON.parse(again.stdout)).toMatchObject({
      addressBookId: "b-work",
      created: 0,
      duplicates: 1,
    });
  });

  test("refuses an unknown AddressBook, a missing file, a directory and a fixed idempotency key", async () => {
    const server = fakeServer({ a1: account() });
    const directory = await temporary();
    const file = path.join(directory, "one.vcf");
    await writeFile(file, vcard("FN:One"));
    const unknown = await cli(
      ["account", "import-contacts", "a1", file, "--address-book", "Nope"],
      server.fetcher
    );
    expect(unknown.code).toBe(5);
    expect(unknown.stderr.join("\n")).toContain("has no AddressBook Nope");
    const refused = await Promise.all(
      [path.join(directory, "missing.vcf"), directory].map((source) =>
        cli(["account", "import-contacts", "a1", source], server.fetcher)
      )
    );
    expect(refused.map((result) => result.code)).toEqual([2, 2]);
    const keyed = await cli(
      ["account", "import-contacts", "a1", file, "--idempotency-key", "k"],
      server.fetcher
    );
    expect(keyed.code).toBe(2);
  });
});

describe("account export --contacts", () => {
  test("writes one vCard file per AddressBook, pages and batches, and a re-import gives the same cards", async () => {
    const source = account();
    const card = JSON.parse(
      await readFile(path.join(fixtures, "contacts-card.json"), "utf-8")
    ) as Args;
    source.cards.push(
      { addressBookIds: { "b-default": true, "b-work": true }, card, id: "k1" },
      ...Array.from({ length: 6 }, (_, index) => ({
        addressBookIds: { "b-default": true },
        card: {
          "@type": "Card",
          emails: { e1: { address: `p${index}@example.com` } },
          name: { full: `Person ${index}` },
          uid: `urn:uuid:p${index}`,
          version: "1.0",
        },
        id: `k${index + 2}`,
      }))
    );
    source.books.push({ id: "b-case", isDefault: false, name: "contacts" });
    const target = account();
    const server = fakeServer(
      { a1: source, a2: target },
      { queryLimit: 2, vanish: ["k4"] }
    );
    const out = path.join(await temporary(), "export");
    const exported = await cli(
      ["account", "export", "a1", "--contacts", "--out", out],
      server.fetcher
    );
    expect(exported.code).toBe(0);
    expect(JSON.parse(exported.stdout)).toEqual({
      accountId: "a1",
      addressBooks: 3,
      files: [
        { addressBook: "Contacts", cards: 6, file: "Contacts.vcf" },
        { addressBook: "Work/Clients", cards: 1, file: "Work_Clients.vcf" },
        { addressBook: "contacts", cards: 0, file: "contacts (2).vcf" },
      ],
      out,
      vanished: 1,
      written: 7,
    });
    const written = await readdir(out);
    expect(written.toSorted()).toEqual(
      ["Contacts.vcf", "Work_Clients.vcf", "contacts (2).vcf"].toSorted()
    );
    const gets = server.calls.filter((call) => call.name === "ContactCard/get");
    expect(gets.every((call) => (call.args.ids as string[]).length <= 3)).toBe(
      true
    );
    const text = await readFile(path.join(out, "Contacts.vcf"), "utf-8");
    expect(
      text.startsWith("BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:card-1\r\n")
    ).toBe(true);
    expect(text).not.toContain("addressBookIds");

    const reimported = await cli(
      ["account", "import-contacts", "a2", path.join(out, "Contacts.vcf")],
      server.fetcher
    );
    expect(JSON.parse(reimported.stdout)).toMatchObject({
      created: 6,
      failed: [],
    });
    expect(target.cards.map((stored) => stored.card)).toEqual(
      source.cards
        .filter((stored) => stored.id !== "k4")
        .map((stored) => stored.card)
    );
  });

  test("photos past the server's inline budget are downloaded, and a re-import gives the same photos", async () => {
    const source = account();
    // 30 photos of 200 KB of data: URI: 6 MB, past the 4 MiB budget.
    source.cards.push(
      ...Array.from({ length: 30 }, (_, index) => ({
        addressBookIds: { "b-default": true },
        card: {
          "@type": "Card",
          media: {
            p: { kind: "photo", mediaType: "image/jpeg", uri: photo(index) },
          },
          name: { full: `Person ${index}` },
          uid: `urn:uuid:photo${index}`,
          version: "1.0",
        },
        id: `k${index + 1}`,
      }))
    );
    const target = account();
    const server = fakeServer(
      { a1: source, a2: target },
      { inlinePhotos: 4 * 1024 * 1024 }
    );
    const out = path.join(await temporary(), "export");
    const exported = await cli(
      ["account", "export", "a1", "--contacts", "--out", out],
      server.fetcher
    );
    expect(exported.code).toBe(0);
    const text = await readFile(path.join(out, "Contacts.vcf"), "utf-8");
    expect(text).not.toContain("blobId");
    const imported = await cli(
      ["account", "import-contacts", "a2", path.join(out, "Contacts.vcf")],
      server.fetcher
    );
    expect(JSON.parse(imported.stdout)).toMatchObject({
      created: 30,
      failed: [],
    });
    expect(target.cards.map((stored) => (stored.card.media as Args).p)).toEqual(
      source.cards.map((stored) => (stored.card.media as Args).p)
    );
  });

  test("refuses --format or --mailbox beside --contacts", async () => {
    const server = fakeServer({ a1: account() });
    const out = path.join(await temporary(), "export");
    const refused = await Promise.all(
      [
        ["--format", "mbox"],
        ["--mailbox", "Inbox"],
      ].map((extra) =>
        cli(
          ["account", "export", "a1", "--contacts", "--out", out, ...extra],
          server.fetcher
        )
      )
    );
    expect(refused.map((result) => result.code)).toEqual([2, 2]);
  });
});
