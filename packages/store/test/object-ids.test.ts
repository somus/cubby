// IMAP object ids (RFC 8474), as IMAP and Sieve `:mailboxid` will read them.
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";

import { mailboxIdIn, objectId, parseObjectId } from "../src/core/object-ids";
import type { ObjectKind } from "../src/core/object-ids";

const KINDS: ObjectKind[] = ["Mailbox", "Email", "Thread"];
const DIRECTORY_ID = "abcdefghijklmnopqrstuvwxyz";

const accountId = fc.stringMatching(/^[a-z2-7]{26}$/u);
const jmapId = fc.integer({ max: Number.MAX_SAFE_INTEGER, min: 1 }).map(String);
const epoch = fc.integer({ max: Number.MAX_SAFE_INTEGER, min: 1 });

describe("object ids", () => {
  test("parse back to what made them, within RFC 8474's alphabet and length", () => {
    fc.assert(
      fc.property(
        accountId,
        epoch,
        fc.constantFrom(...KINDS),
        jmapId,
        (id, e, kind, value) => {
          const made = objectId({ epoch: e, id }, kind, value);
          expect(made).toMatch(/^[A-Za-z][A-Za-z0-9_-]{0,254}$/u);
          expect(parseObjectId(made)).toEqual({
            accountId: id,
            epoch: kind === "Mailbox" ? e : null,
            id: value,
            kind,
          });
        }
      )
    );
  });

  test("never collide across Accounts or kinds, so a Personal and a Shared Account's Mailbox 3 differ", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.tuple(accountId, fc.constantFrom(...KINDS), jmapId), {
          maxLength: 50,
          minLength: 2,
          selector: ([id, kind, value]) => `${id} ${kind} ${value}`,
        }),
        (objects) => {
          const made = objects.map(([id, kind, value]) =>
            objectId({ epoch: 1, id }, kind, value)
          );
          expect(new Set(made).size).toBe(objects.length);
        }
      )
    );
  });

  test("a restore's new Epoch gives a Mailbox a new MAILBOXID, and its Emails and Threads the same ids", () => {
    const at = (e: number, kind: ObjectKind) =>
      objectId({ epoch: e, id: DIRECTORY_ID }, kind, "3");
    expect(at(1, "Mailbox")).toBe(`M${DIRECTORY_ID}_1_3`);
    expect(at(2, "Mailbox")).not.toBe(at(1, "Mailbox"));
    expect(at(2, "Email")).toBe(at(1, "Email"));
    expect(at(2, "Thread")).toBe(at(1, "Thread"));
    expect(at(1, "Email")).not.toBe(at(1, "Thread"));
  });

  test("refuse what no store id spells", () => {
    const account = { epoch: 1, id: DIRECTORY_ID };
    for (const bad of ["0", "03", "-3", "9007199254740992", "x"]) {
      expect(() => objectId(account, "Email", bad)).toThrow();
    }
    expect(() =>
      objectId({ epoch: 1, id: "has_underscore" }, "Email", "1")
    ).toThrow();
    for (const value of [
      "",
      "NIL",
      `E${DIRECTORY_ID}_03`,
      `E${DIRECTORY_ID}_1_3`,
      `M${DIRECTORY_ID}_3`,
      `M${DIRECTORY_ID}_0_3`,
      `X${DIRECTORY_ID}_3`,
      `E_3`,
    ]) {
      expect(parseObjectId(value)).toBeNull();
    }
  });

  test("Sieve's :mailboxid takes a bare JMAP id or this Account's MAILBOXID at any Epoch", () => {
    const other = "zyxwvutsrqponmlkjihgfedcba";
    expect(mailboxIdIn(DIRECTORY_ID, "3")).toBe("3");
    expect(mailboxIdIn(DIRECTORY_ID, `M${DIRECTORY_ID}_1_3`)).toBe("3");
    expect(mailboxIdIn(DIRECTORY_ID, `M${DIRECTORY_ID}_7_3`)).toBe("3");
    expect(mailboxIdIn(DIRECTORY_ID, `M${other}_1_3`)).toBeNull();
    expect(mailboxIdIn(DIRECTORY_ID, `E${DIRECTORY_ID}_3`)).toBeNull();
    expect(mailboxIdIn(DIRECTORY_ID, "Junk")).toBeNull();
  });
});
