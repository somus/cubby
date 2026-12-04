/// <reference types="@cloudflare/vitest-plugin/types" />
/* oxlint-disable no-await-in-loop -- sequential local measurements; time is output, never an assertion */
// One request into the Account that parses messages up to its parse allowance (ADR 0047), for each
// shape that costs the most per byte: Email/import of Uploads (parse, then the commit and its
// full-text rows) and Email/parse of the same blobs (parse alone).
import { MAX_DRAFT_ATTACHMENTS, MAX_STREAMED } from "@cubby/jmap";
import { durableObjectDb } from "@cubby/sql/durable-object";
import { AccountStore } from "@cubby/store";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";

import type { Account } from "../../src/account/account-do";
import { internalContext } from "../../src/contracts";
import type { AccountRpc, AccountSettings } from "../../src/contracts";
import { sha256Base32 } from "../../src/encoding";
import type { Env } from "../../src/env";
import { benchResult } from "./bench-report";
import { prng, words } from "./random-words";
import { quietAccount } from "./request-overhead-fixture";

const bindings = env as unknown as Env;
const MARKER = "parse-allowance-bench";
const ctx = internalContext(MARKER, "parse-allowance", "user", "admin");
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
const KIB = 1024;
const MIB = 1024 * KIB;

const settings: AccountSettings = {
  addresses: ["me@example.org"],
  burstPerMinute: 20,
  disabled: false,
  hold: false,
  junkRetentionDays: 30,
  maxSizeUpload: 100_000_000,
  outboundBudgetPerDay: 500,
  quotaHardBytes: 10_000_000_000,
  quotaSoftBytes: 9_000_000_000,
  sendingDomains: ["example.org"],
  sendingSuspended: false,
  shareLimit: 100,
  spamThresholds: { spam: 6, suspicious: 3.5 },
  traceUntil: null,
  trashRetentionDays: 30,
  undoWindowSeconds: 0,
};

const head = (i: number, type: string): string =>
  `From: sender${i}@example.net\r\nTo: me@example.org\r\nSubject: shape ${i}\r\nMessage-ID: <m${i}-${Date.now()}@example.net>\r\nMIME-Version: 1.0\r\nContent-Type: ${type}\r\n\r\n`;

/** A tiny attachment of the multipart with boundary `b`. */
const tinyPart = (b: string) =>
  `--${b}\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment\r\n\r\nAAAA\r\n`;

/** One message of about `bytes` in each shape, distinct by `i`. */
const SHAPES: Record<string, (i: number, bytes: number) => string> = {
  // HTML of anchors.
  anchors: (i, bytes) =>
    `${head(i, "text/html")}${`<a href="https://example.com/${i}">x</a> `.repeat(Math.floor(bytes / 40))}\r\n`,
  // A base64 attachment: the usual large message.
  attachment: (i, bytes) =>
    `${head(i, 'multipart/mixed; boundary="b"')}--b\r\nContent-Type: text/plain\r\n\r\nsee attached ${i}\r\n--b\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n${`${"JVBERi0x".repeat(9)}JVBE\r\n`.repeat(Math.floor(bytes / 78))}--b--\r\n`,
  // Tiny attachments, up to the scanner's 10,000.
  attparts: (i, bytes) => {
    const part = `--p\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=a.bin\r\n\r\nAAAA\r\n`;
    const n = Math.min(10_000, Math.floor(bytes / part.length));
    return `${head(i, 'multipart/mixed; boundary="p"')}--p\r\nContent-Type: text/plain\r\n\r\nhi\r\n${part.repeat(n)}--p--\r\n`;
  },
  // Body lines that start like the one-letter boundary's delimiter and are none.
  dashes: (i, bytes) =>
    `${head(i, 'multipart/mixed; boundary="a"')}--a\r\nContent-Type: application/octet-stream\r\n\r\n${"--ax\r\n".repeat(Math.floor(bytes / 6))}--a--\r\n`,
  // HTML whose text is random words, its tags dense.
  html: (i, bytes) =>
    `${head(i, "text/html")}<html><body>${words(i, bytes / 2).replaceAll(" ", "</b> <b>")}</body></html>\r\n`,
  // Tiny HTML parts, up to the scanner's 10,000, each converted one by one before the cap.
  htmlparts: (i, bytes) => {
    const part = `--p\r\nContent-Type: text/html\r\n\r\n<p>hi ${i}</p>\r\n`;
    const n = Math.min(10_000, Math.floor(bytes / part.length));
    return `${head(i, 'multipart/mixed; boundary="p"')}${part.repeat(n)}--p--\r\n`;
  },
  // Parts up to the scanner's 10,000, each a few words.
  parts: (i, bytes) => {
    const part = `--p\r\nContent-Type: text/plain\r\n\r\n${words(i, 40)}\r\n`;
    const n = Math.min(10_000, Math.floor(bytes / part.length));
    return `${head(i, 'multipart/mixed; boundary="p"')}${part.repeat(n)}--p--\r\n`;
  },
  // Quoted-printable text, every character encoded.
  qp: (i, bytes) =>
    `${head(i, "text/plain; charset=utf-8")}`.replace(
      "\r\n\r\n",
      "\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n"
    ) + `${"=C3=A9".repeat(12)}=\r\n`.repeat(Math.floor(bytes / 75)),
  // A message of a few lines.
  tiny: (i) => `${head(i, "text/plain")}${words(i, 1500)}\r\n`,
  // Plain text that is one bare URL after another, the same one.
  urls: (i, bytes) =>
    `${head(i, "text/plain")}${"see https://example.com/a ".repeat(Math.floor(bytes / 26))}\r\n`,
  // Plain text of random words, as much as the text caps index.
  words: (i, bytes) => `${head(i, "text/plain")}${words(i, bytes)}\r\n`,
  // One message at every bound at once: 1 MiB of dense HTML and 256 KiB of random words in its text
  // body, 9,990 tiny attachments, an attached message of 990 tiny parts (the scanner's 10,000 and
  // the encapsulated scan's 1,000), and a base64 attachment filling it to `bytes`.
  worst: (i, bytes) => {
    const inner = `Subject: inner\r\nContent-Type: multipart/mixed; boundary="q"\r\n\r\n${tinyPart("q").repeat(990)}--q--\r\n`;
    const front = `${head(i, 'multipart/mixed; boundary="p"')}--p\r\nContent-Type: text/html\r\n\r\n<html><body>${words(i, MIB / 2).replaceAll(" ", "</b> <b>")}</body></html>\r\n--p\r\nContent-Type: text/plain\r\n\r\n${words(i + 1, 256 * KIB)}\r\n${tinyPart("p").repeat(9990)}--p\r\nContent-Type: message/rfc822\r\n\r\n${inner}\r\n--p\r\nContent-Type: application/pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
    const line = `${"JVBERi0x".repeat(9)}JVBE\r\n`;
    const room = bytes - front.length - 12;
    return `${front}${line.repeat(Math.floor(room / line.length))}--p--\r\n`;
  },
};

const account = async (name: string) => {
  const stub = bindings.ACCOUNT.get(
    bindings.ACCOUNT.idFromName(name)
  ) as DurableObjectStub<Account>;
  await quietAccount(stub, MARKER);
  const rpc = stub as unknown as AccountRpc;
  await rpc.applySettings(ctx, settings);
  const inbox = await runInDurableObject(stub, (_object, state) =>
    new AccountStore(durableObjectDb(state.storage)).mailboxIdByRole("inbox")
  );
  return { inbox, rpc, stub };
};

/** Puts `raw` as the Upload `u<id>` of the Account `name`; returns its blobId. */
const putUpload = async (
  [name, rpc]: [string, AccountRpc],
  id: string,
  raw: Uint8Array
): Promise<string> => {
  await bindings.MAIL.put(`acct/${name}/up/${id}`, raw);
  await rpc.recordUpload(ctx, {
    blobId: `u${id}`,
    sha256: await sha256Base32(raw),
    size: raw.length,
  });
  return `u${id}`;
};

/** Puts `count` messages of `shape` as Uploads of this Account; returns their blobIds. */
const upload = async (
  name: string,
  rpc: AccountRpc,
  shape: string,
  [count, bytes, seed]: [number, number, number]
): Promise<string[]> => {
  const make = SHAPES[shape] as (i: number, bytes: number) => string;
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = new TextEncoder().encode(make(seed + i, bytes));
    ids.push(await putUpload([name, rpc], `${shape}${seed + i}`, raw));
  }
  return ids;
};

/** The request's calls: Email/import of 50 a call, or one Email/parse of them all. */
const calls = (
  name: string,
  method: string,
  ids: readonly string[],
  inbox: string
): [string, object, string][] => {
  if (method === "Email/parse") {
    return [
      [
        "Email/parse",
        { accountId: name, blobIds: ids, properties: ["id"] },
        "p",
      ],
    ];
  }
  const out: [string, object, string][] = [];
  for (let at = 0; at < ids.length; at += 50) {
    out.push([
      "Email/import",
      {
        accountId: name,
        emails: Object.fromEntries(
          ids
            .slice(at, at + 50)
            .map((blobId) => [
              blobId,
              { blobId, mailboxIds: { [inbox]: true } },
            ])
        ),
      },
      `i${at}`,
    ]);
  }
  return out;
};

// Each case: a shape, how many messages and of what size, in one request of about `total` bytes.
const TOTAL = Number(
  (env as { BENCH_PARSE_MIB?: string }).BENCH_PARSE_MIB ?? "24"
);
const CASES: [string, number][] = [
  ["attachment", TOTAL * MIB],
  ["dashes", TOTAL * MIB],
  ["qp", TOTAL * MIB],
  ["urls", TOTAL * MIB],
  ["parts", TOTAL * MIB],
  ["html", 2 * MIB],
  ["anchors", 2 * MIB],
  ["html", 5 * MIB],
  ["words", 256 * KIB],
  ["words", 32 * KIB],
  ["tiny", 2 * KIB],
  ["htmlparts", 256 * KIB],
  ["htmlparts", 512 * KIB],
  ["attparts", MIB],
  ["attachment", 16 * MIB],
  ["worst", MAX_STREAMED],
];

test.each(CASES)(
  "one request parsing about %s messages of %i bytes up to the allowance",
  async (shape, bytes) => {
    for (const method of ["Email/import", "Email/parse"]) {
      for (let run = 0; run < 3; run += 1) {
        const name = `parse-bench-${shape}-${bytes}-${method.slice(6)}-${run}`;
        const { inbox, rpc } = await account(name);
        const count = Math.min(
          method === "Email/parse" ? 500 : 800,
          Math.max(1, Math.floor((TOTAL * MIB) / bytes))
        );
        const ids = await upload(name, rpc, shape, [
          count,
          bytes,
          run * 10_000,
        ]);
        const start = performance.now();
        const result = (await rpc.jmap(ctx, {
          methodCalls: calls(name, method, ids, inbox),
          using: USING,
        })) as { methodResponses: [string, Record<string, unknown>][] };
        const ms = performance.now() - start;
        const [first] = result.methodResponses;
        // An Email/parse past the allowance is refused whole, requestTooLarge.
        expect([method, "error"]).toContain(first?.[0]);
        const refused =
          first?.[0] === "error"
            ? count
            : result.methodResponses.reduce(
                (n, [, args]) => n + Object.keys(args.notCreated ?? {}).length,
                0
              );
        benchResult(
          `${method}: ${count} ${shape} of ${Math.round(bytes / KIB)} KiB (${TOTAL} MiB)${refused ? `, ${refused} refused` : ""}`,
          { ms }
        );
      }
    }
  }
);

// Email/set create of drafts whose attachment is an Upload: the build writes it base64, then the
// draft is parsed and stored like an import.
test.each([
  [1, MAX_DRAFT_ATTACHMENTS],
  [12, MIB],
  [200, 64 * KIB],
])("one request creating %i drafts of %i bytes", async (count, bytes) => {
  for (let run = 0; run < 3; run += 1) {
    const name = `parse-bench-draft-${count}-${run}`;
    const { inbox, rpc } = await account(name);
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const raw = new Uint8Array(bytes);
      const rand = prng(run * 1000 + i);
      for (let b = 0; b + 4 <= bytes; b += 4) {
        new DataView(raw.buffer).setUint32(b, rand());
      }
      ids.push(await putUpload([name, rpc], `att${run}x${i}`, raw));
    }
    const create = Object.fromEntries(
      ids.map((blobId, i) => [
        `d${i}`,
        {
          attachments: [
            { blobId, name: "a.bin", type: "application/octet-stream" },
          ],
          bodyValues: { t: { value: words(i, 2000) } },
          mailboxIds: { [inbox]: true },
          subject: `draft ${i}`,
          textBody: [{ partId: "t", type: "text/plain" }],
        },
      ])
    );
    const start = performance.now();
    const result = (await rpc.jmap(ctx, {
      methodCalls: [["Email/set", { accountId: name, create }, "s"]],
      using: USING,
    })) as { methodResponses: [string, Record<string, unknown>][] };
    const ms = performance.now() - start;
    const [[, args] = ["", {}]] = result.methodResponses;
    const refused = Object.keys(args.notCreated ?? {}).length;
    benchResult(
      `Email/set create: ${count} drafts of ${Math.round(bytes / KIB)} KiB${refused ? `, ${refused} refused` : ""}`,
      { ms }
    );
  }
});
