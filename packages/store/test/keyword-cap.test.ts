// At most MAX_KEYWORDS Keywords an Email (docs/jmap-conformance.md item E10), `$seen`'s slot kept for
// every reader: writes past it are refused, deliveries keep the first ones, and an Email from
// before the cap gains none.
import { describe, expect, test } from "vitest";

import { MAX_KEYWORDS } from "../src/mail/email-store";
import { record } from "./fixtures";
import { setup } from "./helpers";

const custom = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => `k${String(from + i).padStart(3, "0")}`);

const keywordsOf = (s: ReturnType<typeof setup>, id: string) =>
  s.db
    .exec<{ keyword: string }>(
      "SELECT keyword FROM keywords WHERE emailId = ? ORDER BY keyword",
      Number(id)
    )
    .map((r) => r.keyword);

/** setKeywords, with the invariants checked after each step. */
const set = (
  s: ReturnType<typeof setup>,
  ...args: Parameters<ReturnType<typeof setup>["store"]["setKeywords"]>
) => {
  const result = s.store.setKeywords(...args);
  s.sound();
  return result;
};

const refusal = { _tag: "invalidProperties", properties: ["keywords"] };

describe("the Keyword cap", () => {
  test("a create takes 127 Keywords beside $seen, counted after normalisation, and refuses 128 others", () => {
    const s = setup();
    const inbox = s.role("inbox");
    // 128 distinct once lowercased, $seen among them: the uppercase duplicate does not count.
    const at = s.store.deliver(record({ blobHash: "at" }), {
      keywords: [...custom(MAX_KEYWORDS - 1), "$seen", "K000"],
      mailboxIds: [inbox],
    });
    expect(at.isOk()).toBe(true);
    // 128 without $seen would let a User's own $seen make a 129th.
    const over = s.store.deliver(record({ blobHash: "over" }), {
      keywords: custom(MAX_KEYWORDS),
      mailboxIds: [inbox],
    });
    expect(over.isErr() && over.error).toMatchObject(refusal);
    s.sound();
  });

  test("an update may add up to the cap, and not past it", () => {
    const s = setup();
    const id = s.deliver({}, undefined, custom(MAX_KEYWORDS - 2));
    expect(set(s, id, ["last"], [], "jmap").isOk()).toBe(true);
    const refused = set(s, id, ["one-more"], [], "jmap");
    expect(refused.isErr() && refused.error).toMatchObject(refusal);
    // $seen has its slot.
    expect(set(s, id, ["$seen"], [], "jmap").isOk()).toBe(true);
    expect(keywordsOf(s, id)).toHaveLength(MAX_KEYWORDS);
    // Removing one makes room in the same update.
    expect(set(s, id, ["one-more"], ["last"], "jmap").isOk()).toBe(true);
    expect(keywordsOf(s, id)).toHaveLength(MAX_KEYWORDS);
  });

  test("a User whose own $seen is false cannot add the Keyword that would show another reader 129", () => {
    const s = setup();
    const id = s.deliver({}, undefined, [...custom(MAX_KEYWORDS - 2), "$seen"]);
    expect(set(s, id, [], ["$seen"], "jmap", "a").isOk()).toBe(true);
    expect(set(s, id, ["k900"], [], "jmap", "a").isOk()).toBe(true);
    // "a" would see 128, the owner, with the shared $seen, 129.
    const refused = set(s, id, ["k901"], [], "jmap", "a");
    expect(refused.isErr() && refused.error).toMatchObject(refusal);
    expect(keywordsOf(s, id)).toHaveLength(MAX_KEYWORDS);
  });

  test("a server write cannot add the Keyword that would show a User with own $seen 129", () => {
    const s = setup();
    const id = s.deliver({}, undefined, custom(MAX_KEYWORDS - 1));
    expect(set(s, id, ["$seen"], [], "jmap", "a").isOk()).toBe(true);
    // The shared set holds 127 and no $seen; "a" sees 128. $mdnsent would make theirs 129.
    const refused = set(s, id, ["$mdnsent"], [], "jmap");
    expect(refused.isErr() && refused.error).toMatchObject(refusal);
    expect(s.store.getEmail(id, "a")?.keywords).toHaveLength(MAX_KEYWORDS);
  });

  test("a delivery keeps $junk, $seen and the first custom ones in code-unit order", () => {
    const s = setup();
    const delivered = s.store.deliver(record({ blobHash: "inbound" }), {
      clampKeywords: true,
      inbound: true,
      keywords: [...custom(MAX_KEYWORDS + 10).toReversed(), "$junk", "$seen"],
      mailboxIds: [s.role("inbox")],
    });
    expect(delivered.isOk()).toBe(true);
    const id = delivered.isOk() ? delivered.value.emailId : "";
    expect(keywordsOf(s, id)).toEqual(
      ["$junk", "$seen", ...custom(MAX_KEYWORDS - 2)].toSorted()
    );
    s.sound();
  });

  test("a delivery ranks $junk ahead of the other system Keywords", () => {
    const s = setup();
    const flags = Array.from(
      { length: 130 },
      (_, i) => `$a${String(i).padStart(3, "0")}`
    );
    const delivered = s.store.deliver(record({ blobHash: "system" }), {
      clampKeywords: true,
      inbound: true,
      keywords: [...flags.toReversed(), "$junk"],
      mailboxIds: [s.role("inbox")],
    });
    expect(delivered.isOk()).toBe(true);
    const id = delivered.isOk() ? delivered.value.emailId : "";
    // $seen's slot stays free: $junk and the first 126 of the others.
    expect(keywordsOf(s, id)).toEqual(
      [...flags.slice(0, MAX_KEYWORDS - 2), "$junk"].toSorted()
    );
    s.sound();
  });

  test("an Email over the cap from before it may lose Keywords and gains none", () => {
    const s = setup();
    const id = s.deliver({}, undefined, custom(MAX_KEYWORDS - 1));
    s.db.run(
      "INSERT INTO keywords (emailId, keyword) VALUES (?, 'k900'), (?, 'k901')",
      Number(id),
      Number(id)
    );
    // Written behind the store's back, as an Email from before the cap: no step checks below.
    // A Mailbox move or a removal that leaves it over the cap is allowed.
    expect(s.store.setMailboxes(id, [s.role("archive")], "jmap").isOk()).toBe(
      true
    );
    expect(s.store.setKeywords(id, [], ["k900"], "jmap").isOk()).toBe(true);
    expect(keywordsOf(s, id)).toHaveLength(MAX_KEYWORDS);
    // Adding one, even while removing another, is refused.
    expect(s.store.setKeywords(id, ["new"], ["k901"], "jmap").isErr()).toBe(
      true
    );
    expect(s.store.setKeywords(id, ["$flagged"], [], "jmap").isErr()).toBe(
      true
    );
    expect(keywordsOf(s, id)).toHaveLength(MAX_KEYWORDS);
  });
});
