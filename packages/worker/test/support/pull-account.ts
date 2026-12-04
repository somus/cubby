// An Account with one Import against the in-process fake IMAP server (fake-imap.ts), and a slice's
// deps for it with real imapflow over node:net, as the Node tests of the pull import run it. A
// streamed message goes through the Worker's real transfer and `streamUpload` over a counted
// bucket; a grouped one's write is only hashed.
import { createHash } from "node:crypto";

import { parseAllowance } from "@cubby/jmap";
import { openNodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";

import { blobAccess } from "../../src/account/blobs";
import {
  directImportAccount,
  localImportAccount,
} from "../../src/account/import/account";
import type { SliceDeps } from "../../src/account/import/slice";
import { imapSource } from "../../src/account/import/source";
import { FakeBucket } from "./fake-bucket";
import { startFakeImap } from "./fake-imap";
import type { FakeImap, FakeMessage, FakeOptions } from "./fake-imap";
import { nodeConnect } from "./node-sockets";

const PULL_NOW = Date.parse("2026-10-15T12:00:00Z");
export const PULL_PASSWORD = "p4ss-word";

export interface PullAccount {
  deps: (overrides?: Partial<SliceDeps>) => SliceDeps;
  fake: FakeImap;
  store: AccountStore;
  bucket: FakeBucket;
  /** Temporary Uploads ended, in order. */
  discarded: string[];
}

export const pullAccount = async (
  messages: FakeMessage[],
  options: FakeOptions & {
    bucket?: FakeBucket;
    quotaSoftBytes?: number;
  } = {}
): Promise<PullAccount> => {
  const fake = await startFakeImap(messages, options);
  const db = openNodeDb();
  migrate(db);
  const store = new AccountStore(db, { now: () => PULL_NOW });
  store.initialize("a1");
  if (options.quotaSoftBytes !== undefined) {
    store.writeSettings({
      ...store.settings(),
      quotaSoftBytes: options.quotaSoftBytes,
    });
  }
  store
    .createImport({
      credentialExpiresAt: PULL_NOW + 86_400_000,
      encryptedPassword: "sealed",
      folderMap: null,
      host: "127.0.0.1",
      id: "i1",
      port: fake.port,
      username: "u",
    })
    .unwrap();
  const bucket = options.bucket ?? new FakeBucket();
  const blobs = blobAccess(bucket as unknown as R2Bucket, "a1");
  const discarded: string[] = [];
  let uploads = 0;
  const deps = (overrides: Partial<SliceDeps> = {}): SliceDeps => ({
    account: directImportAccount(
      localImportAccount(store, overrides.importId ?? "i1", {
        discardUpload: (target, blobId) => {
          target.expireUpload(blobId);
          discarded.push(blobId);
        },
        now: Date.now,
        recentlyDeleted: () => false,
        reschedule: () => null,
        retainUnheld: () => null,
      })
    ),
    connect: () =>
      imapSource(
        {
          host: "127.0.0.1",
          password: PULL_PASSWORD,
          port: fake.port,
          username: "u",
        },
        { connect: nodeConnect, secure: false }
      ),
    createUpload: async () => {
      uploads += 1;
      return {
        blobId: `utmp${uploads}`,
        upload: await bucket.createMultipartUpload(`acct/a1/up/tmp${uploads}`),
      };
    },
    deadline: Date.now() + 60_000,
    hardDeadline: Date.now() + 11 * 60_000,
    importId: "i1",
    maxSize: 100_000_000,
    now: Date.now,
    parses: parseAllowance(),
    storeMessage: (bytes, listed) => {
      const hash = createHash("sha256").update(bytes).digest("hex");
      listed(hash);
      return Promise.resolve({ hash, put: true, size: bytes.byteLength });
    },
    streamUpload: (upload, written, receivedAt) =>
      blobs.streamUpload?.(upload, written, { receivedAt }) ??
      Promise.resolve(null),
    ...overrides,
  });
  return { bucket, deps, discarded, fake, store };
};
