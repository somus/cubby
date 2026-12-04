// A node:sqlite-backed Account with an in-memory blob store, and a request runner.
import { createHash } from "node:crypto";

import { decodePart, decodePartBlobId, parseDelivery } from "@cubby/mime";
import type {
  DeliveryRecord,
  MailAddress,
  MailboxRole,
  Role,
} from "@cubby/model";
import { Result } from "@cubby/result";
import { openNodeDb } from "@cubby/sql/node";
import type { NodeDb } from "@cubby/sql/node";
import { AccountStore, migrate } from "@cubby/store";

import { ownSeenTables } from "../../store/test/own-seen-tables";
import {
  CAPABILITIES,
  DEFAULT_LIMITS,
  handleRequest,
  METHODS,
} from "../src/index";
import type {
  AccountBinding,
  BlobAccess,
  JmapResponse,
  MimeBuilder,
  ServerConfig,
} from "../src/index";

export const T0 = Date.parse("2026-10-01T00:00:00.000Z");
export const MINUTE = 60_000;
export const USING = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:submission",
  "urn:ietf:params:jmap:sieve",
  "urn:ietf:params:jmap:vacationresponse",
  "urn:ietf:params:jmap:quota",
  "urn:ietf:params:jmap:blob",
  "urn:ietf:params:jmap:contacts",
  "urn:ietf:params:jmap:calendars",
  "urn:cubby:ext",
];

export const address = (
  email: string,
  name: string | null = null
): MailAddress => ({ email, name });

let hashes = 0;

/** A minimal DeliveryRecord; override any field. */
const record = (overrides: Partial<DeliveryRecord> = {}): DeliveryRecord => {
  hashes += 1;
  return {
    attachmentNames: [],
    attachmentParts: [],
    auth: null,
    bcc: [],
    blobHash: `hash${hashes}`,
    bodyStructure: {
      charset: "utf-8",
      cid: null,
      disposition: null,
      encoding: "7bit",
      language: null,
      length: 5,
      location: null,
      name: null,
      offset: 0,
      partId: "1",
      size: 5,
      subParts: null,
      type: "text/plain",
    },
    cc: [],
    envelopeFrom: "sender@example.com",
    envelopeTo: "me@example.org",
    from: [address("sender@example.com", "Sender")],
    ftsText: "hello world",
    hasAttachment: false,
    headerBlock: "Subject: hello\r\n",
    headerTruncated: false,
    htmlBodyParts: [],
    inReplyTo: [],
    links: [],
    messageId: [],
    preview: "hello",
    receivedAt: new Date(T0).toISOString(),
    references: [],
    replyTo: [],
    sentAt: null,
    size: 1000,
    subject: "hello",
    textBodyParts: ["1"],
    to: [address("me@example.org")],
    ...overrides,
  };
};

/** In-memory BlobAccess: messages by hash, Uploads by `u` id. */
class MemoryBlobs implements BlobAccess {
  readonly messages = new Map<string, Uint8Array>();
  readonly uploads = new Map<string, Uint8Array>();

  readRange = (hash: string, offset: number, length: number) =>
    Promise.resolve(
      this.messages.get(hash)?.subarray(offset, offset + length) ?? null
    );

  read = (blobId: string) => Promise.resolve(this.lookup(blobId));

  /** Bytes handed out by `open`, so tests can bound what a streamed path read. */
  opened = 0;

  /** The blob in 64 KiB chunks; a range only of a whole message or Upload, as R2 serves one. */
  open: NonNullable<BlobAccess["open"]> = (blobId, range) => {
    const whole = range
      ? (this.messages.get(blobId.slice(1)) ?? this.uploads.get(blobId))
      : this.lookup(blobId);
    const bytes =
      range && whole
        ? whole.subarray(range.offset, range.offset + range.length)
        : whole;
    if (!bytes) {
      return Promise.resolve(null);
    }
    let at = 0;
    return Promise.resolve(
      new ReadableStream<Uint8Array>({
        pull: (controller) => {
          if (at >= bytes.length) {
            controller.close();
            return;
          }
          const chunk = bytes.subarray(at, at + 64 * 1024);
          at += chunk.length;
          this.opened += chunk.length;
          controller.enqueue(chunk);
        },
      })
    );
  };

  private lookup(blobId: string): Uint8Array | null {
    if (blobId.startsWith("b")) {
      return this.messages.get(blobId.slice(1)) ?? null;
    }
    if (blobId.startsWith("u")) {
      return this.uploads.get(blobId) ?? null;
    }
    const part = decodePartBlobId(blobId);
    const message = part ? this.messages.get(part.hash) : undefined;
    if (!(part && message)) {
      return null;
    }
    return decodePart(
      message.subarray(part.offset, part.offset + part.length),
      part.encoding
    );
  }

  /** How many times storeMessage wrote, so tests can assert that no object was written. */
  stored = 0;

  /** How many times storeMessage wrote a stored hash's bytes to a scratch key instead. */
  scratched = 0;

  storeMessage: BlobAccess["storeMessage"] = (raw, options) => {
    const hash = createHash("sha256").update(raw).digest("hex");
    if (!options?.stored?.(hash)) {
      this.stored += 1;
      this.messages.set(hash, raw);
    } else if (options.scratch === true) {
      this.scratched += 1;
    }
    return Promise.resolve({ hash, size: raw.length });
  };

  upload(raw: string): string {
    const id = `u${this.uploads.size + 1}`;
    this.uploads.set(id, new TextEncoder().encode(raw));
    return id;
  }
}

/** The content hash MemoryBlobs stores a message under. */
export const contentHash = (raw: string): string =>
  createHash("sha256").update(raw).digest("hex");

/** Builds a minimal draft: headers from from/to/subject, text body from bodyValues of the first textBody part. */
const simpleBuilder: MimeBuilder = {
  build: (email) => {
    const from =
      (email.from as MailAddress[] | undefined)?.[0]?.email ?? "me@example.org";
    const subject = typeof email.subject === "string" ? email.subject : "";
    const values = (email.bodyValues ?? {}) as Record<
      string,
      { value: string }
    >;
    const text = Object.values(values)[0]?.value ?? "";
    return Promise.resolve(
      Result.ok(
        new TextEncoder().encode(
          `From: ${from}\r\nSubject: ${subject}\r\n\r\n${text}\r\n`
        )
      )
    );
  },
};

export interface Account {
  id: string;
  db: NodeDb;
  store: AccountStore;
  blobs: MemoryBlobs;
  binding: AccountBinding;
  role: (role: MailboxRole) => string;
  /** Delivers a record (Inbox by default) and returns the Email id. */
  deliver: (
    overrides?: Partial<DeliveryRecord>,
    mailboxIds?: string[],
    keywords?: string[]
  ) => string;
  /** An Upload of `raw`, recorded in the store as the Worker records one; returns its blobId. */
  recordUpload: (raw: string) => string;
  /** Parses raw MIME, stores the bytes and delivers it; returns the Email id. */
  deliverRaw: (
    raw: string,
    mailboxIds?: string[],
    keywords?: string[]
  ) => Promise<string>;
}

const clock = { now: T0 };

/** `schemaVersion` stops the store's migrations early, for upgrade tests. */
export const account = (
  id = "a1",
  role: Role = "admin",
  options: { schemaVersion?: number } = {}
): Account => {
  const db = openNodeDb();
  migrate(db, options.schemaVersion);
  if (options.schemaVersion !== undefined) {
    ownSeenTables(db);
  }
  const store = new AccountStore(db, { now: () => clock.now });
  store.initialize(id);
  const blobs = new MemoryBlobs();
  const roleId = (r: MailboxRole) => store.mailboxIdByRole(r);
  const deliverRecord = (
    r: DeliveryRecord,
    mailboxIds: string[],
    keywords: string[]
  ) => {
    const result = store.deliver(r, { keywords, mailboxIds });
    if (result.isErr()) {
      throw result.error;
    }
    return result.value.emailId;
  };
  return {
    binding: {
      accountId: id,
      blobs,
      db,
      mimeBuilder: simpleBuilder,
      role,
      store,
    },
    blobs,
    db,
    deliver: (overrides = {}, mailboxIds = [roleId("inbox")], keywords = []) =>
      deliverRecord(record(overrides), mailboxIds, keywords),
    deliverRaw: async (raw, mailboxIds = [roleId("inbox")], keywords = []) => {
      const bytes = new TextEncoder().encode(raw);
      const { hash } = await blobs.storeMessage(bytes);
      const parsed = parseDelivery(
        bytes,
        { from: null, to: "me@example.org" },
        hash,
        new Date(clock.now).toISOString()
      );
      return deliverRecord(parsed, mailboxIds, keywords);
    },
    id,
    recordUpload: (raw) => {
      const blobId = blobs.upload(raw);
      store
        .recordUpload({
          blobId,
          sha256: contentHash(raw),
          size: new TextEncoder().encode(raw).length,
        })
        .unwrap();
      return blobId;
    },
    role: roleId,
    store,
  };
};

export const config = (
  overrides: Partial<ServerConfig> = {}
): ServerConfig => ({
  capabilities: CAPABILITIES,
  limits: DEFAULT_LIMITS,
  methods: METHODS,
  now: () => clock.now,
  ...overrides,
});

export type Call = [string, Record<string, unknown>, string];

/** Runs a request against the given Accounts; throws on a request-level problem. */
export const request = async (
  accounts: Account | Account[],
  calls: Call[],
  extra: {
    createdIds?: Record<string, string>;
    using?: string[];
    config?: ServerConfig;
  } = {}
): Promise<JmapResponse> => {
  const list = Array.isArray(accounts) ? accounts : [accounts];
  const body: Record<string, unknown> = {
    methodCalls: calls,
    using: extra.using ?? USING,
  };
  if (extra.createdIds) {
    body.createdIds = extra.createdIds;
  }
  const result = await handleRequest(
    JSON.stringify(body),
    {
      account: (id) => list.find((a) => a.id === id)?.binding ?? null,
      sessionState: "session-1",
    },
    extra.config ?? config()
  );
  if (result.isErr()) {
    throw new Error(JSON.stringify(result.error));
  }
  return result.value;
};

/** One call; returns its response name and arguments. */
export const call = async (
  a: Account | Account[],
  name: string,
  args: Record<string, unknown>
): Promise<[string, Record<string, unknown>]> => {
  const primary = Array.isArray(a) ? a[0] : a;
  const response = await request(a, [
    [name, { accountId: primary?.id, ...args }, "c0"],
  ]);
  const [first] = response.methodResponses;
  if (!first) {
    throw new Error("no response");
  }
  return [first[0], first[1]];
};

/** One call that must succeed; returns its arguments. */
export const ok = async (
  a: Account | Account[],
  name: string,
  args: Record<string, unknown>
) => {
  const [responseName, result] = await call(a, name, args);
  if (responseName === "error") {
    throw new Error(`${name} failed: ${JSON.stringify(result)}`);
  }
  return result;
};

/** Email/query ids. */
export const query = async (
  a: Account,
  args: Record<string, unknown>
): Promise<string[]> => {
  const result = await ok(a, "Email/query", args);
  return result.ids as string[];
};

/** One property of a successful call's response. */
export const field = async (
  a: Account | Account[],
  name: string,
  args: Record<string, unknown>,
  key: string
): Promise<unknown> => {
  const result = await ok(a, name, args);
  return result[key];
};
