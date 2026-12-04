import { describe, expect, test } from "vitest";

import {
  openPassword,
  sealPassword,
} from "../../../src/account/import/credential";
import {
  importPrivateHostsAllowed,
  refuseImportHost,
} from "../../../src/account/import/host";
import {
  keywordsFromFlags,
  planFolders,
  receivedAtOf,
} from "../../../src/account/import/plan";
import type { ListedFolder } from "../../../src/account/import/plan";

const folder = (
  path: string,
  specialUse: string | null = null,
  flags: string[] = []
): ListedFolder => ({ delimiter: "/", flags, path, specialUse });

describe("planFolders", () => {
  test("INBOX first, views last; roles by special use; the rest under Imported", () => {
    const planned = planFolders(
      [
        folder("[Gmail]/All Mail", "\\All"),
        folder("Work/Projects"),
        folder("[Gmail]", null, ["\\Noselect", "\\HasChildren"]),
        folder("[Gmail]/Sent Mail", "\\Sent"),
        folder("[Gmail]/Starred", "\\Flagged"),
        folder("[Gmail]/Important", null, ["\\Important"]),
        folder("[Gmail]/Spam", "\\Junk"),
        folder("INBOX"),
        folder("Gone", null, ["\\NonExistent"]),
      ],
      null
    );
    expect(planned).toEqual([
      { folder: "INBOX", target: { role: "inbox" }, view: false },
      {
        folder: "Work/Projects",
        target: { path: ["Imported", "Work", "Projects"] },
        view: false,
      },
      { folder: "[Gmail]/Sent Mail", target: { role: "sent" }, view: false },
      { folder: "[Gmail]/Spam", target: { role: "junk" }, view: false },
      { folder: "[Gmail]/All Mail", target: { role: "archive" }, view: true },
      { folder: "[Gmail]/Important", target: { role: "archive" }, view: true },
      { folder: "[Gmail]/Starred", target: { role: "archive" }, view: true },
    ]);
  });

  test("Trash and Junk are read after the real folders, whatever their names", () => {
    expect(
      planFolders(
        [
          folder("Archive2019"),
          folder("Bin", "\\Trash"),
          folder("Receipts"),
          folder("All", "\\All"),
          folder("Junk", "\\Junk"),
          folder("INBOX"),
        ],
        null
      ).map((planned) => planned.folder)
    ).toEqual(["INBOX", "Archive2019", "Receipts", "Bin", "Junk", "All"]);
  });

  test("the folderMap's path wins, and null skips a folder", () => {
    const planned = planFolders(
      [folder("INBOX"), folder("Old", "\\Archive"), folder("Noise")],
      { Noise: null, Old: "Archive/2019 / Old" }
    );
    expect(planned).toEqual([
      { folder: "INBOX", target: { role: "inbox" }, view: false },
      { folder: "Noise", target: null, view: false },
      {
        folder: "Old",
        target: { path: ["Archive", "2019", "Old"] },
        view: false,
      },
    ]);
  });

  test("a dot delimiter splits the path", () => {
    expect(
      planFolders(
        [
          {
            delimiter: ".",
            flags: [],
            path: "INBOX.Lists.cf",
            specialUse: null,
          },
        ],
        null
      )
    ).toEqual([
      {
        folder: "INBOX.Lists.cf",
        target: { path: ["Imported", "INBOX", "Lists", "cf"] },
        view: false,
      },
    ]);
  });

  test("a / inside a level of another delimiter becomes U+2215, which the store takes", () => {
    const plain = { flags: [], specialUse: null };
    expect(
      planFolders(
        [
          { ...plain, delimiter: ".", path: "Projects.a/b.Sub" },
          { ...plain, delimiter: "", path: "x/y" },
        ],
        null
      ).map((f) => f.target)
    ).toEqual([
      { path: ["Imported", "Projects", "a∕b", "Sub"] },
      { path: ["Imported", "x∕y"] },
    ]);
  });
});

describe("keywordsFromFlags", () => {
  test("system flags become JMAP keywords; other keywords are kept lowercased; junk verdicts are dropped", () => {
    expect(
      keywordsFromFlags([
        "\\Seen",
        "\\Flagged",
        "\\Answered",
        "\\Draft",
        "\\Recent",
        "$Forwarded",
        "Junk",
        "NonJunk",
        "$Junk",
        "$NotJunk",
        "$MDNSent",
        "Work",
        "bad(keyword",
      ])
    ).toEqual({
      deleted: false,
      keywords: [
        "$answered",
        "$draft",
        "$flagged",
        "$forwarded",
        "$mdnsent",
        "$seen",
        "work",
      ],
    });
  });

  test("\\Deleted is reported, not kept", () => {
    expect(keywordsFromFlags(["\\Deleted", "\\Seen"])).toEqual({
      deleted: true,
      keywords: ["$seen"],
    });
  });

  test("INTERNALDATE becomes receivedAt", () => {
    expect(receivedAtOf(new Date("2019-05-06T07:08:09Z"))).toBe(
      "2019-05-06T07:08:09.000Z"
    );
    expect(receivedAtOf("06-May-2019 09:08:09 +0200")).toBe(
      "2019-05-06T07:08:09.000Z"
    );
    expect(receivedAtOf("not a date")).toBeNull();
    expect(receivedAtOf(null)).toBeNull();
  });
});

describe("refuseImportHost", () => {
  test.each([
    "127.0.0.1",
    "10.1.2.3",
    "192.168.1.1",
    "172.16.0.9",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "[::1]",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::a00:1",
    "::127.0.0.1",
    "64:ff9b:1::1",
    "2002:7f00:1::",
    "2001:0:4136:e378::1",
    "fec0::1",
    "100::1",
    "localhost",
    "imap.localhost",
    "mail.internal",
    "nas.local",
    "router.home.arpa",
    "intranet",
    "2130706433",
    "0x7f.0.0.1",
    "127.1",
  ])("refuses %s", (host) => {
    expect(refuseImportHost(host, false)).not.toBeNull();
  });

  test.each(["104.16.1.1", "172.67.1.1", "2606:4700::1", "::ffff:104.16.1.1"])(
    "refuses Cloudflare's own %s even with the escape",
    (host) => {
      expect(refuseImportHost(host, true)).toMatch(/Cloudflare/u);
    }
  );

  test.each([
    "imap.gmail.com",
    "imap.fastmail.com",
    "93.184.216.34",
    "2001:4860:4860::8888",
  ])("allows %s", (host) => {
    expect(refuseImportHost(host, false)).toBeNull();
  });

  test("the test-only escape allows loopback, and holds only in dev", () => {
    expect(refuseImportHost("127.0.0.1", true)).toBeNull();
    expect(refuseImportHost("localhost", true)).toBeNull();
    expect(
      importPrivateHostsAllowed({
        ENVIRONMENT: "dev",
        IMPORT_ALLOW_PRIVATE_HOSTS: "1",
      })
    ).toBe(true);
    expect(
      importPrivateHostsAllowed({
        ENVIRONMENT: "staging",
        IMPORT_ALLOW_PRIVATE_HOSTS: "1",
      })
    ).toBe(false);
    expect(importPrivateHostsAllowed({ ENVIRONMENT: "dev" })).toBe(false);
  });
});

describe("the sealed password", () => {
  const key = btoa(String.fromCodePoint(...new Uint8Array(32).fill(7)));

  test("opens only for its Account and Import, and holds no clear text", async () => {
    const sealed = await sealPassword(key, "a1", "i1", "app password");
    expect(sealed).not.toContain("app password");
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(await openPassword(key, "a1", "i1", sealed)).toBe("app password");
    await expect(openPassword(key, "a1", "i2", sealed)).rejects.toThrow();
    await expect(openPassword(key, "a2", "i1", sealed)).rejects.toThrow();
    const other = btoa(String.fromCodePoint(...new Uint8Array(32).fill(8)));
    await expect(openPassword(other, "a1", "i1", sealed)).rejects.toThrow();
  });

  test("refuses a BACKUP_KEY that is not 256 bits", async () => {
    await expect(sealPassword(btoa("short"), "a1", "i1", "x")).rejects.toThrow(
      /256-bit/u
    );
  });
});
