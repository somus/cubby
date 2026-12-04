// Blob references: part blobIds in every blob-taking method (R1-03) and `#creationId` blobs from
// Blob/upload in Email/set and Email/import (R1-02).
import { createHash } from "node:crypto";

import { Result } from "@cubby/result";
import { describe, expect, it } from "vitest";

import type { MimeBuilder } from "../src";
import { account, request } from "./harness";
import type { Account } from "./harness";

const decoder = new TextDecoder();

const withUploads = (a: Account): Account => {
  let next = 0;
  const { blobs } = a.binding;
  if (!blobs) {
    throw new Error("missing test BlobAccess");
  }
  blobs.storeUpload = (bytes) => {
    next += 1;
    const blobId = `uref${next}`;
    a.blobs.uploads.set(blobId, bytes);
    return Promise.resolve({
      blobId,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    });
  };
  return a;
};

/** A builder that inlines every referenced blob, so a test sees which bytes were resolved. */
const blobEcho: MimeBuilder = {
  build: async (email, blobs) => {
    const ids: string[] = [];
    const walk = (part: unknown) => {
      if (typeof part !== "object" || part === null) {
        return;
      }
      const { blobId, subParts } = part as {
        blobId?: unknown;
        subParts?: unknown;
      };
      if (typeof blobId === "string") {
        ids.push(blobId);
      }
      if (Array.isArray(subParts)) {
        for (const sub of subParts) {
          walk(sub);
        }
      }
    };
    walk(email.bodyStructure);
    for (const key of ["textBody", "htmlBody", "attachments"]) {
      const list = email[key];
      if (Array.isArray(list)) {
        for (const part of list) {
          walk(part);
        }
      }
    }
    const bodies: string[] = [];
    for (const id of ids) {
      // oxlint-disable-next-line no-await-in-loop
      const bytes = await blobs.read(id);
      if (!bytes) {
        return Result.err({ type: "blobNotFound" });
      }
      bodies.push(`${id}=${decoder.decode(bytes)}`);
    }
    return Result.ok(
      new TextEncoder().encode(
        `Subject: refs\r\n\r\n${bodies.join("\r\n")}\r\n`
      )
    );
  },
};

const PLAIN =
  "From: sender@example.org\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nhel=6Co\r\n";

describe("blob references", () => {
  it("accepts a part blobId in Blob/get and as a Blob/upload source", async () => {
    const a = withUploads(account());
    const id = await a.deliverRaw(PLAIN);
    const response = await request(a, [
      [
        "Email/get",
        { accountId: a.id, ids: [id], properties: ["textBody"] },
        "g",
      ],
      [
        "Blob/get",
        {
          "#ids": {
            name: "Email/get",
            path: "/list/*/textBody/*/blobId",
            resultOf: "g",
          },
          accountId: a.id,
          properties: ["data:asText"],
        },
        "b",
      ],
    ]);
    const [, blobGet] = response.methodResponses[1] ?? [];
    expect(response.methodResponses[1]?.[0]).toBe("Blob/get");
    const list = blobGet?.list as { id: string; "data:asText": string }[];
    expect(list[0]?.id).toMatch(/^p.+\..+\..+\.qp$/u);
    expect(list[0]?.["data:asText"]).toBe("hello\r\n");

    const partId = list[0]?.id ?? "";
    const copied = await request(a, [
      [
        "Blob/upload",
        { accountId: a.id, create: { copy: { data: [{ blobId: partId }] } } },
        "u",
      ],
    ]);
    const created = copied.methodResponses[0]?.[1].created as Record<
      string,
      { id: string }
    >;
    expect(decoder.decode(a.blobs.uploads.get(created.copy?.id ?? ""))).toBe(
      "hello\r\n"
    );
  });

  it("resolves #creationId blobs in Email/set attachments and nested bodyStructure parts", async () => {
    const a = withUploads(account());
    a.binding.mimeBuilder = blobEcho;
    const response = await request(a, [
      [
        "Blob/upload",
        {
          accountId: a.id,
          create: {
            file: { data: [{ "data:asText": "attached" }] },
            inner: { data: [{ "data:asText": "nested" }] },
          },
        },
        "upload",
      ],
      [
        "Email/set",
        {
          accountId: a.id,
          create: {
            flat: {
              attachments: [
                { blobId: "#file", name: "a.txt", type: "text/plain" },
              ],
              mailboxIds: { [a.role("drafts")]: true },
            },
            tree: {
              bodyStructure: {
                subParts: [
                  {
                    subParts: [{ blobId: "#inner", type: "text/plain" }],
                    type: "multipart/mixed",
                  },
                ],
                type: "multipart/mixed",
              },
              mailboxIds: { [a.role("drafts")]: true },
            },
            unknown: {
              attachments: [{ blobId: "#missing", type: "text/plain" }],
              mailboxIds: { [a.role("drafts")]: true },
            },
          },
        },
        "set",
      ],
    ]);
    const set = response.methodResponses[1]?.[1] ?? {};
    const created = set.created as Record<string, { blobId: string }>;
    expect(Object.keys(created).toSorted()).toStrictEqual(["flat", "tree"]);
    const body = async (key: string) =>
      decoder.decode(
        (await a.blobs.read(created[key]?.blobId ?? "")) ?? new Uint8Array()
      );
    expect(await body("flat")).toContain("uref1=attached");
    expect(await body("tree")).toContain("uref2=nested");
    expect(set.notCreated).toStrictEqual({
      unknown: {
        description: "blob #missing not found",
        notFound: ["#missing"],
        type: "blobNotFound",
      },
    });
  });

  it("resolves a #creationId blob in Email/import", async () => {
    const a = withUploads(account());
    const response = await request(a, [
      [
        "Blob/upload",
        {
          accountId: a.id,
          create: {
            message: {
              data: [{ "data:asText": "Subject: imported\r\n\r\nbody\r\n" }],
            },
          },
        },
        "upload",
      ],
      [
        "Email/import",
        {
          accountId: a.id,
          emails: {
            first: {
              blobId: "#message",
              mailboxIds: { [a.role("inbox")]: true },
            },
            missing: {
              blobId: "#nothing",
              mailboxIds: { [a.role("inbox")]: true },
            },
          },
        },
        "import",
      ],
    ]);
    const imported = response.methodResponses[1]?.[1] ?? {};
    const created = imported.created as Record<string, { id: string }>;
    expect(created.first?.id).toBeDefined();
    expect(
      (imported.notCreated as Record<string, unknown>).missing
    ).toMatchObject({ properties: ["blobId"], type: "invalidProperties" });
    const email = await request(a, [
      [
        "Email/get",
        { accountId: a.id, ids: [created.first?.id], properties: ["subject"] },
        "g",
      ],
    ]);
    const [got] = email.methodResponses;
    const list = (got ? got[1].list : []) as { subject: string }[];
    expect(list[0]?.subject).toBe("imported");
  });
});
