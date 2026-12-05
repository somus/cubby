// `account export --contacts` and `account import-contacts`: an Account's ContactCards as vCard
// files, over JMAP for Contacts (RFC 9610). Books and batches go in order, so memory holds one
// book's ids and one batch of cards.
import { open, rename, stat } from "node:fs/promises";
import path from "node:path";

import { Result } from "@cubby/result";
import { cardOf, vcardOf } from "@cubby/vcard";
import type { Card } from "@cubby/vcard";
import { z } from "zod";

import { invalid } from "./client";
import type { CliProblem, Profile } from "./client";
import { listIds, prepareOut, problemOf, StopError, unwrap } from "./export";
import { exportNames } from "./export-format";
import { CORE, jmapClient, methodError } from "./jmap-client";
import type { JmapRuntime, MethodResponse, Session } from "./jmap-client";
import { readVCards } from "./vcard";

const USING = [CORE, "urn:ietf:params:jmap:contacts"];
/**
 * Cards per ContactCard/get, or maxObjectsInGet when lower: 50 cards at the 256 KiB the store
 * allows each stay inside the server's 16 MiB Response budget (docs/jmap-conformance.md Q8).
 */
const GET_BATCH = 50;
/** Cards per ContactCard/set, or maxObjectsInSet when lower. */
const SET_BATCH = 100;
/** The request size a Session without maxSizeRequest gets: the server's own 10 MB. */
const REQUEST_BYTES = 10_000_000;
/** Room in a ContactCard/set request for everything but the cards. */
const REQUEST_HEADROOM = 4096;
/** The most UTF-8 bytes of one Card's JSON the store keeps (packages/store MAX_CARD_BYTES). */
const MAX_CARD_BYTES = 256 * 1024;
/** The largest file import-contacts reads: the 128 MiB of card JSON an Account holds at most. */
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const PROGRESS_EVERY = 1000;
const EMPTY: MethodResponse = ["", {}, ""];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const bookSchema = z.object({
  id: z.string(),
  isDefault: z.boolean(),
  name: z.string(),
});
type AddressBook = z.infer<typeof bookSchema>;

type Client = ReturnType<typeof jmapClient>;

const call = async (
  client: Client,
  method: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const responses = unwrap(
    await client.api([[method, args, "c"]], client.timeoutMs, USING)
  );
  const [name, answer] = responses[0] ?? EMPTY;
  if (name !== method) {
    throw new StopError(methodError(responses[0], method));
  }
  return answer;
};

const addressBooks = async (
  client: Client,
  accountId: string
): Promise<AddressBook[]> => {
  const answer = await call(client, "AddressBook/get", {
    accountId,
    ids: null,
    properties: ["id", "name", "isDefault"],
  });
  const list = z.array(bookSchema).safeParse(answer.list);
  if (!list.success) {
    throw new StopError(
      methodError(["AddressBook/get", answer, ""], "AddressBook/get")
    );
  }
  return list.data;
};

export interface ContactsExportReport {
  accountId: string;
  out: string;
  addressBooks: number;
  written: number;
  /** Cards destroyed between the query and their read, skipped. */
  vanished: number;
  files: { addressBook: string; file: string; cards: number }[];
}

const cardSchema = z.looseObject({ id: z.string() });

/** The cards among `ids` that still exist, in order, without their JMAP `id` and `addressBookIds`. */
const readCards = async (
  client: Client,
  accountId: string,
  ids: string[]
): Promise<Card[]> => {
  const answer = await call(client, "ContactCard/get", { accountId, ids });
  const list = z.array(cardSchema).safeParse(answer.list);
  if (!list.success) {
    throw new StopError(
      methodError(["ContactCard/get", answer, ""], "ContactCard/get")
    );
  }
  const found = new Map(list.data.map((card) => [card.id, card]));
  return ids.flatMap((id) => {
    const card = found.get(id);
    if (!card) {
      return [];
    }
    const { id: _id, addressBookIds: _books, ...rest } = card;
    return [rest];
  });
};

/** What an export walks with, and the report it fills. */
interface ExportWalk {
  client: Client;
  accountId: string;
  out: string;
  getBatch: number;
  /** The Session's downloadUrl, and the origin it must stay on. */
  downloadUrl: string;
  origin: string;
  report: ContactsExportReport;
}

/**
 * The photo get named by a blobId alone, once the server's inline budget for the call was spent
 * (docs/jmap-conformance.md K6), downloaded as a `data:` URI of its `mediaType`; at most a card's
 * octets.
 */
const downloadPhoto = async (
  walk: ExportWalk,
  blobId: string,
  type: string
): Promise<string> => {
  const url = new URL(
    walk.downloadUrl
      .replaceAll("{accountId}", encodeURIComponent(walk.accountId))
      .replaceAll("{blobId}", encodeURIComponent(blobId))
      .replaceAll("{name}", "photo")
      .replaceAll("{type}", encodeURIComponent(type)),
    walk.origin
  );
  if (url.origin !== walk.origin) {
    throw new StopError({
      code: "invalidResponse",
      message: "The Session's downloadUrl names another origin",
      status: 502,
    });
  }
  const sent = unwrap(
    await walk.client.fetchRetrying(url, {
      accept: type,
      body: undefined,
      method: "GET",
      type: "application/json",
    })
  );
  const length = Number(sent.headers.get("content-length") ?? 0);
  if (!sent.ok || length > MAX_CARD_BYTES) {
    await sent.body?.cancel();
    throw new StopError({
      code: "invalidResponse",
      message: `Photo ${blobId} could not be read (HTTP ${sent.status}); a card changed during the export, so run it again`,
      status: 502,
    });
  }
  const bytes = new Uint8Array(await sent.arrayBuffer());
  return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
};

/**
 * A card's Media as the file keeps them: inline. A `blobId` beside a `uri` is dropped, since it
 * names the photo in this Account only; a `blobId` alone is downloaded into a `data:` URI.
 */
const inlineMedia = async (walk: ExportWalk, card: Card): Promise<Card> => {
  if (!isObject(card.media)) {
    return card;
  }
  const media: [string, unknown][] = [];
  for (const [key, entry] of Object.entries(card.media)) {
    if (!(isObject(entry) && typeof entry.blobId === "string")) {
      media.push([key, entry]);
      continue;
    }
    const { blobId, ...rest } = entry;
    const type =
      typeof rest.mediaType === "string" ? rest.mediaType : "image/jpeg";
    const uri =
      typeof rest.uri === "string"
        ? rest.uri
        : // oxlint-disable-next-line no-await-in-loop -- one photo in memory at a time
          await downloadPhoto(walk, blobId, type);
    media.push([key, { ...rest, uri }]);
  }
  return { ...card, media: Object.fromEntries(media) };
};

/** The book's cards, a batch at a time, appended to `handle`; how many were written. */
const writeCards = async (
  walk: ExportWalk,
  ids: readonly string[],
  handle: Awaited<ReturnType<typeof open>>
): Promise<number> => {
  let cards = 0;
  for (let from = 0; from < ids.length; from += walk.getBatch) {
    const batch = ids.slice(from, from + walk.getBatch);
    // oxlint-disable-next-line no-await-in-loop -- one batch of cards in memory at a time
    const read = await readCards(walk.client, walk.accountId, batch);
    walk.report.vanished += batch.length - read.length;
    const list: Card[] = [];
    for (const card of read) {
      // oxlint-disable-next-line no-await-in-loop -- photos one at a time
      list.push(await inlineMedia(walk, card));
    }
    // oxlint-disable-next-line no-await-in-loop -- as above, written before the next is read
    await handle.write(list.map((card) => vcardOf(card, "4.0")).join(""));
    cards += list.length;
    walk.report.written += list.length;
  }
  return cards;
};

/** One book's file: its cards into `<file>.partial`, renamed to `file` once complete. */
const exportBook = async (
  walk: ExportWalk,
  book: AddressBook,
  file: string
): Promise<number> => {
  const ids = await listIds({
    accountId: walk.accountId,
    client: walk.client,
    filter: { inAddressBook: book.id },
    method: "ContactCard/query",
    sort: "created",
    using: USING,
  });
  const partial = path.join(walk.out, `${file}.partial`);
  const handle = await open(partial, "wx");
  let cards = 0;
  try {
    cards = await writeCards(walk, ids, handle);
  } finally {
    await handle.close();
  }
  await rename(partial, path.join(walk.out, file));
  return cards;
};

/**
 * Exports an Account's AddressBooks into `out`, a new or empty directory: one vCard 4.0 file per
 * book, its cards oldest first, read a batch at a time and appended to `<file>.partial` until the
 * book is complete. A card destroyed meanwhile is skipped and counted as vanished.
 */
export const exportContacts = async (
  profile: Profile,
  accountId: string,
  out: string,
  runtime: JmapRuntime = {}
): Promise<Result<ContactsExportReport, CliProblem>> => {
  const client = jmapClient(profile, runtime);
  const session = await client.session(accountId);
  if (session.isErr()) {
    return session;
  }
  const { capabilities, downloadUrl } = session.value.session;
  const { maxObjectsInGet } = capabilities[CORE];
  const walk: ExportWalk = {
    accountId,
    client,
    downloadUrl,
    getBatch: Math.min(GET_BATCH, maxObjectsInGet ?? GET_BATCH),
    origin: new URL(profile.url).origin,
    out,
    report: {
      accountId,
      addressBooks: 0,
      files: [],
      out,
      vanished: 0,
      written: 0,
    },
  };
  const { report } = walk;
  try {
    const listed = await addressBooks(client, accountId);
    const books = listed.toSorted((a, b) => (a.name < b.name ? -1 : 1));
    unwrap(await prepareOut(out));
    report.addressBooks = books.length;
    const names = exportNames(
      books.map((book) => ({ inbox: false, path: [book.name] })),
      "vcf"
    );
    for (const [index, book] of books.entries()) {
      const file = names[index] ?? "";
      // oxlint-disable-next-line no-await-in-loop -- one book at a time, so memory holds one book's ids
      const cards = await exportBook(walk, book, file);
      report.files.push({ addressBook: book.name, cards, file });
      runtime.progress?.(`Exported ${book.name}: ${cards} cards`);
    }
  } catch (error) {
    return Result.err({ ...problemOf(error), details: report });
  }
  return Result.ok(report);
};

export interface ContactsImportReport {
  accountId: string;
  addressBookId: string;
  read: number;
  created: number;
  /** Cards whose uid the Account already has (alreadyExists), left as they are. */
  duplicates: number;
  /** By the card's place in the file, from 1. */
  failed: Failure[];
}

interface Failure {
  card: number;
  uid?: string;
  type: string;
  description?: string;
}

interface Pending {
  index: number;
  card: Card;
}

interface SetError {
  type: string;
  description?: string | undefined;
}

const setErrorSchema = z.record(
  z.string(),
  z.object({ description: z.string().optional(), type: z.string() })
);

/** A card the server did not create, as the report lists it. */
const failureOf = (
  { index, card }: Pending,
  refused: SetError | undefined
): Failure => ({
  card: index,
  type: refused?.type ?? "notCreated",
  ...(typeof card.uid === "string" ? { uid: card.uid } : {}),
  ...(refused?.description === undefined
    ? {}
    : { description: refused.description }),
});

/** One card's outcome counted into the report: created, a duplicate uid, or a failure. */
const record = (
  report: ContactsImportReport,
  pending: Pending,
  created: Record<string, unknown>,
  notCreated: Record<string, SetError>
) => {
  const key = `c${pending.index}`;
  if (Object.hasOwn(created, key)) {
    report.created += 1;
    return;
  }
  const refused = Object.hasOwn(notCreated, key) ? notCreated[key] : undefined;
  if (refused?.type === "alreadyExists") {
    report.duplicates += 1;
  } else {
    report.failed.push(failureOf(pending, refused));
  }
};

/** One ContactCard/set of the batch, its outcomes counted into the report. */
const createCards = async (
  client: Client,
  report: ContactsImportReport,
  batch: readonly Pending[]
) => {
  const create = Object.fromEntries(
    batch.map(({ index, card }) => [
      `c${index}`,
      { ...card, addressBookIds: { [report.addressBookId]: true } },
    ])
  );
  const answer = await call(client, "ContactCard/set", {
    accountId: report.accountId,
    create,
  });
  const created =
    z.record(z.string(), z.unknown()).safeParse(answer.created).data ?? {};
  const notCreated = setErrorSchema.safeParse(answer.notCreated).data ?? {};
  for (const pending of batch) {
    record(report, pending, created, notCreated);
  }
};

/** Why import-contacts cannot read `file`, or null when it can. */
const fileRefusal = async (file: string): Promise<CliProblem | null> => {
  let info;
  try {
    info = await stat(file);
  } catch {
    return invalid(`Cannot read ${file}`);
  }
  if (!info.isFile()) {
    return invalid("import-contacts expects a vCard file");
  }
  return info.size > MAX_FILE_BYTES
    ? invalid(
        `${file} is over the ${MAX_FILE_BYTES} bytes import-contacts reads`
      )
    : null;
};

/** The book named `name`, or the default one when no name is given. */
const pickBook = (
  books: readonly AddressBook[],
  name: string | undefined,
  accountId: string
): Result<AddressBook, CliProblem> => {
  const book =
    name === undefined
      ? books.find((entry) => entry.isDefault)
      : books.find((entry) => entry.name === name);
  return book
    ? Result.ok(book)
    : Result.err({
        code: "notFound",
        message: `Account ${accountId} has no AddressBook ${name ?? "marked default"}`,
        status: 404,
      });
};

/** A vCard's Card and its JSON size, or the failure that keeps it out. */
const convert = (
  vcard: Result<string, string>,
  index: number
): Result<{ card: Card; length: number }, Failure> => {
  const card = vcard.andThen(cardOf);
  if (card.isErr()) {
    return Result.err({
      card: index,
      description: card.error,
      type: "invalidVCard",
    });
  }
  const length = Buffer.byteLength(JSON.stringify(card.value));
  return length > MAX_CARD_BYTES
    ? Result.err({
        card: index,
        description: `the Card is ${length} bytes of JSON, over the ${MAX_CARD_BYTES} the server keeps`,
        type: "tooLarge",
      })
    : Result.ok({ card: card.value, length });
};

/** Cards gathered into ContactCard/set batches of at most `setBatch` cards and `maxBytes` of JSON. */
const batcher = (
  client: Client,
  report: ContactsImportReport,
  limits: { setBatch: number; maxBytes: number }
) => {
  let pending: Pending[] = [];
  let bytes = 0;
  const flush = async () => {
    if (pending.length > 0) {
      await createCards(client, report, pending);
    }
    pending = [];
    bytes = 0;
  };
  const add = async (item: Pending, length: number) => {
    if (
      pending.length === limits.setBatch ||
      bytes + length > limits.maxBytes
    ) {
      await flush();
    }
    pending.push(item);
    bytes += length;
  };
  return { add, flush };
};

/** The import's batch limits from the Session. */
const limitsOf = (session: Session) => {
  const core = session.capabilities[CORE];
  return {
    maxBytes: (core.maxSizeRequest ?? REQUEST_BYTES) - REQUEST_HEADROOM,
    setBatch: Math.min(SET_BATCH, core.maxObjectsInSet ?? SET_BATCH),
  };
};

/** Reads the file a vCard at a time and sends its Cards in batches. */
const importFile = async (
  client: Client,
  report: ContactsImportReport,
  file: string,
  session: Session,
  progress: ((line: string) => void) | undefined
) => {
  const batch = batcher(client, report, limitsOf(session));
  for await (const vcard of readVCards(file)) {
    report.read += 1;
    const converted = convert(vcard, report.read);
    if (converted.isErr()) {
      report.failed.push(converted.error);
    } else {
      // oxlint-disable-next-line no-await-in-loop -- one batch in memory at a time, sent before the next is read
      await batch.add(
        { card: converted.value.card, index: report.read },
        converted.value.length
      );
    }
    if (report.read % PROGRESS_EVERY === 0) {
      progress?.(`Read ${report.read} vCards`);
    }
  }
  await batch.flush();
};

/**
 * Imports a vCard file into the default AddressBook, or the one named `addressBook`: each vCard
 * becomes a Card, sent with ContactCard/set in batches of maxObjectsInSet that stay under
 * maxSizeRequest. A vCard that does not convert, or whose Card is over the store's size, fails on
 * its own; the file is read a vCard at a time.
 */
export const importContacts = async (
  profile: Profile,
  accountId: string,
  file: string,
  addressBook: string | undefined,
  runtime: JmapRuntime = {}
): Promise<Result<ContactsImportReport, CliProblem>> => {
  const refusal = await fileRefusal(file);
  if (refusal) {
    return Result.err(refusal);
  }
  const client = jmapClient(profile, runtime);
  const session = await client.session(accountId);
  if (session.isErr()) {
    return session;
  }
  const report: ContactsImportReport = {
    accountId,
    addressBookId: "",
    created: 0,
    duplicates: 0,
    failed: [],
    read: 0,
  };
  try {
    const books = await addressBooks(client, accountId);
    const book = pickBook(books, addressBook, accountId);
    if (book.isErr()) {
      return book;
    }
    report.addressBookId = book.value.id;
    await importFile(
      client,
      report,
      file,
      session.value.session,
      runtime.progress
    );
  } catch (error) {
    return Result.err({ ...problemOf(error), details: report });
  }
  return Result.ok(report);
};
