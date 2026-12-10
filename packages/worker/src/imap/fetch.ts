// FETCH (ADR 0034): the Account answers each page's metadata, hashes and structures,
// and the session reads bodies, sections and truncated headers from R2 itself, so the Account
// never relays message bytes. Old mail without the scanner's IMAP fields is scanned here and the
// result stored with `putStructure`. BINARY (IMAP4rev2) decodes a part's transfer encoding as it
// streams from R2.
import {
  binarySection,
  displayFlags,
  fetchItemName,
  headerFields,
  partialSpan,
  sectionRange,
  storedHeader,
  writeFetchItem,
} from "@cubby/imap";
import type {
  BinarySection,
  Command,
  FetchItem,
  FetchedMessage,
  Partial,
  ResponseWriter,
  Section,
  SectionRange,
} from "@cubby/imap";
import {
  imapEnvelope,
  imapStructure,
  partDecoder,
  splitHeaderFields,
} from "@cubby/mime";
import type { BodyPart } from "@cubby/model";
import { FETCH_META_PAGE } from "@cubby/store";
import type { FetchExtras, MessageMeta } from "@cubby/store";

import type { Target } from "./msn-map";

/** What FETCH needs of the session. */
export interface FetchHost {
  w: ResponseWriter;
  /** One page of metadata; throws when the Account cannot answer. */
  fetchMeta: (
    uids: number[],
    extras: FetchExtras
  ) => Promise<{ page: MessageMeta[]; more: boolean }>;
  /** Stores backfilled structures; a failure is the host's to log. */
  putStructure: (fills: { emailId: string; json: string }[]) => Promise<void>;
  /** A stored message, or a range of it; counted on the session meter. */
  read: (
    blobHash: string,
    range?: { offset: number; length: number }
  ) => Promise<R2ObjectBody | null>;
  /** Sends what the writer holds. */
  flush: () => Promise<void>;
  /** Sends exactly `length` bytes of `body` after a literal's header. */
  pipe: (body: ReadableStream<Uint8Array>, length: number) => Promise<void>;
  /** The IMAP object id of an Email or Thread. */
  objectId: (kind: "Email" | "Thread", id: string) => string;
  /** Before a FETCH line shows `flags`: a FLAGS response when one is new to the session. */
  announce: (flags: readonly string[]) => void;
}

type Fills = { emailId: string; json: string }[];

/** Keeps metadata-only FETCH output bounded while avoiding one stream write per response line. */
const FETCH_RESPONSE_BATCH_BYTES = 64 * 1024;

/** A body item as the section of the stored message it sends, and its response name. */
interface BodyItem {
  name: string;
  section: Section;
  partial: Partial | null;
}

const WHOLE: Section = { part: [], text: null };

/** RFC822, RFC822.HEADER and RFC822.TEXT as the sections they mean (RFC 9051 §6.4.5). */
const RFC822_SECTIONS: Readonly<Record<string, Section>> = {
  RFC822: WHOLE,
  "RFC822.HEADER": { part: [], text: { kind: "HEADER" } },
  "RFC822.TEXT": { part: [], text: { kind: "TEXT" } },
};

const bodyItem = (item: FetchItem): BodyItem | null => {
  if (item.kind === "BODY[]") {
    return {
      name: fetchItemName(item),
      partial: item.partial,
      section: item.section,
    };
  }
  const section = RFC822_SECTIONS[item.kind];
  return section ? { name: item.kind, partial: null, section } : null;
};

/** A BINARY or BINARY.SIZE item. */
type BinaryItem = FetchItem & { kind: "BINARY" | "BINARY.SIZE" };

const binaryItem = (item: FetchItem): BinaryItem | null =>
  item.kind === "BINARY" || item.kind === "BINARY.SIZE" ? item : null;

/** Why a FETCH refuses a BINARY item, as its NO's code and text. */
const BINARY_REFUSALS = {
  notLeaf: ["CLIENTBUG", "BINARY of a part that is not a leaf"],
  unknown: ["UNKNOWN-CTE", "Unknown encoding"],
} as const;

/**
 * A BINARY the FETCH refuses with a NO: a part whose transfer encoding cannot be undone, or one that
 * is not a leaf (RFC 9051 §6.4.5).
 */
export class BinaryRefusedError extends Error {
  override readonly name = "BinaryRefusedError";
  readonly code: "UNKNOWN-CTE" | "CLIENTBUG";
  constructor(why: keyof typeof BINARY_REFUSALS) {
    const [code, text] = BINARY_REFUSALS[why];
    super(text);
    this.code = code;
  }
}

const isWhole = (body: BodyItem): boolean =>
  body.section.part.length === 0 && body.section.text === null;

/** Whether the message's own header is what the section reads. */
const readsHeader = (section: Section): boolean =>
  section.part.length === 0 &&
  (section.text?.kind === "HEADER" || section.text?.kind === "HEADER.FIELDS");

/** What the metadata must carry for these items. */
const extrasFor = (items: readonly FetchItem[]): FetchExtras => {
  const bodies = items.map(bodyItem).filter((b) => b !== null);
  return {
    header:
      items.some((i) => i.kind === "ENVELOPE") ||
      bodies.some((b) => readsHeader(b.section)),
    structure:
      items.some((i) => i.kind === "BODY" || i.kind === "BODYSTRUCTURE") ||
      items.some((i) => (binaryItem(i)?.part.length ?? 0) > 0) ||
      bodies.some((b) => !isWhole(b) || b.partial !== null),
    preview: items.some((i) => i.kind === "PREVIEW"),
  };
};

/** Whether rendering needs the scanner's IMAP fields, which old mail is backfilled with. */
const needsImapFields = (items: readonly FetchItem[]): boolean =>
  items.some(
    (i) =>
      i.kind === "BODY" ||
      i.kind === "BODYSTRUCTURE" ||
      (bodyItem(i)?.section.part.length ?? 0) > 0 ||
      (binaryItem(i)?.part.length ?? 0) > 0
  );

/**
 * A FETCH's items as answered: UID first for UID FETCH, MODSEQ for CHANGEDSINCE (RFC 7162
 * §3.1.4.1). BINARY is the session's to refuse before IMAP4rev2 is enabled.
 */
export const fetchItems = (
  command: Extract<Command, { name: "FETCH" }>
): FetchItem[] => {
  const items = [...command.items];
  if (command.uid && !items.some((i) => i.kind === "UID")) {
    items.unshift({ kind: "UID" });
  }
  if (
    command.changedSince !== null &&
    !items.some((i) => i.kind === "MODSEQ")
  ) {
    items.push({ kind: "MODSEQ" });
  }
  return items;
};

const bytesOf = async (body: R2ObjectBody | null): Promise<Uint8Array> =>
  body === null ? new Uint8Array() : new Uint8Array(await body.arrayBuffer());

/**
 * Sends the responses the writer holds before an R2 read at a message boundary: a read that fails
 * ends the session, which discards what is buffered, and complete responses must not go with it.
 */
const flushBuffered = async (host: FetchHost): Promise<void> => {
  if (host.w.bufferedBytesUpperBound > 0) {
    await host.flush();
  }
};

/** A message's root body part with its IMAP fields, backfilled from R2 when it has none. */
const rootOf = async (
  host: FetchHost,
  meta: MessageMeta,
  needsFields: boolean,
  fills: Fills
): Promise<BodyPart | undefined> => {
  if (meta.structure === undefined) {
    return undefined;
  }
  const root = JSON.parse(meta.structure) as BodyPart;
  if (root.imap !== undefined || !needsFields) {
    return root;
  }
  await flushBuffered(host);
  const raw = await host.read(meta.blobHash);
  if (raw === null) {
    return root;
  }
  const scanned = imapStructure(await bytesOf(raw));
  fills.push({ emailId: meta.emailId, json: JSON.stringify(scanned) });
  return scanned;
};

/** The ENVELOPE of a message, from its stored header block or, when that was cut, from R2. */
const envelopeOf = async (
  host: FetchHost,
  meta: MessageMeta,
  root: BodyPart | undefined
): Promise<NonNullable<FetchedMessage["envelope"]>> => {
  const header = meta.header ?? { block: "", truncated: false };
  if (!header.truncated || root === undefined) {
    return imapEnvelope(splitHeaderFields(header.block));
  }
  await flushBuffered(host);
  const raw = await bytesOf(
    await host.read(meta.blobHash, { length: root.offset, offset: 0 })
  );
  return imapEnvelope(splitHeaderFields(new TextDecoder().decode(raw)));
};

/** Writes `bytes`, cut by `<offset.length>`, as a literal, or `""` for none. */
const writeBytes = (
  w: ResponseWriter,
  bytes: Uint8Array,
  partial: Partial | null
): void => {
  const span = partialSpan(bytes.length, partial);
  const cut = bytes.subarray(span.start, span.start + span.length);
  if (cut.length === 0) {
    w.string(cut);
  } else {
    w.literal(cut);
  }
};

/**
 * The message's own header from the stored block, when the root's `headerExact` says it is the
 * header's bytes and the block was not cut (ADR 0035); null otherwise.
 */
const exactHeader = (
  meta: MessageMeta,
  root: BodyPart | undefined,
  section: Section
): Uint8Array | null =>
  section.part.length === 0 &&
  section.text?.kind === "HEADER" &&
  root?.imap?.headerExact === true &&
  meta.header !== undefined &&
  !meta.header.truncated
    ? storedHeader(meta.header.block, root.offset)
    : null;

/** HEADER.FIELDS (.NOT) of a header range read from R2. */
const fieldsOf = async (
  host: FetchHost,
  meta: MessageMeta,
  range: SectionRange & { fields: NonNullable<SectionRange["fields"]> }
): Promise<Uint8Array> =>
  headerFields(
    await bytesOf(await host.read(meta.blobHash, range)),
    range.fields.names,
    range.fields.not
  );

/** Streams a section's bytes from R2 after its literal's header; NIL when the object is gone. */
const streamRange = async (
  host: FetchHost,
  meta: MessageMeta,
  range: SectionRange,
  partial: Partial | null
): Promise<void> => {
  const span = partialSpan(range.length, partial);
  if (span.length === 0) {
    host.w.string(new Uint8Array());
    return;
  }
  const read = await host.read(meta.blobHash, {
    length: span.length,
    offset: range.offset + span.start,
  });
  if (read === null) {
    host.w.atom("NIL");
    return;
  }
  host.w.literalHeader(span.length);
  await host.flush();
  await host.pipe(read.body, span.length);
};

/** A body section's value: from the stored header block when exact, else read from R2. */
const writeBody = async (
  host: FetchHost,
  meta: MessageMeta,
  root: BodyPart | undefined,
  body: BodyItem
): Promise<void> => {
  host.w.atom(body.name);
  const range =
    root === undefined
      ? { length: meta.size, offset: 0 }
      : sectionRange(root, meta.size, body.section);
  const exact = exactHeader(meta, root, body.section);
  if (range === null) {
    host.w.atom("NIL");
  } else if (exact !== null) {
    writeBytes(host.w, exact, body.partial);
  } else if (range.fields === undefined) {
    await streamRange(host, meta, range, body.partial);
  } else {
    writeBytes(
      host.w,
      await fieldsOf(host, meta, { ...range, fields: range.fields }),
      body.partial
    );
  }
};

/** The BINARY section a part path names; the whole message, as stored, for none. */
const binaryOf = (
  meta: MessageMeta,
  root: BodyPart | undefined,
  part: readonly number[]
): BinarySection | "unknown" | "notLeaf" | null => {
  if (part.length === 0) {
    return {
      decode: null,
      length: meta.size,
      offset: 0,
      size: meta.size,
    };
  }
  return root === undefined ? null : binarySection(root, meta.size, part);
};

/** The decoded bytes of an encoded section's stream, past the first `skip`. */
const decoded = (
  body: ReadableStream<Uint8Array>,
  encoding: "base64" | "qp",
  skip: number
): ReadableStream<Uint8Array> => {
  const decode = partDecoder(encoding);
  let left = skip;
  const emit = (
    bytes: Uint8Array,
    controller: TransformStreamDefaultController<Uint8Array>
  ) => {
    const cut = Math.min(left, bytes.length);
    left -= cut;
    if (cut < bytes.length) {
      controller.enqueue(bytes.subarray(cut));
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush: (controller) => emit(decode(new Uint8Array(), true), controller),
      transform: (chunk, controller) => emit(decode(chunk, false), controller),
    })
  );
};

/**
 * BINARY[part]<partial> (RFC 9051 §6.4.5): the section's bytes with their transfer encoding undone,
 * streamed from R2 in a literal8, as any octet may be there; NIL when there is no such part or
 * the object is gone. Line ends are sent as decoded, not made CRLF.
 */
const writeBinary = async (
  host: FetchHost,
  meta: MessageMeta,
  section: BinarySection | null,
  item: BinaryItem & { kind: "BINARY" }
): Promise<void> => {
  host.w.atom(fetchItemName(item));
  const span = section && partialSpan(section.size, item.partial);
  if (section === null || span === null) {
    host.w.atom("NIL");
    return;
  }
  if (span.length === 0) {
    host.w.string(new Uint8Array());
    return;
  }
  const read = await host.read(
    meta.blobHash,
    section.decode === null
      ? { length: span.length, offset: section.offset + span.start }
      : { length: section.length, offset: section.offset }
  );
  if (read === null) {
    host.w.atom("NIL");
    return;
  }
  // Any octet, NUL included, may be there whatever the encoding: always a literal8.
  host.w.literalHeader(span.length, true);
  await host.flush();
  await host.pipe(
    section.decode === null
      ? read.body
      : decoded(read.body, section.decode, span.start),
    span.length
  );
};

/** Throws `BinaryRefusedError` when a BINARY item of the message must be refused. */
const refuseBinary = (
  meta: MessageMeta,
  root: BodyPart | undefined,
  items: readonly FetchItem[]
): void => {
  for (const item of items) {
    const binary = binaryItem(item);
    const section = binary && binaryOf(meta, root, binary.part);
    if (section === "unknown" || section === "notLeaf") {
      throw new BinaryRefusedError(section);
    }
  }
};

/**
 * Refuses, before anything is written or `\Seen` set, a FETCH whose BINARY items name a part a
 * target's structure says must be refused: one more `fetchMeta` read of the structures, only when a
 * BINARY names a part.
 */
export const checkBinary = async (
  host: FetchHost,
  targets: readonly Target[],
  items: readonly FetchItem[]
): Promise<void> => {
  if (!items.some((i) => (binaryItem(i)?.part.length ?? 0) > 0)) {
    return;
  }
  for (let at = 0; at < targets.length;) {
    const uids = targets.slice(at, at + FETCH_META_PAGE).map((t) => t.uid);
    // oxlint-disable-next-line no-await-in-loop -- pages in order
    const { page, more } = await host.fetchMeta(uids, { structure: true });
    for (const meta of page) {
      const root =
        meta.structure === undefined
          ? undefined
          : (JSON.parse(meta.structure) as BodyPart);
      refuseBinary(meta, root, items);
    }
    const cut = more ? uids.indexOf(page.at(-1)?.uid ?? -1) + 1 : 0;
    at += cut > 0 ? cut : uids.length;
  }
};

/** BINARY and BINARY.SIZE, of a message `refuseBinary` passed. */
const writeBinaryItem = async (
  host: FetchHost,
  meta: MessageMeta,
  root: BodyPart | undefined,
  item: BinaryItem
): Promise<void> => {
  const section = binaryOf(meta, root, item.part);
  if (section === "unknown" || section === "notLeaf") {
    throw new BinaryRefusedError(section);
  }
  if (item.kind === "BINARY") {
    await writeBinary(host, meta, section, item);
  } else {
    host.w.atom(fetchItemName(item)).number(section?.size ?? 0);
  }
};

/** EMAILID's or THREADID's value: the one a cross-Account copy kept from its source (ADR 0040), else derived. */
const objectIdOf = (
  host: FetchHost,
  meta: MessageMeta,
  kind: "EMAILID" | "THREADID"
): string =>
  kind === "EMAILID"
    ? (meta.objectIds?.emailId ?? host.objectId("Email", meta.emailId))
    : (meta.objectIds?.threadId ?? host.objectId("Thread", meta.threadId));

/** Writes an item that is the message's metadata; false for any other. */
const writeMeta = (
  host: FetchHost,
  item: FetchItem,
  meta: MessageMeta
): boolean => {
  const { w } = host;
  switch (item.kind) {
    case "UID": {
      w.atom("UID").number(meta.uid);
      return true;
    }
    case "FLAGS": {
      w.atom("FLAGS").atoms(displayFlags(meta.keywords, meta.deleted));
      return true;
    }
    case "MODSEQ": {
      w.atom("MODSEQ").open().number(meta.modseq).close();
      return true;
    }
    case "EMAILID":
    case "THREADID": {
      w.atom(item.kind)
        .open()
        .atom(objectIdOf(host, meta, item.kind))
        .close();
      return true;
    }
    default: {
      return false;
    }
  }
};

/** A message's items, in order, inside its FETCH response's parentheses. */
const writeItems = async (
  host: FetchHost,
  meta: MessageMeta,
  items: readonly FetchItem[],
  root: BodyPart | undefined,
  message: FetchedMessage
): Promise<void> => {
  for (const item of items) {
    const body = bodyItem(item);
    const binary = binaryItem(item);
    if (body !== null) {
      // oxlint-disable-next-line no-await-in-loop -- a message's items go out in order
      await writeBody(host, meta, root, body);
    } else if (binary !== null) {
      // oxlint-disable-next-line no-await-in-loop -- a message's items go out in order
      await writeBinaryItem(host, meta, root, binary);
    } else if (!writeMeta(host, item, meta)) {
      writeFetchItem(host.w, item, message);
    }
  }
};

/** One message's FETCH response. */
const writeMessage = async (
  host: FetchHost,
  target: Target,
  meta: MessageMeta,
  items: readonly FetchItem[],
  root: BodyPart | undefined
): Promise<void> => {
  const { w } = host;
  // Refused before the message's line opens: a FETCH response cannot be taken back.
  refuseBinary(meta, root, items);
  if (items.some((i) => i.kind === "FLAGS")) {
    host.announce(displayFlags(meta.keywords, meta.deleted));
  }
  // The ENVELOPE, which may read R2, is built before the message's line opens.
  const message: FetchedMessage = {
    receivedAt: meta.receivedAt,
    size: meta.size,
    ...(root === undefined ? {} : { structure: root }),
    ...(meta.preview === undefined ? {} : { preview: meta.preview }),
    ...(items.some((i) => i.kind === "ENVELOPE")
      ? { envelope: await envelopeOf(host, meta, root) }
      : {}),
  };
  // A body or BINARY item may read R2 inside the line: the earlier responses go out first.
  if (items.some((i) => bodyItem(i) !== null || i.kind === "BINARY")) {
    await flushBuffered(host);
  }
  w.untagged().number(target.msn).atom("FETCH").open();
  await writeItems(host, meta, items, root, message);
  w.close().end();
  if (w.bufferedBytesUpperBound >= FETCH_RESPONSE_BATCH_BYTES) {
    await host.flush();
  }
};

/** Fills in the structure of messages whose header block was cut: R2 reads it up to the root's offset. */
const fillCutHeaders = async (
  host: FetchHost,
  page: MessageMeta[]
): Promise<void> => {
  const cut = page.filter(
    (m) => m.header?.truncated === true && m.structure === undefined
  );
  if (cut.length === 0) {
    return;
  }
  const roots = await host.fetchMeta(
    cut.map((m) => m.uid),
    { structure: true }
  );
  const byUid = new Map(roots.page.map((m) => [m.uid, m.structure]));
  for (const meta of cut) {
    const structure = byUid.get(meta.uid);
    if (structure !== undefined) {
      meta.structure = structure;
    }
  }
};

/**
 * Answers FETCH for `targets`, in pages of at most FETCH_META_PAGE UIDs or the Account's byte cut.
 * A UID the page leaves out was expunged meanwhile, and its items are omitted (ADR 0035).
 * With `changedSince`, only messages whose MODSEQ passed it are answered. Once CONDSTORE is
 * on, a FETCH of FLAGS carries MODSEQ (RFC 7162 §3.1.4).
 */
export const fetchMessages = async (
  host: FetchHost,
  targets: readonly Target[],
  asked: readonly FetchItem[],
  options: { changedSince: number | null; modseq: boolean }
): Promise<void> => {
  const flagsWithModseq =
    options.modseq &&
    asked.some((i) => i.kind === "FLAGS") &&
    !asked.some((i) => i.kind === "MODSEQ");
  const items: readonly FetchItem[] = flagsWithModseq
    ? [...asked, { kind: "MODSEQ" }]
    : asked;
  const extras = extrasFor(items);
  const fields = needsImapFields(items);
  const since = options.changedSince ?? 0;
  const msnOf = new Map(targets.map((t) => [t.uid, t.msn]));
  for (let at = 0; at < targets.length;) {
    const uids = targets.slice(at, at + FETCH_META_PAGE).map((t) => t.uid);
    // oxlint-disable-next-line no-await-in-loop -- pages go out in order, each once written
    const { page, more } = await host.fetchMeta(uids, extras);
    // A short page goes on after its last message; one that names no asked UID (empty, or a reply
    // out of step) moves past the whole slice, so the loop always advances.
    const cut = more ? uids.indexOf(page.at(-1)?.uid ?? -1) + 1 : 0;
    at += cut > 0 ? cut : uids.length;
    // oxlint-disable-next-line no-await-in-loop -- rare: a header past the stored block's cap
    await fillCutHeaders(host, page);
    const fills: Fills = [];
    for (const meta of page.filter((m) => m.modseq > since)) {
      // oxlint-disable-next-line no-await-in-loop -- messages go out in order
      const root = await rootOf(host, meta, fields, fills);
      const target = { msn: msnOf.get(meta.uid) ?? 0, uid: meta.uid };
      // oxlint-disable-next-line no-await-in-loop -- messages go out in order
      await writeMessage(host, target, meta, items, root);
    }
    // Flush each metadata page before its backfill or the next Account call.
    // oxlint-disable-next-line no-await-in-loop -- pages go out in order
    await host.flush();
    if (fills.length > 0) {
      // oxlint-disable-next-line no-await-in-loop -- a page's backfill before the next page
      await host.putStructure(fills);
    }
  }
};
