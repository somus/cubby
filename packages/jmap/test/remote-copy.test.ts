import { describe, expect, it } from "vitest";

import {
  destroyCardOriginals,
  destroyEventOriginals,
  destroyOriginals,
  handleRequest,
  readSourceCards,
  readSourceEvents,
} from "../src";
import type { RemoteAccount } from "../src";
import { stateOf } from "../src/mail/common";
import { account, config, USING } from "./harness";
import type { Account } from "./harness";

const RAW = [
  "From: sender@example.net",
  "To: me@example.org",
  "Subject: copied",
  "Message-ID: <remote-copy@example.net>",
  "Date: Thu, 01 Oct 2026 00:00:00 +0000",
  "",
  "body",
  "",
].join("\r\n");

/** A RemoteAccount over a local test Account, recording what the target asked of it. */
const remoteOf = (
  source: Account,
  allowed = true,
  destroy: RemoteAccount["destroyEmails"] = (ids, ifInState) =>
    Promise.resolve(destroyOriginals(source.binding, ids, ifInState))
) => {
  const asked: (readonly string[])[] = [];
  const remote: RemoteAccount = {
    accountId: source.id,
    blobs: source.blobs,
    destroyCards: (ids, ifInState) =>
      Promise.resolve(destroyCardOriginals(source.binding, ids, ifInState)),
    destroyEmails: destroy,
    destroyEvents: (ids, ifInState) =>
      Promise.resolve(destroyEventOriginals(source.binding, ids, ifInState)),
    readCards: (ids) => {
      asked.push(ids);
      return Promise.resolve(
        allowed ? readSourceCards(source.binding, ids) : null
      );
    },
    readEmails: (ids) => {
      asked.push(ids);
      if (!allowed) {
        return Promise.resolve(null);
      }
      return Promise.resolve({
        emails: Object.fromEntries(
          ids.map((id) => {
            const email = source.store.getEmail(id);
            return [
              id,
              email
                ? {
                    blobHash: email.blobHash,
                    keywords: email.keywords,
                    receivedAt: email.receivedAt,
                  }
                : null,
            ];
          })
        ),
        state: `remote-${source.id}`,
      });
    },
    readEvents: (ids) => {
      asked.push(ids);
      return Promise.resolve(
        allowed ? readSourceEvents(source.binding, ids) : null
      );
    },
    role: source.binding.role,
  };
  return { asked, remote };
};

const runAll = async (
  target: Account,
  remote: RemoteAccount | null,
  name: string,
  args: Record<string, unknown>
): Promise<[string, Record<string, unknown>][]> => {
  const result = await handleRequest(
    JSON.stringify({
      methodCalls: [[name, { accountId: target.id, ...args }, "c"]],
      using: USING,
    }),
    {
      account: (id) => (id === target.id ? target.binding : null),
      ...(remote
        ? { remoteAccount: (id) => (id === remote.accountId ? remote : null) }
        : {}),
      sessionState: "s",
    },
    config()
  );
  return result
    .unwrap()
    .methodResponses.map(([responseName, response]) => [
      responseName,
      response,
    ]);
};

const run = async (
  target: Account,
  remote: RemoteAccount | null,
  name: string,
  args: Record<string, unknown>
): Promise<[string, Record<string, unknown>]> => {
  const [first] = await runAll(target, remote, name, args);
  if (!first) {
    throw new Error("no response");
  }
  return first;
};

describe("copies from a remote source Account", () => {
  it("Email/copy reads the source once, keeps its keywords and receivedAt, and writes only the target", async () => {
    const source = account("src", "reader");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW, undefined, [
      "$seen",
      "$flagged",
    ]);
    const sourceState = stateOf(source.store, "Email");
    const { asked, remote } = remoteOf(source);
    const inbox = { [target.role("inbox")]: true };

    const [name, result] = await run(target, remote, "Email/copy", {
      create: {
        missing: { id: "999", mailboxIds: inbox },
        one: { id: original, mailboxIds: inbox },
      },
      fromAccountId: source.id,
      ifFromInState: `remote-${source.id}`,
    });

    expect(name).toBe("Email/copy");
    expect(asked.map((ids) => ids.toSorted())).toEqual([
      [original, "999"].toSorted(),
    ]);
    const created = (result.created as Record<string, { id: string }>).one;
    const copy = target.store.getEmail(created?.id ?? "");
    expect(copy?.keywords.toSorted()).toEqual(["$flagged", "$seen"]);
    expect(copy?.receivedAt).toBe(source.store.getEmail(original)?.receivedAt);
    expect(
      (result.notCreated as Record<string, { type: string }>).missing?.type
    ).toBe("notFound");
    expect(stateOf(source.store, "Email")).toBe(sourceState);
  });

  it("Email/copy honours ifFromInState", async () => {
    const source = account("src", "reader");
    const target = account("dst", "member");
    const original = source.deliver();
    const { remote } = remoteOf(source);
    const inbox = { [target.role("inbox")]: true };

    const [, stale] = await run(target, remote, "Email/copy", {
      create: { one: { id: original, mailboxIds: inbox } },
      fromAccountId: source.id,
      ifFromInState: "stale",
    });
    expect(stale.type).toBe("stateMismatch");
    expect(source.store.getEmail(original)).not.toBeNull();
  });

  it("onSuccessDestroyOriginal asks the source to destroy what was copied and adds its Email/set", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const kept = await source.deliverRaw(RAW);
    const gone = await source.deliverRaw(RAW.replace("remote-copy@", "gone@"));
    const asked: (readonly string[])[] = [];
    const { remote } = remoteOf(source, true, (ids, ifInState) => {
      asked.push(ids);
      // Deleted on the source between the copy and the destroy.
      source.store.destroyEmail(gone).unwrap();
      return Promise.resolve(destroyOriginals(source.binding, ids, ifInState));
    });
    const inbox = { [target.role("inbox")]: true };

    const responses = await runAll(target, remote, "Email/copy", {
      create: {
        a: { id: kept, mailboxIds: inbox },
        b: { id: gone, mailboxIds: inbox },
        missing: { id: "999", mailboxIds: inbox },
      },
      fromAccountId: source.id,
      onSuccessDestroyOriginal: true,
    });

    expect(responses.map(([name]) => name)).toEqual([
      "Email/copy",
      "Email/set",
    ]);
    expect(asked).toEqual([[kept, gone]]);
    const [, copy] = responses[0] ?? [];
    expect(Object.keys(copy?.created as object).toSorted()).toEqual(["a", "b"]);
    const [, set] = responses[1] ?? [];
    expect(set).toMatchObject({
      accountId: source.id,
      destroyed: [kept],
      notDestroyed: { [gone]: { type: "notFound" } },
    });
    expect(source.store.getEmail(kept)).toBeNull();
  });

  it("onSuccessDestroyOriginal without write rights on the source copies nothing, as on the local path", async () => {
    const source = account("src", "reader");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW);
    const targetState = stateOf(target.store, "Email");
    const asked: (readonly string[])[] = [];
    const { asked: read, remote } = remoteOf(source, true, (ids) => {
      asked.push(ids);
      return Promise.reject(new Error("must not be asked"));
    });
    const inbox = { [target.role("inbox")]: true };

    const responses = await runAll(target, remote, "Email/copy", {
      create: { one: { id: original, mailboxIds: inbox } },
      fromAccountId: source.id,
      onSuccessDestroyOriginal: true,
    });

    expect(responses.map(([name, args]) => [name, args.type])).toEqual([
      ["error", "accountReadOnly"],
    ]);
    expect([read, asked]).toEqual([[], []]);
    expect(stateOf(target.store, "Email")).toBe(targetState);
    expect(source.store.getEmail(original)).not.toBeNull();
  });

  it("a source that cannot be reached for the destroy keeps the copy and answers serverFail", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW);
    const { remote } = remoteOf(source, true, () =>
      Promise.reject(new Error("network"))
    );
    const inbox = { [target.role("inbox")]: true };

    const responses = await runAll(target, remote, "Email/copy", {
      create: { one: { id: original, mailboxIds: inbox } },
      fromAccountId: source.id,
      onSuccessDestroyOriginal: true,
    });

    const [[copyName, copy] = [], [setName, set] = []] = responses;
    expect(copyName).toBe("Email/copy");
    expect(Object.keys(copy?.created as object)).toEqual(["one"]);
    expect(setName).toBe("Email/set");
    expect(set).toMatchObject({
      accountId: source.id,
      destroyed: null,
      newState: `remote-${source.id}`,
      notDestroyed: { [original]: { type: "serverFail" } },
    });
    expect(source.store.getEmail(original)).not.toBeNull();
  });

  it("a stale destroyFromIfInState is the implicit call's stateMismatch", async () => {
    const source = account("src", "member");
    const target = account("dst", "member");
    const original = await source.deliverRaw(RAW);
    const { remote } = remoteOf(source);
    const inbox = { [target.role("inbox")]: true };

    const responses = await runAll(target, remote, "Email/copy", {
      create: { one: { id: original, mailboxIds: inbox } },
      destroyFromIfInState: "stale",
      fromAccountId: source.id,
      onSuccessDestroyOriginal: true,
    });

    expect(responses.map(([name, args]) => [name, args.type])).toEqual([
      ["Email/copy", undefined],
      ["error", "stateMismatch"],
    ]);
    expect(source.store.getEmail(original)).not.toBeNull();
  });

  it("a source that refuses the caller, or no remote at all, is fromAccountNotFound", async () => {
    const source = account("src", "reader");
    const target = account("dst", "member");
    const original = source.deliver();
    const inbox = { [target.role("inbox")]: true };
    for (const remote of [remoteOf(source, false).remote, null]) {
      // oxlint-disable-next-line no-await-in-loop -- two independent cases
      const [name, error] = await run(target, remote, "Email/copy", {
        create: { one: { id: original, mailboxIds: inbox } },
        fromAccountId: source.id,
      });
      expect([name, error.type]).toEqual(["error", "fromAccountNotFound"]);
      // oxlint-disable-next-line no-await-in-loop -- two independent cases
      const [blobName, blobError] = await run(target, remote, "Blob/copy", {
        blobIds: ["u1"],
        fromAccountId: source.id,
      });
      expect([blobName, blobError.type]).toEqual([
        "error",
        "fromAccountNotFound",
      ]);
    }
  });

  it("Blob/copy asks the source to authorize, then reads its bytes into a target Upload", async () => {
    const source = account("src", "reader");
    const target = account("dst", "member");
    const blobId = source.blobs.upload("remote bytes");
    const uploads: Uint8Array[] = [];
    const targetBlobs = target.binding.blobs;
    if (!targetBlobs) {
      throw new Error("missing test BlobAccess");
    }
    targetBlobs.storeUpload = (bytes) => {
      uploads.push(bytes);
      return Promise.resolve({
        blobId: `ucopy${uploads.length}`,
        sha256: "hash",
        size: bytes.length,
      });
    };
    const { asked, remote } = remoteOf(source);

    const [name, result] = await run(target, remote, "Blob/copy", {
      blobIds: [blobId],
      fromAccountId: source.id,
    });

    expect(name).toBe("Blob/copy");
    expect(asked).toEqual([[]]);
    expect(result.copied).toEqual({ [blobId]: "ucopy1" });
    expect(new TextDecoder().decode(uploads[0])).toBe("remote bytes");
  });
});
