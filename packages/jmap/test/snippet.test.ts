import { describe, expect, it } from "vitest";

import { account, call, ok } from "./harness";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const octets = (text: string): number => encoder.encode(text).length;

/** A one-Email Account's preview, checked for size and for a split code point, entity or mark. */
const preview = async (ftsText: string, text: string): Promise<string> => {
  const b = account();
  const id = b.deliver({ ftsText, subject: "s" });
  const result = await ok(b, "SearchSnippet/get", {
    emailIds: [id],
    filter: { text },
  });
  const html = (result.list as { preview: string | null }[])[0]?.preview;
  expect(html).toBeTypeOf("string");
  expect(octets(html ?? "")).toBeLessThanOrEqual(255);
  // No code point split: a lone surrogate would not survive a UTF-8 round trip.
  expect(decoder.decode(encoder.encode(html ?? ""))).toBe(html);
  // No entity split: once tags and whole entities go, no markup character is left.
  expect(
    (html ?? "").replaceAll(/<\/?mark>|&(?:amp|lt|gt|quot|#39);/gu, "")
  ).not.toMatch(/[&<>]/u);
  expect(html?.match(/<mark>/gu)?.length).toBe(
    html?.match(/<\/mark>/gu)?.length
  );
  return html ?? "";
};

describe("SearchSnippet/get", () => {
  const a = account();
  const invoice = a.deliver({
    ftsText: `${"filler ".repeat(80)}the <invoice> for March & April is attached ${"tail ".repeat(80)}`,
    subject: "Your invoice <March>",
  });
  const other = a.deliver({ ftsText: "nothing relevant", subject: "Lunch" });

  it("highlights the subject and snippets the body, HTML-escaped", async () => {
    const result = await ok(a, "SearchSnippet/get", {
      emailIds: [invoice, other, "999"],
      filter: { text: "invoi" },
    });
    const [hit, miss] = result.list as {
      emailId: string;
      subject: string | null;
      preview: string | null;
    }[];
    expect(hit?.subject).toBe("Your <mark>invoice</mark> &lt;March&gt;");
    expect(hit?.preview).toContain("the &lt;<mark>invoice</mark>&gt;");
    expect(octets(hit?.preview ?? "")).toBeLessThanOrEqual(255);
    expect(miss).toEqual({ emailId: other, preview: null, subject: null });
    expect(result.notFound).toEqual(["999"]);
  });

  describe("keeps the preview within 255 octets of HTML (RFC 8621 §5)", () => {
    it("counts multibyte text in octets", async () => {
      const cjk = await preview(
        `${"日本語 ".repeat(60)}請求書 ${"東京都 ".repeat(60)}`,
        "請求書"
      );
      expect(cjk).toContain("<mark>請求書</mark>");
      const emoji = await preview(
        `${"alpha😀😀😀 ".repeat(60)}target ${"omega🎉🎉 ".repeat(60)}`,
        "target"
      );
      expect(emoji).toContain("<mark>target</mark>");
    });

    it("never splits an entity", async () => {
      const html = await preview(
        `${`a&b <c> "d" 'e' `.repeat(40)}needle ${`<&>"' `.repeat(80)}`,
        "needle"
      );
      expect(html).toContain("<mark>needle</mark>");
    });

    it("closes a mark open at the cut", async () => {
      const html = await preview(
        `lead words ${"x".repeat(400)} tail words`,
        "xxx"
      );
      expect(html).toMatch(/<mark>x+<\/mark>$/u);
    });

    it("starts late enough to keep a far-right highlight", async () => {
      const html = await preview(
        `${"longfillerword ".repeat(100)}needle ${"tail ".repeat(100)}`,
        "needle"
      );
      expect(html).toMatch(/^…longfillerword /u);
      expect(html).toContain("longfillerword <mark>needle</mark> tail");
    });

    it("keeps a lead that already starts at a word", async () => {
      // 61 octets of lead fit beside the 3-octet ellipsis, and they start right after a space.
      const lead = `${"w".repeat(60)} `;
      const html = await preview(
        `${"longfillerword ".repeat(100)}${lead}needle ${"tail ".repeat(100)}`,
        "needle"
      );
      expect(html).toMatch(
        new RegExp(`^…${lead}<mark>needle</mark> tail`, "u")
      );
    });
  });

  it("uses only positive full-text conditions and returns nulls without one", async () => {
    const body = await ok(a, "SearchSnippet/get", {
      emailIds: [invoice],
      filter: { body: "april" },
    });
    expect(body.list).toEqual([
      {
        emailId: invoice,
        preview: expect.stringContaining("<mark>April</mark>"),
        subject: null,
      },
    ]);
    expect(body.notFound).toBeNull();
    const negated = await ok(a, "SearchSnippet/get", {
      emailIds: [invoice],
      filter: { conditions: [{ text: "invoice" }], operator: "NOT" },
    });
    expect(negated.list).toEqual([
      { emailId: invoice, preview: null, subject: null },
    ]);
    const none = await ok(a, "SearchSnippet/get", {
      emailIds: [invoice],
      filter: { inMailbox: a.role("inbox") },
    });
    expect(none.list).toEqual([
      { emailId: invoice, preview: null, subject: null },
    ]);
  });

  it("strips the internal marker characters so a sender cannot inject a mark", async () => {
    const b = account();
    const id = b.deliver({
      ftsText: "pay the \uE000bill\uE001 now",
      subject: "Urgent \uE000wire\uE001 transfer",
    });
    const result = await ok(b, "SearchSnippet/get", {
      emailIds: [id],
      filter: { text: "transfer" },
    });
    expect(result.list).toEqual([
      {
        emailId: id,
        preview: null,
        subject: "Urgent wire <mark>transfer</mark>",
      },
    ]);
    const body = await ok(b, "SearchSnippet/get", {
      emailIds: [id],
      filter: { body: "now" },
    });
    expect((body.list as { preview: string }[])[0]?.preview).toBe(
      "pay the bill <mark>now</mark>"
    );
  });

  it("rejects unsupported filters", async () => {
    const [, error] = await call(a, "SearchSnippet/get", {
      emailIds: [invoice],
      filter: { nope: true },
    });
    expect(error.type).toBe("unsupportedFilter");
  });

  it("refuses text conditions of more than 64 words", async () => {
    const [, error] = await call(a, "SearchSnippet/get", {
      emailIds: [invoice],
      filter: { text: Array.from({ length: 65 }, () => "in").join(" ") },
    });
    expect(error.type).toBe("unsupportedFilter");
  });

  it("searches the index once for all the ids", async () => {
    const b = account();
    const ids = Array.from({ length: 200 }, (_, i) =>
      b.deliver({ ftsText: i % 2 === 0 ? `invoice ${i}` : `lunch ${i}` })
    );
    const { db } = b.binding;
    let searches = 0;
    b.binding.db = {
      ...db,
      exec: (sql, ...params) => {
        searches += sql.includes("MATCH") ? 1 : 0;
        return db.exec(sql, ...params);
      },
    };
    const result = await ok(b, "SearchSnippet/get", {
      emailIds: ids,
      filter: {
        conditions: [{ text: "invoi" }, { text: "zzz" }],
        operator: "OR",
      },
    });
    expect(searches).toBe(1);
    expect(
      (
        result.list as { subject: string | null; preview: string | null }[]
      ).filter((s) => s.preview !== null).length
    ).toBe(100);
  });
});
