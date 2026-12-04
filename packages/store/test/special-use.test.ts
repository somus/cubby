// Special-use attributes (RFC 6154) and roles, as IMAP LIST and Sieve `:specialuse` will read them.
import {
  roleOfSpecialUse,
  SPECIAL_USE_ROLES,
  specialUseOf,
} from "@cubby/model";
import type { MailboxRole } from "@cubby/model";
import { describe, expect, test } from "vitest";

import { ROLE_MAILBOXES } from "../src/mail/mailbox-rules";

describe("special-use", () => {
  test("each role but the Inbox has one attribute, matched without regard to case; \\All and \\Flagged name none", () => {
    for (const role of ROLE_MAILBOXES) {
      const attribute = specialUseOf(role);
      expect(attribute === null).toBe(role === "inbox");
      if (attribute) {
        expect(roleOfSpecialUse(attribute.toUpperCase())).toBe(role);
      }
    }
    expect(
      Object.entries(SPECIAL_USE_ROLES).filter(([, role]) => role === null)
    ).toEqual([
      ["\\All", null],
      ["\\Flagged", null],
    ]);
    expect(roleOfSpecialUse("\\junk")).toBe<MailboxRole>("junk");
    expect(roleOfSpecialUse("Junk")).toBeNull();
    expect(roleOfSpecialUse("\\Important")).toBeNull();
  });
});
