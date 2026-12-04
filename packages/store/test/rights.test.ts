import type { Role } from "@cubby/model";
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import {
  addressBookLetters,
  addressBookRights,
  beyondCeiling,
  calendarLetters,
  calendarRights,
  canonical,
  isShareLetters,
  mailboxLetters,
  mailboxRights,
  ROLE_LETTERS,
  roleLetters,
  shareLetters,
  union,
} from "../src/sharing/rights";

const ROLES: Role[] = ["reader", "member", "admin"];

describe("letters", () => {
  test("are kept in canonical order, each once, unknown ones dropped", () => {
    expect(canonical("aelr0z3l")).toBe("lrea03");
    expect(union("rl", "ae", "l")).toBe("lrea");
  });

  test("Roles are RFC 4314 sets: the member submits, the admin administers", () => {
    expect(ROLE_LETTERS).toEqual({
      admin: "lrswipkxtea",
      member: "lrswipkxte",
      reader: "lrs",
    });
    expect(roleLetters(null)).toBe("");
  });

  test("a share carries read and never p", () => {
    expect(shareLetters("AddressBook", "wite")).toBe("lrwite");
    expect(shareLetters("AddressBook", "")).toBe("");
    expect(shareLetters("Mailbox", "ps")).toBe("lrs");
    expect(shareLetters("Calendar", "3")).toBe("03");
    expect(isShareLetters("AddressBook", "lrwite")).toBe(true);
    expect(isShareLetters("AddressBook", "wite")).toBe(false);
    expect(isShareLetters("AddressBook", "rl")).toBe(false);
    expect(isShareLetters("Mailbox", "lrp")).toBe(false);
    expect(isShareLetters("Calendar", "0")).toBe(true);
  });
});

describe("the grant ceiling, (new - old) within held", () => {
  test("a right the sharer lacks cannot be given", () => {
    expect(beyondCeiling("lrwitea", "", "lrwitexa")).toBe("x");
  });

  test("rights the target already holds may be rewritten or removed", () => {
    // A manager without x narrowing a preset that a full owner gave.
    expect(beyondCeiling("lrwitea", "lrwitexa", "lrwitexa")).toBeNull();
    expect(beyondCeiling("lra", "lrwitexa", "lr")).toBeNull();
    expect(beyondCeiling("lra", "lrwitexa", "")).toBeNull();
  });

  test("holds as a property: passing means every added letter is held", () => {
    const set = fc
      .subarray([..."lrswitexa"])
      .map((letters) => canonical(letters.join("")));
    fc.assert(
      fc.property(set, set, set, (held, before, after) => {
        const missing = beyondCeiling(held, before, after);
        const added = [...after].filter((letter) => !before.includes(letter));
        expect(missing === null).toBe(
          added.every((letter) => held.includes(letter))
        );
      })
    );
  });
});

describe("AddressBookRights", () => {
  test("each right is its letters", () => {
    expect(addressBookRights("lr", false)).toEqual({
      mayDelete: false,
      mayRead: true,
      mayShare: false,
      mayWrite: false,
    });
    expect(addressBookRights("lrwite", false).mayWrite).toBe(true);
    expect(addressBookRights("lrwit", false).mayWrite).toBe(false);
    expect(addressBookRights("lrxa", false)).toEqual({
      mayDelete: true,
      mayRead: true,
      mayShare: true,
      mayWrite: false,
    });
    expect(addressBookRights("lrwitexa", true).mayDelete).toBe(false);
    expect(addressBookRights("l", false).mayRead).toBe(false);
  });

  test("the Roles give what they gave before sharing, and the admin shares", () => {
    for (const role of ROLES) {
      const writes = role !== "reader";
      for (const isDefault of [false, true]) {
        expect(addressBookRights(ROLE_LETTERS[role], isDefault)).toEqual({
          mayDelete: writes && !isDefault,
          mayRead: true,
          mayShare: role === "admin",
          mayWrite: writes,
        });
      }
    }
  });

  test("JMAP rights to letters and back is stable", () => {
    const rights = fc.record({
      mayDelete: fc.boolean(),
      mayRead: fc.boolean(),
      mayShare: fc.boolean(),
      mayWrite: fc.boolean(),
    });
    fc.assert(
      fc.property(rights, (asked) => {
        const letters = addressBookLetters(asked);
        expect(addressBookRights(letters, false)).toEqual(asked);
        const stored = shareLetters("AddressBook", letters);
        expect(addressBookLetters(addressBookRights(stored, false))).toBe(
          stored
        );
      })
    );
  });
});

describe("MailboxRights", () => {
  const ALL = {
    mayAddItems: true,
    mayCreateChild: true,
    mayDelete: true,
    mayReadItems: true,
    mayRemoveItems: true,
    mayRename: true,
    maySetKeywords: true,
    maySetSeen: true,
    mayShare: true,
    maySubmit: true,
  };

  test("each row of the RFC 8621 table", () => {
    const none = Object.fromEntries(
      Object.keys(ALL).map((key) => [key, false])
    );
    const rows: [string, Partial<typeof ALL>][] = [
      ["lr", { mayReadItems: true }],
      ["l", {}],
      ["i", { mayAddItems: true }],
      ["te", { mayRemoveItems: true }],
      ["t", {}],
      ["s", { maySetSeen: true }],
      ["w", { maySetKeywords: true }],
      ["k", { mayCreateChild: true }],
      ["x", { mayDelete: true, mayRename: true }],
      ["p", { maySubmit: true }],
      ["a", { mayShare: true }],
    ];
    for (const [letters, rights] of rows) {
      expect(mailboxRights(letters, false)).toEqual({ ...none, ...rights });
    }
    expect(mailboxRights("lrswipkxtea", false)).toEqual(ALL);
    expect(mailboxRights("lrswipkxtea", true)).toEqual({
      ...ALL,
      mayDelete: false,
      mayRename: false,
    });
  });

  test("the Roles give the rights of today's Mailbox/get, with mayShare for the admin", () => {
    for (const role of ROLES) {
      const write = role !== "reader";
      for (const hasRole of [false, true]) {
        expect(mailboxRights(ROLE_LETTERS[role], hasRole)).toEqual({
          mayAddItems: write,
          mayCreateChild: write,
          mayDelete: write && !hasRole,
          mayReadItems: true,
          mayRemoveItems: write,
          mayRename: write && !hasRole,
          maySetKeywords: write,
          maySetSeen: true,
          mayShare: role === "admin",
          maySubmit: write,
        });
      }
    }
  });

  test("mayRename or mayDelete alone writes x, and the round trip folds them", () => {
    expect(mailboxLetters({ mayRename: true })).toBe("x");
    expect(mailboxLetters({ mayDelete: true })).toBe("x");
    const rights = fc.record(
      Object.fromEntries(Object.keys(ALL).map((key) => [key, fc.boolean()]))
    ) as fc.Arbitrary<typeof ALL>;
    fc.assert(
      fc.property(rights, (asked) => {
        const letters = mailboxLetters(asked);
        expect(mailboxLetters(mailboxRights(letters, false))).toBe(letters);
      })
    );
  });
});

describe("CalendarRights", () => {
  test("each row of the table, with the implied rights", () => {
    expect(calendarRights("0", false)).toEqual({
      mayDelete: false,
      mayRSVP: false,
      mayReadFreeBusy: true,
      mayReadItems: false,
      mayShare: false,
      mayUpdatePrivate: false,
      mayWriteAll: false,
      mayWriteOwn: false,
    });
    expect(calendarRights("lr", false).mayReadFreeBusy).toBe(true);
    const all = calendarRights("lrwite", false);
    expect([all.mayWriteOwn, all.mayUpdatePrivate, all.mayRSVP]).toEqual([
      true,
      true,
      true,
    ]);
    expect(calendarRights("01", false).mayWriteOwn).toBe(true);
    expect(calendarRights("02", false).mayUpdatePrivate).toBe(true);
    expect(calendarRights("03", false).mayRSVP).toBe(true);
    expect(calendarRights("0a", false).mayShare).toBe(true);
    expect(calendarRights("0x", false).mayDelete).toBe(true);
    expect(calendarRights("0x", true).mayDelete).toBe(false);
  });

  test("the Roles give the rights of today's Calendar/get, with mayShare for the admin", () => {
    for (const role of ROLES) {
      const writes = role !== "reader";
      expect(calendarRights(ROLE_LETTERS[role], false)).toEqual({
        mayDelete: writes,
        mayRSVP: writes,
        mayReadFreeBusy: true,
        mayReadItems: true,
        mayShare: role === "admin",
        mayUpdatePrivate: writes,
        mayWriteAll: writes,
        mayWriteOwn: writes,
      });
    }
  });

  test("implied rights are stored once, and the round trip is stable", () => {
    expect(
      calendarLetters({
        mayRSVP: true,
        mayReadFreeBusy: true,
        mayReadItems: true,
        mayWriteAll: true,
        mayWriteOwn: true,
      })
    ).toBe("lrwite");
    const keys = [
      "mayDelete",
      "mayRSVP",
      "mayReadFreeBusy",
      "mayReadItems",
      "mayShare",
      "mayUpdatePrivate",
      "mayWriteAll",
      "mayWriteOwn",
    ];
    const rights = fc.record(
      Object.fromEntries(keys.map((key) => [key, fc.boolean()]))
    ) as fc.Arbitrary<Record<string, boolean>>;
    fc.assert(
      fc.property(rights, (asked) => {
        const letters = calendarLetters(asked);
        expect(calendarLetters(calendarRights(letters, false))).toBe(letters);
      })
    );
  });
});
