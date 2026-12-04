import { ResponseWriter } from "@cubby/imap";
import type { FetchItem } from "@cubby/imap";
import { imapStructure } from "@cubby/mime";
import type { MessageMeta } from "@cubby/store";
import { describe, expect, it } from "vitest";

import { fetchMessages } from "../../src/imap/fetch";
import type { FetchHost } from "../../src/imap/fetch";

const message = (uid: number): MessageMeta => ({
  blobHash: `blob-${uid}`,
  deleted: false,
  emailId: String(uid),
  keywords: ["x".repeat(200)],
  modseq: uid,
  receivedAt: 0,
  size: 0,
  threadId: String(uid),
  uid,
});

/** A host over `messages` whose flushes are recorded, and whose R2 reads `read` answers. */
const harness = (
  messages: MessageMeta[],
  read: FetchHost["read"] = () =>
    Promise.reject(new Error("unexpected body read"))
) => {
  const byUid = new Map(messages.map((meta) => [meta.uid, meta]));
  const w = new ResponseWriter();
  const writes: Uint8Array[] = [];
  const host: FetchHost = {
    announce: () => null,
    fetchMeta: (uids) =>
      Promise.resolve({
        more: false,
        page: uids.flatMap((uid) => {
          const meta = byUid.get(uid);
          return meta ? [meta] : [];
        }),
      }),
    flush: () => {
      const bytes = w.take();
      if (bytes.length > 0) {
        writes.push(bytes);
      }
      return Promise.resolve();
    },
    objectId: (_kind, id) => id,
    pipe: () => Promise.reject(new Error("unexpected body pipe")),
    putStructure: () => Promise.resolve(),
    read,
    w,
  };
  const sent = (): string =>
    new TextDecoder().decode(
      Uint8Array.from(writes.flatMap((bytes) => [...bytes]))
    );
  return { host, sent, writes };
};

const targets = (messages: MessageMeta[]) =>
  messages.map(({ uid }) => ({ msn: uid, uid }));

const failing = () => Promise.reject(new Error("R2 is down"));

describe("FETCH response batching", () => {
  it("flushes bounded batches instead of one write per metadata response", async () => {
    const messages = Array.from({ length: 2000 }, (_, i) => message(i + 1));
    const { host, sent, writes } = harness(messages);

    await fetchMessages(host, targets(messages), [{ kind: "FLAGS" }], {
      changedSince: null,
      modseq: false,
    });

    expect(writes.length).toBeGreaterThan(1);
    expect(writes.length).toBeLessThan(messages.length);
    expect(
      Math.max(...writes.map((bytes) => bytes.length))
    ).toBeLessThanOrEqual(64 * 1024);
    expect(sent().match(/^\* \d+ FETCH /gmu)).toHaveLength(messages.length);
  });

  describe("sends the responses already built before an R2 read that fails", () => {
    const raw =
      "From: a@example.net\r\nSubject: s\r\nContent-Type: text/plain\r\n\r\nbody\r\n";
    const root = imapStructure(new TextEncoder().encode(raw));
    const header = raw.slice(0, raw.indexOf("\r\n\r\n") + 4);

    it("for a structure backfill", async () => {
      const messages = [1, 2, 3].map((uid) => ({
        ...message(uid),
        structure: JSON.stringify(
          uid === 3 ? { ...root, imap: undefined } : root
        ),
      }));
      const { host, sent } = harness(messages, failing);

      await expect(
        fetchMessages(host, targets(messages), [{ kind: "BODYSTRUCTURE" }], {
          changedSince: null,
          modseq: false,
        })
      ).rejects.toThrow("R2 is down");
      expect(sent().match(/^\* \d+ FETCH /gmu)).toEqual([
        "* 1 FETCH ",
        "* 2 FETCH ",
      ]);
    });

    it("for a body section", async () => {
      // The first two answer HEADER from the stored block; the third has none and reads R2.
      const messages = [1, 2, 3].map((uid) => ({
        ...message(uid),
        size: raw.length,
        structure: JSON.stringify(root),
        ...(uid === 3 ? {} : { header: { block: header, truncated: false } }),
      }));
      const item: FetchItem = {
        kind: "BODY[]",
        partial: null,
        peek: true,
        section: { part: [], text: { kind: "HEADER" } },
      };
      const { host, sent } = harness(messages, failing);

      await expect(
        fetchMessages(host, targets(messages), [item], {
          changedSince: null,
          modseq: false,
        })
      ).rejects.toThrow("R2 is down");
      expect(sent().match(/^\* \d+ FETCH /gmu)).toEqual([
        "* 1 FETCH ",
        "* 2 FETCH ",
      ]);
    });
  });
});
