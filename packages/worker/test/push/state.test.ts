import { describe, expect, test } from "vitest";

import {
  filterAccounts,
  filterChanged,
  mergeLatest,
  splitState,
} from "../../src/push/state";
import type { Changed, StateFrame } from "../../src/push/state";

const TYPES = [
  "Mailbox",
  "Email",
  "Thread",
  "Identity",
  "EmailSubmission",
  "VacationResponse",
  "SieveScript",
  "Quota",
  "Share",
  "Import",
] as const;

describe("push state helpers", () => {
  test("filters inaccessible Accounts and unrequested types", () => {
    const changed: Changed = {
      accountA: { Email: "1.2", Mailbox: "1.1" },
      accountB: { Email: "2.2" },
      inaccessible: { Email: "3.2" },
    };

    expect(
      filterChanged(changed, { accountA: "admin", accountB: "reader" }, [
        "Email",
      ])
    ).toEqual({
      accountA: { Email: "1.2" },
      accountB: { Email: "2.2" },
    });
    expect(filterChanged(changed, { accountA: "member" }, [])).toEqual({});
  });

  test("sends only RFC-defined types to an all-types client", () => {
    const roles = { accountA: "admin", accountB: "member" } as const;
    const shareOnly: Changed = { accountA: { Share: "1.4" } };
    const mixed: Changed = {
      accountA: {
        Email: "1.5",
        EmailDelivery: "1.5",
        Share: "1.5",
      },
      accountB: {
        AddressBook: "2.1",
        ContactCard: "2.1",
        Import: "2.1",
        Quota: "2.1",
      },
    };

    expect(filterChanged(shareOnly, roles, null)).toEqual({});
    expect(filterChanged(shareOnly, roles, ["Share"])).toEqual(shareOnly);
    // EmailDelivery is RFC 8621 §1.5's push type, so all types include it, as they include RFC
    // 9610's AddressBook and ContactCard.
    expect(filterChanged(mixed, roles, null)).toEqual({
      accountA: { Email: "1.5", EmailDelivery: "1.5" },
      accountB: { AddressBook: "2.1", ContactCard: "2.1", Quota: "2.1" },
    });
    expect(filterChanged(mixed, roles, ["EmailDelivery"])).toEqual({
      accountA: { EmailDelivery: "1.5" },
    });
    expect(filterChanged(mixed, roles, ["Share", "Email"])).toEqual({
      accountA: { Email: "1.5", Share: "1.5" },
    });
  });

  test("keeps every type of reachable Accounts in a snapshot", () => {
    expect(
      filterAccounts(
        { accountA: { Share: "1.1" }, hidden: { Email: "2.1" } },
        { accountA: "reader" }
      )
    ).toEqual({ accountA: { Share: "1.1" } });
  });

  test("merges high-water marks without dropping other Accounts or types", () => {
    const target: Changed = {
      accountA: { Email: "1.1", Mailbox: "1.1" },
    };

    expect(
      mergeLatest(target, {
        accountA: { Email: "1.3" },
        accountB: { Thread: "2.4" },
      })
    ).toBe(target);
    expect(target).toEqual({
      accountA: { Email: "1.3", Mailbox: "1.1" },
      accountB: { Thread: "2.4" },
    });
  });

  test("keeps numerically newer state when delayed RPCs finish out of order", () => {
    const target: Changed = {
      accountA: { Email: "1.10", Mailbox: "2.1" },
    };

    expect(
      mergeLatest(target, {
        accountA: {
          Email: "1.9",
          Mailbox: "1.999",
          Thread: "1.4",
        },
      })
    ).toBe(target);
    expect(target).toEqual({
      accountA: {
        Email: "1.10",
        Mailbox: "2.1",
        Thread: "1.4",
      },
    });
  });

  test("splits large state into complete payloads no larger than 3993 bytes", () => {
    const changed: Changed = Object.fromEntries(
      Array.from({ length: 160 }, (_, account) => [
        `account-${account.toString().padStart(4, "0")}`,
        Object.fromEntries(
          TYPES.map((type, index) => [type, `1.${account}.${index}`])
        ),
      ])
    );
    const frame: StateFrame = {
      "@type": "StateChange",
      changed,
      pushState: "42",
    };

    const chunks = splitState(frame);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(
        new TextEncoder().encode(JSON.stringify(chunk)).byteLength
      ).toBeLessThanOrEqual(3993);
      expect(chunk["@type"]).toBe("StateChange");
      expect(chunk.pushState).toBe("42");
    }
    const rebuilt: Changed = {};
    for (const chunk of chunks) {
      mergeLatest(rebuilt, chunk.changed);
    }
    expect(rebuilt).toEqual(changed);
  });
});
